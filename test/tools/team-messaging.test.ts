import { describe, test, expect, beforeEach } from "bun:test"
import { setupDeps, insertTeam, insertMember, flushWakes } from "../helpers"
import { executeTeamMessage } from "../../src/tools/team-message"
import { executeTeamBroadcast } from "../../src/tools/team-broadcast"

describe("team_message", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    insertMember(deps.db, "t1", "bob", "sess-bob")
    deps.registry.register("t1", "alice", "sess-alice")
    deps.registry.register("t1", "bob", "sess-bob")
  })

  test("teammate sends message to lead", async () => {
    const result = await executeTeamMessage(deps, { to: "lead", text: "done with task" }, "sess-alice")
    expect(result).toContain("lead")

    // Check DB
    const rows = deps.db.query("SELECT * FROM team_message WHERE team_id = ?").all("t1") as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.from_name).toBe("alice")
    expect(rows[0]!.to_name).toBe("lead")

    // Check promptAsync WAS called — wake-up for the lead
    await flushWakes()
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
  })

  test("teammate sends message to another teammate", async () => {
    const result = await executeTeamMessage(deps, { to: "bob", text: "need help" }, "sess-alice")
    expect(result).toContain("bob")

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
  })

  test("lead sends message to teammate", async () => {
    const result = await executeTeamMessage(deps, { to: "alice", text: "check this" }, "lead-sess")
    expect(result).toContain("alice")
  })

  test("rejects if sender is not in a team", async () => {
    await expect(executeTeamMessage(deps, { to: "alice", text: "hi" }, "random-sess"))
      .rejects.toThrow("not in a team")
  })

  test("discards late team_message gracefully after member shutdown", async () => {
    deps.db.run("UPDATE team_member SET status = 'shutdown' WHERE team_id = 't1' AND name = 'alice'")
    deps.registry.unregister("sess-alice")
    deps.client.calls.length = 0

    const res = await executeTeamMessage(deps, { to: "lead", text: "late wrap-up" }, "sess-alice")
    expect(res).toContain("already shutdown")
    expect(res).toContain("discarded")
    expect(deps.client.calls.filter((c) => c.method === "session.promptAsync")).toHaveLength(0)
  })

  test("discards late team_broadcast gracefully after team archive", async () => {
    deps.db.run("UPDATE team SET status = 'archived' WHERE id = 't1'")
    deps.registry.unregisterTeam("t1")
    deps.client.calls.length = 0

    const res = await executeTeamBroadcast(deps, { text: "late broadcast" }, "sess-alice")
    expect(res).toContain("already been archived")
    expect(res).toContain("discarded")
    expect(deps.client.calls.filter((c) => c.method === "session.promptAsync")).toHaveLength(0)
  })

  test("queues message if peer recipient not yet spawned", async () => {
    const result = await executeTeamMessage(deps, { to: "unknown", text: "hi" }, "sess-alice")
    expect(result).toContain("queued")
    expect(result).toContain("unknown")
  })

  test("rejects messages over 10KB", async () => {
    await expect(executeTeamMessage(deps, { to: "lead", text: "x".repeat(10241) }, "sess-alice"))
      .rejects.toThrow("10KB")
  })

  test("message to lead over 500 chars is stored in DB (wake-up sent, content via system prompt)", async () => {
    const longText = "a".repeat(600)
    const result = await executeTeamMessage(deps, { to: "lead", text: longText }, "sess-alice")
    expect(result).toContain("Message sent to lead")

    // promptAsync called once (wake-up only, not full content)
    await flushWakes()
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)

    // Full content stored in DB
    const row = deps.db.query("SELECT content FROM team_message WHERE team_id = ?").get("t1") as { content: string }
    expect(row.content).toBe(longText)
  })

  test("message to lead under 500 chars is stored in DB (wake-up sent, content via system prompt)", async () => {
    const shortText = "b".repeat(400)
    const result = await executeTeamMessage(deps, { to: "lead", text: shortText }, "sess-alice")
    expect(result).toContain("Message sent to lead")

    await flushWakes()
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)

    const row = deps.db.query("SELECT content FROM team_message WHERE team_id = ?").get("t1") as { content: string }
    expect(row.content).toBe(shortText)
  })

  test("message to teammate is always delivered in full regardless of size", async () => {
    const longText = "c".repeat(600)
    await executeTeamMessage(deps, { to: "bob", text: longText }, "sess-alice")

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
    const delivered = (promptCalls[0]!.args[0] as { parts: Array<{ text: string }> }).parts[0]!.text
    expect(delivered).toContain(longText)
    expect(delivered).not.toContain("use team_results to read full message")
  })

  test("full content is stored in DB untruncated even when delivery is truncated", async () => {
    const longText = "d".repeat(600)
    await executeTeamMessage(deps, { to: "lead", text: longText }, "sess-alice")

    const rows = deps.db.query("SELECT content FROM team_message WHERE team_id = ?").all("t1") as Array<{ content: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.content).toBe(longText)
  })
})

