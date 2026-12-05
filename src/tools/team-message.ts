import type { ToolDeps } from "../types"
import { resolveRecipientSession } from "../types"
import { requireTeamMember } from "./shared"
import { sendBoardMessage, markDelivered, hasReportedCompletion, suppressMessageWake } from "../messaging"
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
  args: { to: string; text?: string; approve?: boolean; reject?: string; force?: boolean; model?: string; immediate?: boolean; visibility?: "public" | "direct" },
  sessionId: string,
): Promise<string> {
  const teamInfo = requireTeamMember(deps, sessionId)

  if (args.force && teamInfo.role !== "lead") {
    throw new Error("Only the lead can force-deliver a message to a completed teammate.")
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
      if (targetRow.reported_to_lead === 1 && args.immediate !== true) continue
      if (targetRow.reported_to_lead === 1 && args.immediate === true) {
        const budget = checkPeerExchangeBudget(
          deps.db,
          teamInfo.teamId,
          senderName,
          target,
          deps.config.peerMessageLimit,
          deps.config.peerMessageWindowMs,
        )
        if (!budget.allowed) continue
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
    "SELECT status FROM team_member WHERE team_id = ? AND name = ?",
  ).get(teamInfo.teamId, args.to) as { status: string } | null
  const recipientStatus = recipientRow?.status ?? "ready"

  // Guard: skip promptAsync delivery to teammates who have already reported completion (issue #3),
  // unless the lead forces it OR a peer sends an immediate steer within the peer-exchange budget.
  if (hasReportedCompletion(deps.db, teamInfo.teamId, args.to) && !args.force) {
    if (
      args.immediate === true &&
      swarmEnabled &&
      recipientStatus !== "shutdown" &&
      recipientStatus !== "shutdown_requested" &&
      recipientStatus !== "error"
    ) {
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

  // For member-to-member messages, fire-and-forget delivery is safe.
  // Deliver on the recipient's configured model, if any (#26).
  let deliveryText = `[Team message from ${senderName}]: ${messageText}`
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
  return `Message sent to ${args.to}.`
}
