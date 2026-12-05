import { describe, test, expect, beforeEach } from "bun:test"
import { setupDb, insertTeam, insertMember } from "./helpers"
import type { Database } from "../src/db"
import {
  extractMentions,
  nextBoardSeq,
  getBoardCursor,
  advanceBoardCursor,
  getBoardDelta,
  getRecentBoardMessages,
  formatBoardDelta,
  checkPeerExchangeBudget,
  makeBoardPreview,
} from "../src/board"

describe("Swarm Board (src/board.ts)", () => {
  let db: Database

  beforeEach(() => {
    db = setupDb()
    insertTeam(db, "t1", "swarm", "lead-sess")
    insertMember(db, "t1", "alice", "sess-alice")
    insertMember(db, "t1", "api-dev", "sess-api")
    insertMember(db, "t1", "qa", "sess-qa")
  })

  test("extractMentions finds valid @mentions, @all, @lead and ignores emails", () => {
    const mentions = extractMentions(
      "Hey @api-dev and @lead, check user@example.com and @unknown-user, cc @API-DEV @all",
      ["alice", "api-dev", "qa"],
    )
    expect(mentions).toEqual(["api-dev", "lead", "all"])
  })

  test("nextBoardSeq increments monotonically per team", () => {
    expect(nextBoardSeq(db, "t1")).toBe(1)
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility) VALUES ('m1', 't1', 'alice', 'lead', 'hi', 0, 1000, 1, 'public')",
    )
    expect(nextBoardSeq(db, "t1")).toBe(2)
  })

  test("getBoardCursor and advanceBoardCursor track lead and member cursors monotonically", () => {
    expect(getBoardCursor(db, "t1", "lead")).toBe(0)
    expect(getBoardCursor(db, "t1", "alice")).toBe(0)

    advanceBoardCursor(db, "t1", "lead", 4)
    advanceBoardCursor(db, "t1", "lead", 2) // must not regress
    expect(getBoardCursor(db, "t1", "lead")).toBe(4)

    advanceBoardCursor(db, "t1", "alice", 3)
    advanceBoardCursor(db, "t1", "alice", 1) // must not regress
    expect(getBoardCursor(db, "t1", "alice")).toBe(3)
  })

  test("getBoardDelta returns unread public entries excluding self and excludeIds", () => {
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions) VALUES ('m1', 't1', 'lead', 'alice', 'brief', 1, 1000, 1, 'public', '[]')",
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions) VALUES ('m2', 't1', 'alice', 'api-dev', 'secret', 0, 1001, 2, 'direct', '[]')",
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions) VALUES ('m3', 't1', 'qa', 'lead', 'found bug', 0, 1002, 3, 'public', '[\"api-dev\"]')",
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions) VALUES ('m4', 't1', 'api-dev', 'qa', 'my own msg', 0, 1003, 4, 'public', '[]')",
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility, mentions) VALUES ('m5', 't1', 'lead', NULL, 'ship it', 0, 1004, 5, 'public', '[]')",
    )

    advanceBoardCursor(db, "t1", "api-dev", 1)
    const delta = getBoardDelta(db, "t1", "api-dev", { excludeIds: ["m5"] })
    expect(delta.map((d) => d.id)).toEqual(["m3"])
    expect(delta[0]!.mentions).toEqual(["api-dev"])
  })

  test("getRecentBoardMessages returns latest public entries in chronological order", () => {
    for (let i = 1; i <= 5; i++) {
      db.run(
        "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created, seq, visibility) VALUES (?, 't1', 'alice', 'lead', ?, 0, ?, ?, 'public')",
        [`m${i}`, `msg ${i}`, 1000 + i, i],
      )
    }
    const recent = getRecentBoardMessages(db, "t1", 3)
    expect(recent.map((r) => r.seq)).toEqual([3, 4, 5])
  })

  test("formatBoardDelta renders compact digest and empty string when empty", () => {
    expect(formatBoardDelta([])).toBe("")
    const formatted = formatBoardDelta([
      {
        id: "m3",
        seq: 3,
        from: "qa",
        to: "api-dev",
        content: "Line 1\nLine 2",
        visibility: "public",
        mentions: [],
        timeCreated: 1000,
      },
    ])
    expect(formatted).toContain("[Swarm Board updates]:")
    expect(formatted).toContain("#3 qa -> api-dev: Line 1 Line 2")

    const longFormatted = formatBoardDelta([
      {
        id: "m4",
        seq: 4,
        from: "qa",
        to: "lead",
        content: "x".repeat(300),
        visibility: "public",
        mentions: [],
        timeCreated: 1001,
      },
    ], 50)
    expect(longFormatted).toContain("[full: team_results({ seq: 4 })]")
  })

  test("checkPeerExchangeBudget enforces rolling window limit", () => {
    const now = Date.now()
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created) VALUES ('m1', 't1', 'qa', 'api-dev', 'q1', 1, ?)",
      [now - 1000],
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created) VALUES ('m2', 't1', 'qa', 'api-dev', 'q2', 1, ?)",
      [now - 500],
    )
    expect(checkPeerExchangeBudget(db, "t1", "qa", "api-dev", 3, 60_000)).toEqual({ allowed: true, count: 2 })
    expect(checkPeerExchangeBudget(db, "t1", "qa", "api-dev", 2, 60_000)).toEqual({ allowed: false, count: 2 })
    expect(checkPeerExchangeBudget(db, "t1", "qa", "api-dev", 0, 60_000)).toEqual({ allowed: true, count: 0 })
  })

  test("makeBoardPreview collapses whitespace and truncates with ellipsis", () => {
    expect(makeBoardPreview("  hello\n\tworld  ", 20)).toBe("hello world")
    expect(makeBoardPreview("abcdefghij", 6)).toBe("abcde…")
  })
})
