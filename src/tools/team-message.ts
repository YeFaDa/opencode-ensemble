import type { ToolDeps } from "../types"
import { resolveRecipientSession, findTeamBySession, findInactiveTeamMembership } from "../types"
import { countBranchCommits } from "./shared"
import type { CommitCountFn } from "./shared"
import { syncWorktreeWithLead } from "./merge-helper"
import type { SyncWorktreeFn } from "./merge-helper"
import { sendBoardMessage, markDelivered, hasReportedCompletion, suppressMessageWake, isCourtesyReply, resetCompletionForWake } from "../messaging"
import { parseModelId, getMemberModel } from "../member-model"
import { wakeLeadIfPending } from "../wake"
import { log } from "../log"
import {
  extractMentions,
  getBoardDelta,
  formatBoardDelta,
  advanceBoardCursor,
  checkPeerExchangeBudget,
  makeBoardPreview,
} from "../board"
import { canCommunicate, getMemberParent } from "../family"

/**
 * Execute the team_message tool. Sends a direct message to a teammate or lead.
 * Optionally approves or rejects a teammate's plan (lead only).
 * Optionally forces delivery to a teammate who already reported completion (lead only) —
 * see the `force` guard below.
 * Optionally steers busy recipients immediately (`immediate: true`) and routes `@mention`
 * targets on the shared public Swarm Board.
 * Optionally updates a teammate's model in-place (lead only) via the `model`
 * param — see #26. When `model` is set, `text` is optional: if omitted, the
 * model is updated without delivering a message.
 */
