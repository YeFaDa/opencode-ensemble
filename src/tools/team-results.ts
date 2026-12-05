import type { ToolDeps } from "../types"
import { requireTeamMember } from "./shared"
import { parseTaskResult, formatTaskResult } from "../result-parser"
import { advanceBoardCursor } from "../board"

/** Row shape for unread messages query. */
interface UnreadMessageRow {
  id: string
  from_name: string
  content: string
  time_created: number
}

/** Row shape for pointer-based Swarm Board queries. */
interface BoardPointerRow {
  id: string
  seq: number
  from_name: string
  to_name: string | null
  content: string
  visibility: "public" | "direct"
  time_created: number
}

function formatBoardMessage(row: BoardPointerRow): string {
  const parsed = parseTaskResult(row.content)
  const target = row.to_name ?? "all"
  if (parsed) {
    return `[Board #${row.seq} | ${row.from_name} -> ${target}]:\n${formatTaskResult(row.from_name, parsed)}`
  }
  return `[Board #${row.seq} | ${row.from_name} -> ${target}]:\n${row.content}`
}

/**
 * Retrieve unread messages from the caller's inbox, or fetch Swarm Board
 * entries by pointer (`seq`) or range (`since_seq`).
 *
 * - When `seq` is provided: fetches that single board entry without draining
 *   unrelated unread inbox flags. Private (`direct`) messages are only
 *   visible to the sender, recipient, or team lead.
 * - When `since_seq` is provided: fetches public board entries with `seq > since_seq`
 *   (optionally filtered by `from`, capped by `limit`) and advances the caller's cursor.
 * - Default (neither `seq` nor `since_seq`): returns unread inbox messages and marks them read.
 */
export async function executeTeamResults(
  deps: ToolDeps,
  args: { from?: string; seq?: number; since_seq?: number; limit?: number },
  sessionId: string,
): Promise<string> {
  const team = requireTeamMember(deps, sessionId)
  const inbox = team.role === "lead" ? "lead" : (team.memberName ?? "")

  if (args.seq !== undefined) {
    if (!Number.isInteger(args.seq) || args.seq < 1) {
      throw new Error(`Invalid seq "${args.seq}" — expected a positive integer.`)
    }
    const row = deps.db
      .query(
        `SELECT id, seq, from_name, to_name, content, visibility, time_created
         FROM team_message
         WHERE team_id = ? AND seq = ?`,
      )
      .get(team.teamId, args.seq) as BoardPointerRow | null

    const visible =
      row !== null &&
      (row.visibility === "public" ||
        team.role === "lead" ||
        row.from_name === inbox ||
        row.to_name === inbox)
    if (!visible || !row) {
      throw new Error(`Board message #${args.seq} not found or not accessible.`)
    }
    return formatBoardMessage(row)
  }

  if (args.since_seq !== undefined) {
    if (!Number.isInteger(args.since_seq) || args.since_seq < 0) {
      throw new Error(`Invalid since_seq "${args.since_seq}" — expected a non-negative integer.`)
    }
    const rawLimit = args.limit ?? 20
    const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20

    const rows = args.from
      ? (deps.db
          .query(
            `SELECT id, seq, from_name, to_name, content, visibility, time_created
             FROM team_message
             WHERE team_id = ? AND visibility = 'public' AND seq IS NOT NULL AND seq > ? AND from_name = ?
             ORDER BY seq ASC LIMIT ?`,
          )
          .all(team.teamId, args.since_seq, args.from, limit) as BoardPointerRow[])
      : (deps.db
          .query(
            `SELECT id, seq, from_name, to_name, content, visibility, time_created
             FROM team_message
             WHERE team_id = ? AND visibility = 'public' AND seq IS NOT NULL AND seq > ?
             ORDER BY seq ASC LIMIT ?`,
          )
          .all(team.teamId, args.since_seq, limit) as BoardPointerRow[])

    if (rows.length === 0) return `No board messages after #${args.since_seq}.`

    const maxSeq = rows.reduce((acc, r) => Math.max(acc, r.seq), args.since_seq)
    advanceBoardCursor(deps.db, team.teamId, inbox, maxSeq)
    return rows.map(formatBoardMessage).join("\n\n")
  }

  const rows = args.from
    ? (deps.db
        .query(
          `SELECT id, from_name, content, time_created FROM team_message
           WHERE team_id = ? AND read = 0 AND (to_name = ? OR to_name IS NULL) AND from_name = ?
           ORDER BY time_created ASC`,
        )
        .all(team.teamId, inbox, args.from) as UnreadMessageRow[])
    : (deps.db
        .query(
          `SELECT id, from_name, content, time_created FROM team_message
           WHERE team_id = ? AND read = 0 AND (to_name = ? OR to_name IS NULL)
           ORDER BY time_created ASC`,
        )
        .all(team.teamId, inbox) as UnreadMessageRow[])

  if (rows.length === 0) return "No unread messages."

  // Mark all returned messages as read
  const ids = rows.map((r) => r.id)
  const placeholders = ids.map(() => "?").join(", ")
  deps.db.run(`UPDATE team_message SET read = 1 WHERE id IN (${placeholders})`, ids)

  // Format output — parse structured task results when present
  return rows.map((r) => {
    const parsed = parseTaskResult(r.content)
    if (parsed) return formatTaskResult(r.from_name, parsed)
    return `[Message from ${r.from_name}]:\n${r.content}`
  }).join("\n\n")
}