describe("team_message — in-place model update (#26)", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    deps.registry.register("t1", "alice", "sess-alice")
  })

  test("lead updates a teammate's model in the DB", async () => {
    const result = await executeTeamMessage(deps, { to: "alice", model: "anthropic/claude-sonnet" }, "lead-sess")

    const row = deps.db.query("SELECT model FROM team_member WHERE team_id = 't1' AND name = 'alice'").get() as { model: string | null }
    expect(row.model).toBe("anthropic/claude-sonnet")
    expect(result).toContain("alice")
    expect(result).toContain("anthropic/claude-sonnet")
  })

  test("model without text persists but does not deliver a message", async () => {
    await executeTeamMessage(deps, { to: "alice", model: "anthropic/claude-sonnet" }, "lead-sess")

    const rows = deps.db.query("SELECT * FROM team_message WHERE team_id = 't1'").all("t1") as unknown[]
    expect(rows).toHaveLength(0)
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(0)
  })

  test("model with text updates the model AND delivers the message on the new model", async () => {
    await executeTeamMessage(deps, { to: "alice", model: "anthropic/claude-sonnet", text: "switch and continue" }, "lead-sess")

    const row = deps.db.query("SELECT model FROM team_member WHERE team_id = 't1' AND name = 'alice'").get() as { model: string | null }
    expect(row.model).toBe("anthropic/claude-sonnet")

    const promptCall = deps.client.calls.find(c => c.method === "session.promptAsync")
    expect(promptCall).toBeTruthy()
    const opts = promptCall!.args[0] as { model?: { providerID: string; modelID: string } }
    expect(opts.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet" })
  })

  test("rejects when caller is not the lead", async () => {
    insertMember(deps.db, "t1", "bob", "sess-bob")
    deps.registry.register("t1", "bob", "sess-bob")

    await expect(executeTeamMessage(deps, { to: "alice", model: "anthropic/claude-sonnet" }, "sess-bob"))
      .rejects.toThrow("lead")

    const row = deps.db.query("SELECT model FROM team_member WHERE team_id = 't1' AND name = 'alice'").get() as { model: string | null }
    expect(row.model).toBeNull()
  })

  test("rejects a malformed model string without writing to the DB", async () => {
    await expect(executeTeamMessage(deps, { to: "alice", model: "garbage" }, "lead-sess"))
      .rejects.toThrow(/provider\/model/)

    const row = deps.db.query("SELECT model FROM team_member WHERE team_id = 't1' AND name = 'alice'").get() as { model: string | null }
    expect(row.model).toBeNull()
  })

  test("rejects updating the model of an unknown member", async () => {
    await expect(executeTeamMessage(deps, { to: "ghost", model: "anthropic/claude-sonnet" }, "lead-sess"))
      .rejects.toThrow(/not found|not/)
  })

  test("rejects updating the model of a shut-down member", async () => {
    deps.db.run("UPDATE team_member SET status = 'shutdown' WHERE team_id = 't1' AND name = 'alice'")

    await expect(executeTeamMessage(deps, { to: "alice", model: "anthropic/claude-sonnet" }, "lead-sess"))
      .rejects.toThrow(/shut down|shutdown/)
  })
})

