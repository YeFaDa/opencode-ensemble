import type { ToolDeps } from "../types"
import { findTeamBySession, findInactiveTeamMembership } from "../types"
import { broadcastBoardMessage, markDelivered, hasReportedCompletion } from "../messaging"
import { getSessionSelection } from "../member-model"
import { log } from "../log"
import { extractMentions, advanceBoardCursor, makeBoardPreview } from "../board"
import { filterBroadcastTargets, getMemberParent } from "../family"

/**
 * Execute the team_broadcast tool. Sends a message to all team members + lead (excluding sender).
 * Supports `immediate: true` to steer busy recipients mid-turn on V2 hosts.
 * Scoped helpers broadcast only within their nuclear family and stay off the global Swarm Board.
 */
export async function executeTeamBroadcast(
  deps: ToolDeps,
  args: { text: string; immediate?: boolean },
  sessionId: string,
): Promise<string> {
  const activeTeam = findTeamBySession(deps.db, deps.registry, sessionId)
  if (!activeTeam) {
    const inactive = findInactiveTeamMembership(deps.db, sessionId)
    if (inactive && inactive.role === "member") {
      log(`team_broadcast:late-discard member=${inactive.memberName ?? "unknown"} team=${inactive.teamName} teamStatus=${inactive.teamStatus} memberStatus=${inactive.memberStatus ?? "unknown"}`)
      if (inactive.teamStatus === "archived") {
        return `Team "${inactive.teamName}" has already been archived — late message discarded. You can stop now.`
      }
      return `Your session in team "${inactive.teamName}" is already ${inactive.memberStatus ?? "inactive"} — late message discarded. You can stop now.`
    }
    throw new Error("This session is not in a team.")
  }
  const teamInfo = activeTeam

  const senderName = teamInfo.role === "lead" ? "lead" : (teamInfo.memberName ?? "unknown")
  const senderParent = getMemberParent(deps.db, teamInfo.teamId, senderName)
  const visibility = senderParent !== null ? "direct" : "public"
  const members = deps.registry.listByTeam(teamInfo.teamId)
  const mentions = extractMentions(args.text, members.map((m) => m.memberName))

  const { id: msgId, seq } = broadcastBoardMessage(deps.db, {
    teamId: teamInfo.teamId,
    from: senderName,
    content: args.text,
    visibility,
    mentions,
  })
  if (visibility === "public") {
    deps.onBoardEvent?.({ teamId: teamInfo.teamId, seq, from: senderName, to: null, preview: makeBoardPreview(args.text) })
  }

  // Collect all recipient session IDs (excluding sender)
  const rawRecipients: Array<{ name: string; sessionId: string }> = []

  // Add lead if sender is not lead. Resolve from the DB fresh: the team may
  // have been archived since requireTeamMember() ran.
  let leadSelection: Awaited<ReturnType<typeof getSessionSelection>> = {}
  if (teamInfo.role !== "lead") {
    const leadSession = deps.db.query("SELECT lead_session_id FROM team WHERE id = ? AND status = 'active'")
      .get(teamInfo.teamId) as { lead_session_id: string } | null
    if (leadSession?.lead_session_id) {
      rawRecipients.push({ name: "lead", sessionId: leadSession.lead_session_id })
      // V1 broadcasts are normal user turns; preserve the lead's agent/model (#37).
      if (!deps.client.agent) {
        leadSelection = await getSessionSelection(deps.client, leadSession.lead_session_id).catch(() => ({}))
      }
    }
  }

  // Add all members except sender
  for (const member of members) {
    if (member.sessionId !== sessionId) {
      rawRecipients.push({ name: member.memberName, sessionId: member.sessionId })
    }
  }

  const recipients = filterBroadcastTargets(deps.db, teamInfo.teamId, senderName, rawRecipients)

  // Fire-and-forget: deliver to all recipients. Message is already persisted in DB.
  // Skip completed teammates to prevent re-waking them (issue #3).
  let delivered = 0
  let skipped = 0
  for (const recipient of recipients) {
    if (recipient.name !== "lead" && hasReportedCompletion(deps.db, teamInfo.teamId, recipient.name)) {
      skipped++
      continue
    }
    if (recipient.name === "lead") {
      const active = deps.db.query("SELECT 1 FROM team WHERE id = ? AND status = 'active'").get(teamInfo.teamId)
      if (!active) {
        skipped++
        continue
      }
    }

    let shouldSteer = false
    if (recipient.name === "lead") {
      shouldSteer = args.immediate === true || mentions.includes("lead")
    } else {
      const row = deps.db.query("SELECT status FROM team_member WHERE team_id = ? AND name = ?")
        .get(teamInfo.teamId, recipient.name) as { status: string } | null
      shouldSteer = args.immediate === true || (args.immediate !== false && deps.config.immediateDelivery && row?.status === "busy")
    }

    if (deps.config.swarmBoard !== false) {
      advanceBoardCursor(deps.db, teamInfo.teamId, recipient.name, seq)
    }

    deps.client.session.promptAsync({
      sessionID: recipient.sessionId,
      parts: [{ type: "text", text: `[Team broadcast from ${senderName}]: ${args.text}` }],
      ...(shouldSteer ? { delivery: "steer" as const } : {}),
      ...(recipient.name === "lead" && leadSelection.agent ? { agent: leadSelection.agent } : {}),
      ...(recipient.name === "lead" && leadSelection.model ? { model: leadSelection.model } : {}),
    }).then(() => {
      delivered++
      if (delivered === 1) markDelivered(deps.db, msgId)
    }).catch((err) => {
      log(`team_broadcast:deliver:failed to=${recipient.name} err=${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const sent = recipients.length - skipped
  return `Broadcast sent to ${sent} recipient${sent !== 1 ? "s" : ""}.`
}
