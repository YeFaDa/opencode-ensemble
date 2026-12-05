import type { Database } from "./db"
import { generateId } from "./util"
import { nextBoardSeq } from "./board"

const MAX_CONTENT_BYTES = 10 * 1024 // 10KB

/** Input for sending a direct message. */
export interface SendMessageInput {
  teamId: string
  from: string
  to: string
  content: string
  visibility?: "public" | "direct"
  mentions?: string[]
}

/** Input for broadcasting a message. */
export interface BroadcastMessageInput {
  teamId: string
  from: string
  content: string
  visibility?: "public" | "direct"
  mentions?: string[]
}

/** A message row from the database. */
export interface MessageRow {
  id: string
  team_id: string
  from_name: string
  to_name: string | null
  content: string
  delivered: number
  time_created: number
}

/**
 * Insert a direct message into team_message with board sequence metadata.
 * Returns `{ id, seq }`. Throws if content exceeds 10KB.
 */
export function sendBoardMessage(db: Database, input: SendMessageInput): { id: string; seq: number } {
  if (new TextEncoder().encode(input.content).length > MAX_CONTENT_BYTES) {
    throw new Error("Message content exceeds 10KB limit")
  }
  const id = generateId("msg")
  const seq = nextBoardSeq(db, input.teamId)
  const visibility = input.visibility ?? "public"
  const mentions = JSON.stringify(input.mentions ?? [])
  db.run(
    `INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    [id, input.teamId, input.from, input.to, input.content, Date.now(), seq, visibility, mentions],
  )
  return { id, seq }
}

/**
 * Insert a direct message into team_message. Returns the message ID.
 * Throws if content exceeds 10KB.
 */
export function sendMessage(db: Database, input: SendMessageInput): string {
  return sendBoardMessage(db, input).id
}

/**
 * Insert a broadcast message (to_name = NULL) into team_message with board sequence metadata.
 * Returns `{ id, seq }`. Throws if content exceeds 10KB.
 */
export function broadcastBoardMessage(db: Database, input: BroadcastMessageInput): { id: string; seq: number } {
  if (new TextEncoder().encode(input.content).length > MAX_CONTENT_BYTES) {
    throw new Error("Message content exceeds 10KB limit")
  }
  const id = generateId("msg")
  const seq = nextBoardSeq(db, input.teamId)
  const visibility = input.visibility ?? "public"
  const mentions = JSON.stringify(input.mentions ?? [])
  db.run(
    `INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions)
     VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?)`,
    [id, input.teamId, input.from, input.content, Date.now(), seq, visibility, mentions],
  )
  return { id, seq }
}

/**
 * Insert a broadcast message (to_name = NULL) into team_message. Returns the message ID.
 * Throws if content exceeds 10KB.
 */
export function broadcastMessage(db: Database, input: BroadcastMessageInput): string {
  return broadcastBoardMessage(db, input).id
}

/**
 * Get all undelivered messages for a team. Messages already read via
 * team_results are excluded — re-injecting or re-sending them would duplicate
 * content the recipient has already seen.
 */
export function getUndeliveredMessages(db: Database, teamId: string): MessageRow[] {
  return db.query(
    "SELECT * FROM team_message WHERE team_id = ? AND read = 0 AND delivered = 0 ORDER BY time_created ASC"
  ).all(teamId) as MessageRow[]
}

/**
 * Mark a message as delivered.
 */
export function markDelivered(db: Database, messageId: string): void {
  db.run("UPDATE team_message SET delivered = 1 WHERE id = ?", [messageId])
}

/**
 * Mark a message as not wake-eligible. Used for follow-up messages from a
 * teammate that already reported completion: they still reach the system
 * prompt and team_results, but must not queue a wake that can land after
 * team_cleanup (#48).
 */
export function suppressMessageWake(db: Database, messageId: string): void {
  db.run("UPDATE team_message SET wake_suppressed = 1 WHERE id = ?", [messageId])
}

/**
 * Check if a teammate has reported completion to the lead.
 * Returns true if the reported_to_lead flag is set on the member.
 */
export function hasReportedCompletion(db: Database, teamId: string, memberName: string): boolean {
  const row = db.query(
    "SELECT reported_to_lead FROM team_member WHERE team_id = ? AND name = ?"
  ).get(teamId, memberName) as { reported_to_lead: number } | null
  return row?.reported_to_lead === 1
}

const COURTESY_EN_THANKS = /^(?:thanks|thank you|thx|ty|cheers)(?:\s+(?:so much|a lot|again|everyone|all|for\s+[\w\s'-]{1,28}|[\w-]{1,24}))?$/
const COURTESY_EN_ACKS = /^(?:got it|noted|acknowledged|ok|okay|k|sounds good|looks good|lgtm|great|great job|great work|nice work|good job|well done|awesome|perfect|cool|appreciate it|all good|understood|roger|copy that|will do|standing by|anything else|no more questions|you'?re welcome|np|no problem)(?:\s+(?:thanks|thank you|everyone|all|[\w-]{1,20}))?$/
const COURTESY_ZH = /^(?:谢谢|多谢|感谢|收到|好的|好|明白|知道了|了解|辛苦了|不错|可以|没问题|太好了|还有别的吗|还有什么吗|还有其他吗)(?:[\s,，]*(?:你|大家|啦|了|哈|谢谢|感谢|辛苦了))?$/

/**
 * Return true if `text` is a short pure courtesy/acknowledgment reply that should
 * not wake a completed teammate unless `force: true` is passed.
 */
export function isCourtesyReply(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 80) return false
  if (/[\r\n`]/.test(trimmed)) return false
  if (/(?:\/|\.(?:ts|tsx|js|jsx|py|rs|go|md|json)\b)/i.test(trimmed)) return false
  const normalized = trimmed.toLowerCase().replace(/[!?.。！？,~]+$/g, "").trim()
  if (!normalized) return false
  return COURTESY_EN_THANKS.test(normalized) || COURTESY_EN_ACKS.test(normalized) || COURTESY_ZH.test(normalized)
}

/**
 * Reset a teammate's completion flag and advance `last_wake_msg_rowid` to the
 * current max `team_message.rowid` for the team so the next round's report is
 * tracked cleanly without re-tripping on previous rounds' messages.
 */
export function resetCompletionForWake(db: Database, teamId: string, memberName: string): void {
  db.run(
    `UPDATE team_member
     SET reported_to_lead = 0,
         last_wake_msg_rowid = COALESCE((SELECT MAX(rowid) FROM team_message WHERE team_id = ?), 0),
         time_updated = ?
     WHERE team_id = ? AND name = ?`,
    [teamId, Date.now(), teamId, memberName],
  )
}