describe("team_broadcast", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    insertMember(deps.db, "t1", "bob", "sess-bob")
    deps.registry.register("t1", "alice", "sess-alice")
    deps.registry.register("t1", "bob", "sess-bob")
  })

  test("broadcasts to all members + lead (excluding sender)", async () => {
    const result = await executeTeamBroadcast(deps, { text: "status update" }, "sess-alice")
    expect(result).toContain("Broadcast")

    // Should call promptAsync for bob + lead (not alice)
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(2)

    // Check DB has one broadcast row
    const rows = deps.db.query("SELECT * FROM team_message WHERE team_id = ?").all("t1") as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.to_name).toBeNull()
  })

  test("lead broadcasts to all members", async () => {
    const result = await executeTeamBroadcast(deps, { text: "new plan" }, "lead-sess")
    expect(result).toContain("Broadcast")

    // Should call promptAsync for alice + bob (not lead)
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(2)
  })

  test("rejects if sender is not in a team", async () => {
    await expect(executeTeamBroadcast(deps, { text: "hi" }, "random-sess"))
      .rejects.toThrow("not in a team")
  })

  test("does not mark message delivered when all deliveries fail", async () => {
    deps.client.session.promptAsync = async () => { throw new Error("delivery failed") }

    await executeTeamBroadcast(deps, { text: "status update" }, "sess-alice")

    // Message should remain undelivered in DB
    const rows = deps.db.query("SELECT delivered FROM team_message WHERE team_id = ?").all("t1") as Array<{ delivered: number }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.delivered).toBe(0)
  })

  test("marks message delivered when at least one delivery succeeds", async () => {
    let callCount = 0
    deps.client.session.promptAsync = async (opts: unknown) => {
      callCount++
      deps.client.calls.push({ method: "session.promptAsync", args: [opts] })
      // First call succeeds, second fails
      if (callCount === 2) throw new Error("delivery failed")
      return {}
    }

    await executeTeamBroadcast(deps, { text: "status update" }, "sess-alice")

    const rows = deps.db.query("SELECT delivered FROM team_message WHERE team_id = ?").all("t1") as Array<{ delivered: number }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.delivered).toBe(1)
  })
})

describe("team_broadcast — fire-and-forget promptAsync", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    insertMember(deps.db, "t1", "bob", "sess-bob")
    deps.registry.register("t1", "alice", "sess-alice")
    deps.registry.register("t1", "bob", "sess-bob")
  })

  test("returns immediately even if promptAsync never resolves", async () => {
    deps.client.session.promptAsync = () => new Promise(() => { /* never resolves */ })

    const result = await executeTeamBroadcast(deps, { text: "update" }, "sess-alice")
    expect(result).toContain("Broadcast")
  })
})

describe("team_message — fire-and-forget promptAsync", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    deps.registry.register("t1", "alice", "sess-alice")
  })

  test("returns immediately even if promptAsync never resolves", async () => {
    deps.client.session.promptAsync = () => new Promise(() => { /* never resolves */ })

    const result = await executeTeamMessage(deps, { to: "lead", text: "done" }, "sess-alice")
    expect(result).toContain("lead")

    // Message should be in DB
    const rows = deps.db.query("SELECT * FROM team_message WHERE team_id = ?").all("t1") as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
  })
})

