import type { Database } from "./db"

/** A single message entry on the shared Swarm Board. */
export interface BoardEntry {
  id: string
  seq: number
  from: string
  to: string | null
  content: string
  visibility: "public" | "direct"
  mentions: string[]
  timeCreated: number
}

interface RawBoardRow {
  id: string
  seq: number
  from_name: string
  to_name: string | null
  content: string
  visibility: "public" | "direct"
  mentions: string | null
  time_created: number
}

function parseMentions(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === "string")
  } catch {
    return []
  }
}

function toBoardEntry(row: RawBoardRow): BoardEntry {
  return {
    id: row.id,
    seq: row.seq,
    from: row.from_name,
    to: row.to_name,
    content: row.content,
    visibility: row.visibility,
    mentions: parseMentions(row.mentions),
    timeCreated: row.time_created,
  }
}

/**
 * Extract valid `@name` mentions from message text.
 * Ignores email-like tokens (`user@example.com`) and deduplicates in lowercase.
 */
export function extractMentions(text: string, validNames: string[]): string[] {
  const allowed = new Set(validNames.map((n) => n.toLowerCase()))
  allowed.add("all")
  allowed.add("lead")
  const found: string[] = []
  const seen = new Set<string>()
  const pattern = /(?:^|[\s([{"'])@([a-z0-9][a-z0-9_-]{0,63})\b/gi
  for (const match of text.matchAll(pattern)) {
    const name = match[1]?.toLowerCase()
    if (!name || !allowed.has(name) || seen.has(name)) continue
    seen.add(name)
    found.push(name)
  }
  return found
}

/** Return the next monotonic board sequence number for a team. */
export function nextBoardSeq(db: Database, teamId: string): number {
  const row = db
    .query("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM team_message WHERE team_id = ?")
    .get(teamId) as { next_seq: number } | null
  return row?.next_seq ?? 1
}

/** Read the last board sequence number seen by a team member or lead. */
export function getBoardCursor(db: Database, teamId: string, readerName: string): number {
  if (readerName === "lead") {
    const row = db
      .query("SELECT lead_board_seq FROM team WHERE id = ?")
      .get(teamId) as { lead_board_seq: number } | null
    return row?.lead_board_seq ?? 0
  }
  const row = db
    .query("SELECT last_board_seq FROM team_member WHERE team_id = ? AND name = ?")
    .get(teamId, readerName) as { last_board_seq: number } | null
  return row?.last_board_seq ?? 0
}

/** Advance a member's or lead's board cursor monotonically. */
export function advanceBoardCursor(db: Database, teamId: string, readerName: string, seq: number): void {
  if (seq <= 0) return
  if (readerName === "lead") {
    db.run("UPDATE team SET lead_board_seq = MAX(lead_board_seq, ?) WHERE id = ?", [seq, teamId])
    return
  }
  db.run(
    "UPDATE team_member SET last_board_seq = MAX(last_board_seq, ?) WHERE team_id = ? AND name = ?",
    [seq, teamId, readerName],
  )
}

/**
 * Fetch unread public Swarm Board entries newer than the reader's cursor.
 * Excludes messages authored by the reader or listed in `excludeIds`.
 */
export function getBoardDelta(
  db: Database,
  teamId: string,
  readerName: string,
  options: { limit?: number; excludeIds?: string[] } = {},
): BoardEntry[] {
  const cursor = getBoardCursor(db, teamId, readerName)
  const limit = options.limit ?? 8
  const exclude = new Set(options.excludeIds ?? [])
  const rows = db
    .query(
      `SELECT id, seq, from_name, to_name, content, visibility, mentions, time_created
       FROM team_message
       WHERE team_id = ? AND visibility = 'public' AND seq IS NOT NULL AND seq > ? AND from_name != ?
       ORDER BY seq ASC`,
    )
    .all(teamId, cursor, readerName) as RawBoardRow[]
  return rows
    .filter((r) => !exclude.has(r.id))
    .slice(0, Math.max(0, limit))
    .map(toBoardEntry)
}

/** Fetch the most recent public Swarm Board entries in chronological order. */
export function getRecentBoardMessages(db: Database, teamId: string, limit = 6): BoardEntry[] {
  const rows = db
    .query(
      `SELECT id, seq, from_name, to_name, content, visibility, mentions, time_created
       FROM team_message
       WHERE team_id = ? AND visibility = 'public' AND seq IS NOT NULL
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(teamId, Math.max(0, limit)) as RawBoardRow[]
  return rows.reverse().map(toBoardEntry)
}

/** Collapse whitespace and truncate content into a single-line board preview. */
export function makeBoardPreview(content: string, maxLen = 80): string {
  const singleLine = content.replace(/\s+/g, " ").trim()
  if (maxLen <= 1) return singleLine.slice(0, Math.max(0, maxLen))
  if (singleLine.length <= maxLen) return singleLine
  return `${singleLine.slice(0, maxLen - 1)}…`
}

/** Format a compact multi-line Swarm Board digest for prompt injection. */
export function formatBoardDelta(entries: BoardEntry[], maxCharsPerMsg = 240): string {
  if (entries.length === 0) return ""
  const lines = ["[Swarm Board updates]:"]
  for (const entry of entries) {
    const target = entry.to ?? "all"
    const singleLine = entry.content.replace(/\s+/g, " ").trim()
    const preview = makeBoardPreview(entry.content, maxCharsPerMsg)
    const hint = singleLine.length > maxCharsPerMsg ? ` [full: team_results({ seq: ${entry.seq} })]` : ""
    lines.push(`- #${entry.seq} ${entry.from} -> ${target}: ${preview}${hint}`)
  }
  return lines.join("\n")
}

/**
 * Check whether a sender is still within the peer-exchange budget to a recipient
 * inside the rolling time window. Prevents ping-pong loops on re-engagement.
 */
export function checkPeerExchangeBudget(
  db: Database,
  teamId: string,
  fromName: string,
  toName: string,
  limit: number,
  windowMs: number,
): { allowed: boolean; count: number } {
  if (limit <= 0) return { allowed: true, count: 0 }
  const cutoff = Date.now() - windowMs
  const row = db
    .query(
      `SELECT COUNT(*) AS c FROM team_message
       WHERE team_id = ? AND from_name = ? AND to_name = ? AND time_created >= ?`,
    )
    .get(teamId, fromName, toName, cutoff) as { c: number } | null
  const count = row?.c ?? 0
  return { allowed: count < limit, count }
}