export async function executeTeamMessage(
  deps: ToolDeps,
  args: { to: string; text?: string; approve?: boolean; reject?: string; force?: boolean; model?: string; immediate?: boolean; visibility?: "public" | "direct"; sync_worktree?: boolean },
  sessionId: string,
  syncWorktree: SyncWorktreeFn = syncWorktreeWithLead,
  commitCount: CommitCountFn = countBranchCommits,
): Promise<string> {
  const activeTeam = findTeamBySession(deps.db, deps.registry, sessionId)
  if (!activeTeam) {
    const inactive = findInactiveTeamMembership(deps.db, sessionId)
    if (inactive && inactive.role === "member") {
      log(`team_message:late-discard member=${inactive.memberName ?? "unknown"} team=${inactive.teamName} teamStatus=${inactive.teamStatus} memberStatus=${inactive.memberStatus ?? "unknown"}`)
      if (inactive.teamStatus === "archived") {
        return `Team "${inactive.teamName}" has already been archived — late message discarded. You can stop now.`
      }
      return `Your session in team "${inactive.teamName}" is already ${inactive.memberStatus ?? "inactive"} — late message discarded. You can stop now.`
    }
    throw new Error("This session is not in a team.")
  }
  const teamInfo = activeTeam

  if (args.force && teamInfo.role !== "lead") {
    throw new Error("Only the lead can force-deliver a message to a completed teammate.")
  }

  if (args.sync_worktree && teamInfo.role !== "lead") {
    throw new Error("Only the lead can use sync_worktree.")
  }
  if (args.sync_worktree && args.to === "lead") {
    throw new Error("sync_worktree requires a teammate recipient, not 'lead'.")
  }

  if (args.visibility !== undefined && args.visibility !== "public" && args.visibility !== "direct") {
    throw new Error(`Invalid visibility "${args.visibility}" — expected "public" or "direct".`)
  }

  const senderName = teamInfo.role === "lead" ? "lead" : (teamInfo.memberName ?? "unknown")
  const senderParent = getMemberParent(deps.db, teamInfo.teamId, senderName)

  const comm = canCommunicate(deps.db, teamInfo.teamId, senderName, args.to)
  if (!comm.allowed) {
    throw new Error(comm.reason)
  }

  // In-place model update (lead only). Handled before recipient session
  // resolution so it works even when the member is idle/not in the registry,
  // and rejects terminal members explicitly. See #26.
  if (args.model !== undefined) {
    if (teamInfo.role !== "lead") throw new Error("Only the lead can update a teammate's model.")
    const parsed = parseModelId(args.model)
    if (!parsed) throw new Error(`Invalid model "${args.model}" — expected "provider/model" format (e.g. "anthropic/claude-sonnet").`)
    const member = deps.db.query("SELECT status FROM team_member WHERE team_id = ? AND name = ?")
      .get(teamInfo.teamId, args.to) as { status: string } | null
    if (!member) throw new Error(`Teammate "${args.to}" not found in team "${teamInfo.teamName}".`)
    if (member.status === "shutdown" || member.status === "error") {
      throw new Error(`Teammate "${args.to}" is shut down — spawn a new teammate instead of updating the model.`)
    }
    deps.db.run(
      "UPDATE team_member SET model = ?, time_updated = ? WHERE team_id = ? AND name = ?",
      [args.model, Date.now(), teamInfo.teamId, args.to],
    )
    log(`team_message:model-update to=${args.to} model=${args.model}`)

    // If there's no accompanying message, we're done — the new model applies
    // on the teammate's next natural delivery.
    if (!args.text) {
      return `Updated ${args.to}'s model to ${args.model}. It applies on their next turn.`
    }
  }

  if (args.text === undefined) {
    throw new Error("team_message requires either 'text' or 'model'.")
  }
  const text = args.text
  const swarmEnabled = deps.config.swarmBoard !== false
  const visibility: "public" | "direct" = senderParent !== null
    ? "direct"
    : (args.visibility ?? (swarmEnabled ? "public" : "direct"))

  const activeRows = deps.db.query(
    "SELECT name, status FROM team_member WHERE team_id = ? AND status NOT IN ('shutdown', 'error')",
  ).all(teamInfo.teamId) as Array<{ name: string; status: string }>
  const validNames = activeRows.map((r) => r.name)
  const mentions = extractMentions(text, validNames)

  const recipientSessionId = resolveRecipientSession(deps.db, deps.registry, teamInfo.teamId, args.to)

  // If recipient not found, store the message for later delivery (they may not be spawned yet)
  // Reject approve/reject flags for unspawned recipients — plan approval requires the member to exist
  if (!recipientSessionId && args.to !== "lead") {
    if (args.approve || args.reject) {
      throw new Error(`Cannot approve/reject plan for "${args.to}" — they haven't been spawned yet.`)
    }
    const { seq } = sendBoardMessage(deps.db, {
      teamId: teamInfo.teamId,
      from: senderName,
      to: args.to,
      content: text,
      visibility,
      mentions,
    })
    if (visibility === "public") {
      deps.onBoardEvent?.({ teamId: teamInfo.teamId, seq, from: senderName, to: args.to, preview: makeBoardPreview(text) })
    }
    log(`team_message:queued from=${senderName} to=${args.to} (recipient not yet spawned)`)
    return `Message queued for ${args.to} — they haven't been spawned yet. It will be delivered when they join the team.`
  }
  if (!recipientSessionId) throw new Error(`Recipient "${args.to}" not found in team "${teamInfo.teamName}"`)

  // Handle plan approval/rejection
  let messageText = text
  if (args.approve || args.reject) {
    if (args.approve && args.reject) {
      throw new Error("Cannot both approve and reject a plan.")
    }
    if (teamInfo.role !== "lead") {
      throw new Error("Only the lead can approve or reject plans.")
    }
    const recipient = deps.db.query(
      "SELECT plan_approval FROM team_member WHERE team_id = ? AND name = ?"
    ).get(teamInfo.teamId, args.to) as { plan_approval: string } | null
    if (!recipient || recipient.plan_approval !== "pending") {
      throw new Error(`Recipient "${args.to}" is not in plan approval mode (plan_approval is not pending).`)
    }
    if (args.approve) {
      deps.db.run(
        "UPDATE team_member SET plan_approval = 'approved', time_updated = ? WHERE team_id = ? AND name = ?",
        [Date.now(), teamInfo.teamId, args.to]
      )
      messageText = `[Plan Approved] ${args.text}`
    } else {
      deps.db.run(
        "UPDATE team_member SET plan_approval = 'rejected', time_updated = ? WHERE team_id = ? AND name = ?",
        [Date.now(), teamInfo.teamId, args.to]
      )
      messageText = `[Plan Rejected: ${args.reject}] ${args.text}`
    }
    deps.onStateChange?.(teamInfo.teamId, "plan_approval")
  }

  const { id: msgId, seq } = sendBoardMessage(deps.db, {
    teamId: teamInfo.teamId,
    from: senderName,
    to: args.to,
    content: messageText,
    visibility,
    mentions,
  })
  if (visibility === "public") {
    deps.onBoardEvent?.({ teamId: teamInfo.teamId, seq, from: senderName, to: args.to, preview: makeBoardPreview(messageText) })
  }

  const isToLead = args.to === "lead"

  // Helper to fan out secondary @mentions on public Swarm Board posts
  const fanOutMentions = (): void => {
    if (!swarmEnabled || visibility !== "public") return
    for (const target of mentions) {
      if (target === args.to || target === senderName || target === "all") continue
      if (!canCommunicate(deps.db, teamInfo.teamId, senderName, target).allowed) continue
      if (target === "lead") {
        wakeLeadIfPending(
          deps.client,
          deps.db,
          teamInfo.teamId,
          args.immediate ? { immediate: true, delivery: "steer" } : undefined,
        ).catch((err) => {
          log(`team_message:mention-wake-lead:failed err=${err instanceof Error ? err.message : String(err)}`)
        })
        continue
      }
      const targetRow = deps.db.query(
        "SELECT status, reported_to_lead FROM team_member WHERE team_id = ? AND name = ?",
      ).get(teamInfo.teamId, target) as { status: string; reported_to_lead: number } | null
      if (!targetRow || targetRow.status === "shutdown" || targetRow.status === "shutdown_requested" || targetRow.status === "error") {
        continue
      }
      if (targetRow.reported_to_lead === 1) {
        const allowWake = args.immediate === true || (teamInfo.role === "lead" && !isCourtesyReply(messageText))
        if (!allowWake) continue
        const budget = checkPeerExchangeBudget(
          deps.db,
          teamInfo.teamId,
          senderName,
          target,
          deps.config.peerMessageLimit,
          deps.config.peerMessageWindowMs,
        )
        if (!budget.allowed) continue
        if (teamInfo.role === "lead") {
          resetCompletionForWake(deps.db, teamInfo.teamId, target)
        }
      }
      const targetSession = resolveRecipientSession(deps.db, deps.registry, teamInfo.teamId, target)
      if (!targetSession) continue
      const steerTarget = args.immediate === true || (args.immediate !== false && deps.config.immediateDelivery && targetRow.status === "busy")
      const targetModel = getMemberModel(deps.db, teamInfo.teamId, target)
      advanceBoardCursor(deps.db, teamInfo.teamId, target, seq)
      deps.client.session.promptAsync({
        sessionID: targetSession,
        parts: [{ type: "text", text: `[Swarm Board mention from ${senderName} (to ${args.to})]: ${messageText}` }],
        ...(targetModel ? { model: targetModel } : {}),
        ...(steerTarget ? { delivery: "steer" as const } : {}),
      }).catch((err) => {
        log(`team_message:mention-deliver:failed to=${target} err=${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }

  // Lead-bound messages: store in DB, then wake the lead with a minimal promptAsync.
  // The system prompt transform delivers the actual message content on the lead's next turn.
  if (isToLead) {
    const senderStatus = teamInfo.role === "lead"
      ? "lead"
      : (deps.db.query("SELECT status FROM team_member WHERE team_id = ? AND name = ?")
          .get(teamInfo.teamId, senderName) as { status: string } | null)?.status
    const alreadyReported = teamInfo.role !== "lead" && hasReportedCompletion(deps.db, teamInfo.teamId, senderName)
    if (senderStatus === "shutdown_requested" || senderStatus === "shutdown" || alreadyReported) {
      suppressMessageWake(deps.db, msgId)
      log(`team_message:wake-lead:skip-followup from=${senderName} status=${senderStatus} reported=${alreadyReported}`)
      fanOutMentions()
      return `Message sent to ${args.to}.`
    }

    log(`team_message:wake-lead from=${senderName} recipientSession=${recipientSessionId}`)
    wakeLeadIfPending(
      deps.client,
      deps.db,
      teamInfo.teamId,
      args.immediate ? { immediate: true, delivery: "steer" } : undefined,
    ).catch((err) => {
      log(`team_message:wake-lead:failed from=${senderName} err=${err instanceof Error ? err.message : String(err)}`)
    })
    fanOutMentions()
    return `Message sent to ${args.to}.`
  }

  const recipientRow = deps.db.query(
    "SELECT status, worktree_dir, worktree_branch, last_merged_commit FROM team_member WHERE team_id = ? AND name = ?",
  ).get(teamInfo.teamId, args.to) as {
    status: string
    worktree_dir: string | null
    worktree_branch: string | null
    last_merged_commit: string | null
  } | null
  const recipientStatus = recipientRow?.status ?? "ready"

  // Terminal or shutting-down teammates are never woken.
  if (recipientStatus === "shutdown" || recipientStatus === "shutdown_requested" || recipientStatus === "error") {
    fanOutMentions()
    return `Message stored for ${args.to} (teammate is ${recipientStatus} — message will not wake them).`
  }

  let syncSuffix = ""
  let syncPrefix = ""
  if (args.sync_worktree === true) {
    if (!recipientRow?.worktree_dir || !recipientRow?.worktree_branch) {
      syncSuffix = " (sync_worktree skipped: no git worktree for this teammate)"
    } else if (recipientRow.status === "busy") {
      throw new Error(`Cannot sync ${args.to}'s worktree while they are busy. Wait until they are ready (idle), then retry with sync_worktree: true.`)
    } else {
      const unmerged = await commitCount(
        recipientRow.worktree_branch,
        deps.directory,
        recipientRow.last_merged_commit ?? undefined,
      )
      if (unmerged > 0) {
        throw new Error(`Cannot sync ${args.to}'s worktree while they have ${unmerged} unmerged commit(s). Run team_merge({ member: "${args.to}" }) first, then retry with sync_worktree: true.`)
      }
      const syncResult = await syncWorktree(recipientRow.worktree_dir, deps.directory)
      if (!syncResult.ok) {
        if (syncResult.status === "dirty_worktree") {
          throw new Error(`Cannot sync ${args.to}'s worktree — it has uncommitted changes. Ask ${args.to} to commit first, then retry with sync_worktree: true.`)
        }
        throw new Error(`Cannot sync ${args.to}'s worktree with lead HEAD: ${syncResult.error ?? syncResult.status}`)
      }
      if (syncResult.status === "synced" && syncResult.newHead) {
        deps.db.run(
          "UPDATE team_member SET last_merged_commit = ?, time_updated = ? WHERE team_id = ? AND name = ?",
          [syncResult.newHead, Date.now(), teamInfo.teamId, args.to],
        )
        syncPrefix = `[Worktree synced to lead HEAD ${syncResult.leadHead?.slice(0, 7) ?? ""}] `
        syncSuffix = ` Worktree synced to lead HEAD (${syncResult.leadHead?.slice(0, 7) ?? "HEAD"}).`
      } else {
        syncSuffix = " Worktree already up to date with lead HEAD."
      }
      if (syncResult.leadDirty) {
        syncSuffix += ` Warning: lead still has uncommitted local changes not in HEAD — commit them on lead first if ${args.to} needs them.`
      }
    }
  }

  // Guard: skip promptAsync delivery to teammates who have already reported completion (issue #3),
  // unless:
  //   - the lead passes `force: true`, OR
  //   - the lead sends a substantive follow-up (non-courtesy) within the re-wake budget, OR
  //   - a peer sends an immediate steer within the peer-exchange budget.
  const wasCompleted = hasReportedCompletion(deps.db, teamInfo.teamId, args.to)
  if (wasCompleted && !args.force) {
    if (teamInfo.role === "lead") {
      if (isCourtesyReply(messageText)) {
        fanOutMentions()
        return `Message stored for ${args.to} (teammate has completed their task — courtesy message will not wake them). Pass force:true to re-activate them.`
      }
      const budget = checkPeerExchangeBudget(
        deps.db,
        teamInfo.teamId,
        senderName,
        args.to,
        deps.config.peerMessageLimit,
        deps.config.peerMessageWindowMs,
      )
      if (!budget.allowed) {
        fanOutMentions()
        return `Message stored for ${args.to} (re-wake rate limit reached — pass force:true as lead to override).`
      }
    } else if (args.immediate === true && swarmEnabled) {
      const budget = checkPeerExchangeBudget(
        deps.db,
        teamInfo.teamId,
        senderName,
        args.to,
        deps.config.peerMessageLimit,
        deps.config.peerMessageWindowMs,
      )
      if (!budget.allowed) {
        fanOutMentions()
        return `Message stored for ${args.to} (peer exchange limit reached — pass force:true as lead to override).`
      }
    } else {
      fanOutMentions()
      return `Message stored for ${args.to} (teammate has completed their task — message will not wake them). Pass force:true to re-activate them.`
    }
  }

  if (wasCompleted && teamInfo.role === "lead") {
    resetCompletionForWake(deps.db, teamInfo.teamId, args.to)
    deps.progressTracker.resetStepCount(recipientSessionId)
  }

  // For member-to-member messages, fire-and-forget delivery is safe.
  // Deliver on the recipient's configured model, if any (#26).
  let deliveryText = `[Team message from ${senderName}]: ${syncPrefix}${messageText}`
  if (swarmEnabled) {
    const delta = getBoardDelta(deps.db, teamInfo.teamId, args.to, { excludeIds: [msgId] })
    const deltaText = formatBoardDelta(delta)
    if (deltaText) {
      deliveryText = `${deltaText}\n\n${deliveryText}`
    }
    const maxSeq = delta.reduce((acc, entry) => Math.max(acc, entry.seq), seq)
    advanceBoardCursor(deps.db, teamInfo.teamId, args.to, maxSeq)
  }

  const shouldSteer = args.immediate === true || (args.immediate !== false && deps.config.immediateDelivery && recipientStatus === "busy")
  const recipientModel = getMemberModel(deps.db, teamInfo.teamId, args.to)
  deps.client.session.promptAsync({
    sessionID: recipientSessionId,
    parts: [{ type: "text", text: deliveryText }],
    ...(recipientModel ? { model: recipientModel } : {}),
    ...(shouldSteer ? { delivery: "steer" as const } : {}),
  }).then(() => {
    markDelivered(deps.db, msgId)
  }).catch((err) => {
    log(`team_message:deliver:failed to=${args.to} err=${err instanceof Error ? err.message : String(err)}`)
  })

  fanOutMentions()
  return `Message sent to ${args.to}.${syncSuffix}`
}