describe("team_message — lead-bound messages wake the lead", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    deps.registry.register("t1", "alice", "sess-alice")
  })

  test("fires promptAsync wake-up on lead session for lead-bound messages", async () => {
    const result = await executeTeamMessage(deps, { to: "lead", text: "done" }, "sess-alice")
    expect(result).toContain("Message sent to lead")

    // promptAsync should be called once (wake-up)
    await flushWakes()
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)

    // Wake-up should target the lead session
    const call = promptCalls[0]!.args[0] as { sessionID: string; parts: Array<{ text: string }> }
    expect(call.sessionID).toBe("lead-sess")
    expect(call.parts[0]!.text).toContain("System")
    expect(call.parts[0]!.text).toContain("alice")
  })

  test("does not wake the lead for a message from a shutting-down teammate", async () => {
    deps.db.run("UPDATE team_member SET status = 'shutdown_requested' WHERE team_id = 't1' AND name = 'alice'")

    const result = await executeTeamMessage(deps, { to: "lead", text: "shutting down" }, "sess-alice")
    expect(result).toContain("Message sent to lead")
    await flushWakes()

    // Persisted for the normal system-prompt path, but no wake that could land
    // after cleanup (#48).
    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(0)
    const row = deps.db.query("SELECT content, wake_suppressed FROM team_message WHERE team_id = 't1'").get() as { content: string; wake_suppressed: number }
    expect(row.content).toBe("shutting down")
    expect(row.wake_suppressed).toBe(1)
  })

  test("does not wake the lead for follow-up messages after the teammate reported", async () => {
    deps.db.run("UPDATE team_member SET reported_to_lead = 1 WHERE team_id = 't1' AND name = 'alice'")

    const result = await executeTeamMessage(deps, { to: "lead", text: "ack" }, "sess-alice")
    expect(result).toContain("Message sent to lead")
    await flushWakes()

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(0)
    const row = deps.db.query("SELECT content, wake_suppressed FROM team_message WHERE team_id = 't1'").get() as { content: string; wake_suppressed: number }
    expect(row.content).toBe("ack")
    expect(row.wake_suppressed).toBe(1)
  })

  test("stores message in DB with delivered=0 (system prompt transform delivers content)", async () => {
    await executeTeamMessage(deps, { to: "lead", text: "done" }, "sess-alice")

    const rows = deps.db.query("SELECT delivered FROM team_message WHERE team_id = ?").all("t1") as Array<{ delivered: number }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.delivered).toBe(0)
  })

  test("returns immediately even if promptAsync never resolves (fire-and-forget)", async () => {
    deps.client.session.promptAsync = () => new Promise(() => { /* never resolves */ })

    const result = await executeTeamMessage(deps, { to: "lead", text: "done" }, "sess-alice")
    expect(result).toContain("Message sent to lead")
  })

  test("uses persisted lead_status so a busy lead is not woken", async () => {
    deps.db.run("UPDATE team SET lead_status = 'busy' WHERE id = 't1'")

    await executeTeamMessage(deps, { to: "lead", text: "done" }, "sess-alice")
    await flushWakes()

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(0)
  })

  test("still calls promptAsync for member-to-member messages", async () => {
    insertMember(deps.db, "t1", "bob", "sess-bob")
    deps.registry.register("t1", "bob", "sess-bob")

    await executeTeamMessage(deps, { to: "bob", text: "hey" }, "sess-alice")

    const promptCalls = deps.client.calls.filter(c => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
  })
})

