import { describe, test, expect, beforeEach } from "bun:test"
import { setupDb, setupDeps, insertTeam, insertMember } from "./helpers"
import type { Database } from "../src/db"
import {
  getMemberParent,
  listHelpersOf,
  canCommunicate,
  filterBroadcastTargets,
} from "../src/family"
import { executeTeamSpawn } from "../src/tools/team-spawn"
import { executeTeamMessage } from "../src/tools/team-message"
import { executeTeamBroadcast } from "../src/tools/team-broadcast"
import { executeTeamShutdown } from "../src/tools/team-shutdown"

describe("Nuclear-family scoping (src/family.ts)", () => {
  let db: Database

  beforeEach(() => {
    db = setupDb()
    insertTeam(db, "t1", "swarm", "lead-sess")
    insertMember(db, "t1", "api", "sess-api")
    insertMember(db, "t1", "qa", "sess-qa")
    db.run(
      "INSERT INTO team_member (team_id, name, session_id, agent, status, execution_status, parent_member, time_created, time_updated) VALUES ('t1', 'api-scout-1', 'sess-h1', 'explore', 'busy', 'running', 'api', 1, 1)",
    )
    db.run(
      "INSERT INTO team_member (team_id, name, session_id, agent, status, execution_status, parent_member, time_created, time_updated) VALUES ('t1', 'api-scout-2', 'sess-h2', 'explore', 'ready', 'idle', 'api', 2, 2)",
    )
    db.run(
      "INSERT INTO team_member (team_id, name, session_id, agent, status, execution_status, parent_member, time_created, time_updated) VALUES ('t1', 'qa-helper', 'sess-h3', 'explore', 'ready', 'idle', 'qa', 3, 3)",
    )
  })

  test("getMemberParent and listHelpersOf resolve family hierarchy", () => {
    expect(getMemberParent(db, "t1", "lead")).toBeNull()
    expect(getMemberParent(db, "t1", "api")).toBeNull()
    expect(getMemberParent(db, "t1", "api-scout-1")).toBe("api")
    expect(listHelpersOf(db, "t1", "api")).toEqual(["api-scout-1", "api-scout-2"])
  })

  test("canCommunicate enforces nuclear family boundaries", () => {
    expect(canCommunicate(db, "t1", "lead", "api-scout-1").allowed).toBe(true)
    expect(canCommunicate(db, "t1", "api-scout-1", "api").allowed).toBe(true)
    expect(canCommunicate(db, "t1", "api-scout-1", "api-scout-2").allowed).toBe(true)
    expect(canCommunicate(db, "t1", "api", "api-scout-1").allowed).toBe(true)

    // Cross-family blocked
    expect(canCommunicate(db, "t1", "api-scout-1", "lead").allowed).toBe(false)
    expect(canCommunicate(db, "t1", "api-scout-1", "qa").allowed).toBe(false)
    expect(canCommunicate(db, "t1", "api-scout-1", "qa-helper").allowed).toBe(false)
    expect(canCommunicate(db, "t1", "qa", "api-scout-1").allowed).toBe(false)
  })

  test("filterBroadcastTargets keeps helper broadcasts inside nuclear family and excludes other workers' helpers", () => {
    const candidates = [
      { name: "lead", sessionId: "lead-sess" },
      { name: "api", sessionId: "sess-api" },
      { name: "qa", sessionId: "sess-qa" },
      { name: "api-scout-2", sessionId: "sess-h2" },
      { name: "qa-helper", sessionId: "sess-h3" },
    ]
    expect(filterBroadcastTargets(db, "t1", "api-scout-1", candidates).map((c) => c.name)).toEqual([
      "api",
      "api-scout-2",
    ])
    expect(filterBroadcastTargets(db, "t1", "qa", candidates).map((c) => c.name)).toEqual([
      "lead",
      "api",
      "qa",
      "qa-helper",
    ])
  })

  test("setupDeps smoke check", () => {
    const deps = setupDeps()
    expect(deps.config.allowWorkerHelpers).toBe(true)
  })

  test("worker spawns helper, keeps helper traffic off global board, and can shut down own helper", async () => {
    const deps = setupDeps()
    const boardEvents: unknown[] = []
    deps.onBoardEvent = (ev) => boardEvents.push(ev)
    insertTeam(deps.db, "t1", "swarm", "lead-sess")
    insertMember(deps.db, "t1", "api", "sess-api")
    insertMember(deps.db, "t1", "qa", "sess-qa")
    deps.registry.register("t1", "api", "sess-api")
    deps.registry.register("t1", "qa", "sess-qa")

    const spawnRes = await executeTeamSpawn(
      deps,
      { name: "api-helper", agent: "explore", prompt: "Inspect auth.ts", helper: true },
      "sess-api",
    )
    expect(spawnRes).toContain("api-helper")
    expect(getMemberParent(deps.db, "t1", "api-helper")).toBe("api")
    expect(boardEvents).toHaveLength(0)

    const helperRow = deps.db.query("SELECT session_id FROM team_member WHERE team_id = 't1' AND name = 'api-helper'").get() as { session_id: string }

    // Helper cannot message lead or qa
    await expect(
      executeTeamMessage(deps, { to: "lead", text: "hi lead" }, helperRow.session_id),
    ).rejects.toThrow("can only message its parent")
    await expect(
      executeTeamMessage(deps, { to: "qa", text: "hi qa" }, helperRow.session_id),
    ).rejects.toThrow("can only message its parent")

    // Helper can message parent api, and visibility stays direct
    await executeTeamMessage(deps, { to: "api", text: "Found token check" }, helperRow.session_id)
    expect(boardEvents).toHaveLength(0)

    // Helper broadcast only reaches parent api (not lead or qa)
    deps.client.calls.length = 0
    await executeTeamBroadcast(deps, { text: "Family update" }, helperRow.session_id)
    const broadcastSessions = deps.client.calls
      .filter((c) => c.method === "session.promptAsync")
      .map((c) => (c.args[0] as { sessionID: string }).sessionID)
    expect(broadcastSessions).toEqual(["sess-api"])

    // qa cannot shut down api-helper; api can
    await expect(
      executeTeamShutdown(deps, { member: "api-helper", force: true }, "sess-qa"),
    ).rejects.toThrow("Only the team lead")
    const shutRes = await executeTeamShutdown(deps, { member: "api-helper", force: true }, "sess-api")
    expect(shutRes).toContain("api-helper")
  })
})
