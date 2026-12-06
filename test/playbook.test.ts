import { describe, test, expect, beforeEach } from "bun:test"
import { setupDb, setupDeps, insertTeam, insertMember } from "./helpers"
import type { Database } from "../src/db"
import {
  extractTrajectoryLessons,
  savePlaybookSnapshot,
  getActivePlaybook,
  listPlaybookVersions,
  rollbackPlaybook,
  formatPlaybookPrompt,
} from "../src/playbook"
import { executeTeamCleanup } from "../src/tools/team-cleanup"
import { buildLeadSystemPrompt } from "../src/system-prompt"

describe("Continual Swarm Playbook (src/playbook.ts)", () => {
  let db: Database

  beforeEach(() => {
    db = setupDb()
    insertTeam(db, "t1", "alpha", "lead-sess")
  })

  test("extractTrajectoryLessons summarizes member outcomes, retries, and task results", () => {
    insertMember(db, "t1", "api", "sess-api", "ready", "idle")
    db.run("UPDATE team_member SET model = 'anthropic/claude-sonnet' WHERE team_id = 't1' AND name = 'api'")
    insertMember(db, "t1", "scout", "sess-scout", "error", "failed")
    db.run(
      "UPDATE team_member SET retry_provider = 'openai', retry_attempt = 2, last_nudged_at = 1000 WHERE team_id = 't1' AND name = 'scout'",
    )
    db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, assignee, time_created, time_updated) VALUES ('tk1', 't1', 'Fix webhook', 'completed', 'high', 'api', 1, 2)",
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created) VALUES ('m1', 't1', 'api', 'lead', '<task-result><status>completed</status><summary>Added idempotency key</summary><details>ok</details></task-result>', 1, 3)",
    )

    const result = extractTrajectoryLessons(db, "t1")
    expect(result.summary).toContain("1/1")
    expect(result.lessons.length).toBeGreaterThanOrEqual(2)
    expect(result.lessons.some((l) => l.includes("anthropic/claude-sonnet"))).toBe(true)
    expect(result.lessons.some((l) => l.includes("scout"))).toBe(true)
  })

  test("savePlaybookSnapshot versions, deduplicates, and rollbackPlaybook restores prior version", () => {
    const v1 = savePlaybookSnapshot(db, "default", {
      summary: "Run 1",
      lessons: ["Lesson A", "Lesson B"],
      sourceTeam: "alpha",
    })
    expect(v1.version).toBe(1)
    expect(v1.active).toBe(true)

    const v2 = savePlaybookSnapshot(db, "default", {
      summary: "Run 2",
      lessons: ["lesson a", "Lesson C"],
      sourceTeam: "beta",
    })
    expect(v2.version).toBe(2)
    expect(v2.lessons).toEqual(["Lesson A", "Lesson B", "Lesson C"])
    expect(getActivePlaybook(db, "default")?.version).toBe(2)
    expect(listPlaybookVersions(db, "default").map((v) => v.version)).toEqual([2, 1])

    const rolled = rollbackPlaybook(db, "default")
    expect(rolled?.version).toBe(1)
    expect(rolled?.active).toBe(true)
    expect(getActivePlaybook(db, "default")?.version).toBe(1)
    expect(rollbackPlaybook(db, "default")).toBeNull()
  })

  test("formatPlaybookPrompt formats concise lessons under 650 chars", () => {
    const entry = savePlaybookSnapshot(db, "default", {
      summary: "Run 1",
      lessons: ["Use worktree: false for explore scouts"],
    })
    const text = formatPlaybookPrompt(entry)
    expect(text).toContain("Project Playbook (v1):")
    expect(text).toContain("Use worktree: false for explore scouts")
    expect(text.length).toBeLessThanOrEqual(650)
    expect(formatPlaybookPrompt(null)).toBe("")
  })

  test("team_cleanup refines playbook snapshot and buildLeadSystemPrompt injects it", async () => {
    const deps = setupDeps()
    insertTeam(deps.db, "t1", "alpha", "lead-sess")
    insertMember(deps.db, "t1", "api", "sess-api", "shutdown", "completed")
    deps.db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, assignee, time_created, time_updated) VALUES ('tk1', 't1', 'Ship feature', 'completed', 'high', 'api', 1, 2)",
    )

    const cleanupRes = await executeTeamCleanup(deps, { force: false }, "lead-sess")
    expect(cleanupRes).toContain("Saved project playbook snapshot v1")

    // New team in same project sees playbook in lead system prompt
    insertTeam(deps.db, "t2", "beta", "lead-sess-2")
    const prompt = buildLeadSystemPrompt(deps.db, "t2", deps.config)
    expect(prompt).toContain("Project Playbook (v1):")
  })

  test("extractTrajectoryLessons prioritizes confirmed and refuted verdicts", () => {
    insertMember(db, "t1", "hunter", "sess-h", "ready", "idle")
    insertMember(db, "t1", "refuter", "sess-r", "ready", "idle")
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created) VALUES ('m1', 't1', 'refuter', 'lead', '<task-result><status>completed</status><verdict>confirmed</verdict><summary>SSRF in /api/fetch</summary><details>ok</details><evidence>src/fetch.ts:18</evidence></task-result>', 1, 10)",
    )
    db.run(
      "INSERT INTO team_message (id, team_id, from_name, to_name, content, delivered, time_created) VALUES ('m2', 't1', 'refuter', 'lead', '<task-result><status>completed</status><verdict>refuted</verdict><summary>SQLi in /api/users</summary><details>parameterized</details></task-result>', 1, 20)",
    )

    const result = extractTrajectoryLessons(db, "t1")
    expect(result.lessons.some((l) => l.includes("Confirmed: SSRF in /api/fetch"))).toBe(true)
    expect(result.lessons.some((l) => l.includes("Refuted (false positive): SQLi in /api/users"))).toBe(true)
  })
})