describe("team_message — plan approval", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "my-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice")
    insertMember(deps.db, "t1", "bob", "sess-bob")
    deps.registry.register("t1", "alice", "sess-alice")
    deps.registry.register("t1", "bob", "sess-bob")
  })

  test("approve=true flips plan_approval from pending to approved and prepends tag", async () => {
    deps.db.run("UPDATE team_member SET plan_approval = 'pending' WHERE team_id = ? AND name = ?", ["t1", "alice"])

    const result = await executeTeamMessage(deps, { to: "alice", text: "looks good", approve: true }, "lead-sess")
    expect(result).toContain("alice")

    // Check DB was updated
    const row = deps.db.query("SELECT plan_approval FROM team_member WHERE team_id = ? AND name = ?").get("t1", "alice") as { plan_approval: string }
    expect(row.plan_approval).toBe("approved")

    // Check message content was prepended
    const msgs = deps.db.query("SELECT content FROM team_message WHERE team_id = ?").all("t1") as Array<{ content: string }>
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.content).toContain("[Plan Approved]")
    expect(msgs[0]!.content).toContain("looks good")
  })

  test("reject flips plan_approval from pending to rejected and prepends reason", async () => {
    deps.db.run("UPDATE team_member SET plan_approval = 'pending' WHERE team_id = ? AND name = ?", ["t1", "bob"])

    const result = await executeTeamMessage(deps, { to: "bob", text: "try again", reject: "needs more detail" }, "lead-sess")
    expect(result).toContain("bob")

    const row = deps.db.query("SELECT plan_approval FROM team_member WHERE team_id = ? AND name = ?").get("t1", "bob") as { plan_approval: string }
    expect(row.plan_approval).toBe("rejected")

    const msgs = deps.db.query("SELECT content FROM team_message WHERE team_id = ?").all("t1") as Array<{ content: string }>
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.content).toContain("[Plan Rejected: needs more detail]")
    expect(msgs[0]!.content).toContain("try again")
  })

  test("approve errors if recipient has plan_approval=none", async () => {
    // plan_approval defaults to 'none' from insertMember
    await expect(executeTeamMessage(deps, { to: "alice", text: "ok", approve: true }, "lead-sess"))
      .rejects.toThrow("not in plan approval mode")
  })

  test("approve errors if recipient has plan_approval=approved (already approved)", async () => {
    deps.db.run("UPDATE team_member SET plan_approval = 'approved' WHERE team_id = ? AND name = ?", ["t1", "alice"])

    await expect(executeTeamMessage(deps, { to: "alice", text: "ok", approve: true }, "lead-sess"))
      .rejects.toThrow("not in plan approval mode")
  })

  test("both approve and reject set returns error", async () => {
    deps.db.run("UPDATE team_member SET plan_approval = 'pending' WHERE team_id = ? AND name = ?", ["t1", "alice"])

    await expect(executeTeamMessage(deps, { to: "alice", text: "ok", approve: true, reject: "no" }, "lead-sess"))
      .rejects.toThrow("Cannot both approve and reject")
  })

  test("only lead can approve — member trying to approve errors", async () => {
    deps.db.run("UPDATE team_member SET plan_approval = 'pending' WHERE team_id = ? AND name = ?", ["t1", "alice"])

    await expect(executeTeamMessage(deps, { to: "alice", text: "ok", approve: true }, "sess-bob"))
      .rejects.toThrow("Only the lead can approve or reject")
  })
})

describe("team_message & team_broadcast — Swarm Board & immediate steer", () => {
  let deps: ReturnType<typeof setupDeps>

  beforeEach(() => {
    deps = setupDeps()
    insertTeam(deps.db, "t1", "swarm-team", "lead-sess")
    insertMember(deps.db, "t1", "alice", "sess-alice", "busy", "running")
    insertMember(deps.db, "t1", "bob", "sess-bob", "ready", "idle")
    insertMember(deps.db, "t1", "carol", "sess-carol", "busy", "running")
    deps.registry.register("t1", "alice", "sess-alice")
    deps.registry.register("t1", "bob", "sess-bob")
    deps.registry.register("t1", "carol", "sess-carol")
  })

  test("immediate=true steers a busy lead with delivery='steer' and inline preview", async () => {
    deps.db.run("UPDATE team SET lead_status = 'busy' WHERE id = 't1'")
    await executeTeamMessage(deps, { to: "lead", text: "Need schema decision now", immediate: true }, "sess-alice")
    await flushWakes()

    const promptCalls = deps.client.calls.filter((c) => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
    const call = promptCalls[0]!.args[0] as { sessionID: string; delivery?: string; parts: Array<{ text: string }> }
    expect(call.sessionID).toBe("lead-sess")
    expect(call.delivery).toBe("steer")
    expect(call.parts[0]!.text).toContain("Need schema decision now")
  })

  test("busy teammate receives delivery='steer' and unread Swarm Board delta", async () => {
    await executeTeamMessage(deps, { to: "bob", text: "Schema uses uuid v7" }, "sess-carol")
    deps.client.calls.length = 0

    await executeTeamMessage(deps, { to: "alice", text: "Check uuid change" }, "sess-bob")
    const promptCalls = deps.client.calls.filter((c) => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
    const call = promptCalls[0]!.args[0] as { sessionID: string; delivery?: string; parts: Array<{ text: string }> }
    expect(call.sessionID).toBe("sess-alice")
    expect(call.delivery).toBe("steer")
    expect(call.parts[0]!.text).toContain("[Swarm Board updates]:")
    expect(call.parts[0]!.text).toContain("Schema uses uuid v7")
  })

  test("immediate=true re-engages a completed teammate within peer budget, and blocks when budget exceeded", async () => {
    deps.db.run("UPDATE team_member SET reported_to_lead = 1 WHERE team_id = 't1' AND name = 'bob'")

    const first = await executeTeamMessage(deps, { to: "bob", text: "Quick question on API", immediate: true }, "sess-alice")
    expect(first).toContain("Message sent to bob")
    expect(deps.client.calls.filter((c) => c.method === "session.promptAsync")).toHaveLength(1)

    // Exhaust peer budget (default 5)
    deps.config.peerMessageLimit = 1
    const second = await executeTeamMessage(deps, { to: "bob", text: "Another ping", immediate: true }, "sess-alice")
    expect(second).toContain("peer exchange limit reached")
    expect(deps.client.calls.filter((c) => c.method === "session.promptAsync")).toHaveLength(1)
  })

  test("@mention in public team_message notifies mentioned peer and emits onBoardEvent", async () => {
    const events: Array<{ seq: number; from: string; to: string | null }> = []
    deps.onBoardEvent = (ev) => events.push(ev)

    await executeTeamMessage(deps, { to: "bob", text: "API ready, @carol please verify tests" }, "sess-alice")
    const promptCalls = deps.client.calls.filter((c) => c.method === "session.promptAsync")
    const sessions = promptCalls.map((c) => (c.args[0] as { sessionID: string }).sessionID)
    expect(sessions).toContain("sess-bob")
    expect(sessions).toContain("sess-carol")
    expect(events).toHaveLength(1)
    expect(events[0]!.from).toBe("alice")
  })

  test("visibility='direct' stays off public Swarm Board and does not trigger @mention fan-out", async () => {
    const events: unknown[] = []
    deps.onBoardEvent = (ev) => events.push(ev)

    await executeTeamMessage(deps, { to: "bob", text: "Private note @carol", visibility: "direct" }, "sess-alice")
    const promptCalls = deps.client.calls.filter((c) => c.method === "session.promptAsync")
    expect(promptCalls).toHaveLength(1)
    expect((promptCalls[0]!.args[0] as { sessionID: string }).sessionID).toBe("sess-bob")
    expect(events).toHaveLength(0)
  })

  test("team_broadcast with immediate=true steers busy teammates and lead", async () => {
    await executeTeamBroadcast(deps, { text: "Stop and rebase", immediate: true }, "sess-bob")
    const promptCalls = deps.client.calls.filter((c) => c.method === "session.promptAsync")
    expect(promptCalls.length).toBe(3) // lead, alice, carol
    for (const c of promptCalls) {
      expect((c.args[0] as { delivery?: string }).delivery).toBe("steer")
    }
  })
})


