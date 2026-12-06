import { describe, test, expect, beforeEach } from "bun:test"
import type { Database } from "../src/db"
import { setupDb, insertTeam, insertMember } from "./helpers"
import { exportTeamMarkdown, exportTeamJsonl } from "../src/export"

describe("team audit & trajectory export (src/export.ts)", () => {
  let db: Database

  beforeEach(() => {
    db = setupDb()
    insertTeam(db, "t-audit", "audit-alpha", "lead-sess")
    insertMember(db, "t-audit", "hunter", "sess-h", "ready", "idle")
    insertMember(db, "t-audit", "refuter", "sess-r", "shutdown", "completed")
    db.run("UPDATE team_member SET model = 'openai/gpt-5' WHERE team_id = 't-audit' AND name = 'refuter'")
    db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, assignee, time_created, time_updated) VALUES ('tk1', 't-audit', 'Audit auth middleware', 'completed', 'high', 'hunter', 1000, 1500)",
    )
    db.run(
      `INSERT INTO team_message (id, team_id, seq, from_name, to_name, content, visibility, delivered, time_created)
       VALUES ('m1', 't-audit', 1, 'hunter', 'lead', '<task-result><status>completed</status><verdict>confirmed</verdict><summary>JWT alg=none bypass</summary><details>verifyToken accepts none</details><evidence>src/auth.ts:42</evidence></task-result>', 'public', 1, 1000)`,
    )
    db.run(
      `INSERT INTO team_message (id, team_id, seq, from_name, to_name, content, visibility, delivered, time_created)
       VALUES ('m2', 't-audit', 2, 'refuter', 'lead', '<task-result><status>completed</status><verdict>refuted</verdict><summary>SQLi in /api/users</summary><details>Uses bound params</details></task-result>', 'public', 1, 2000)`,
    )
  })

  test("returns null for unknown team", () => {
    expect(exportTeamMarkdown(db, "missing")).toBeNull()
    expect(exportTeamJsonl(db, "missing")).toBeNull()
  })

  test("exportTeamMarkdown renders members, tasks, structured findings, and works for archived teams", () => {
    db.run("UPDATE team SET status = 'archived' WHERE id = 't-audit'")
    const res = exportTeamMarkdown(db, "audit-alpha")
    expect(res).not.toBeNull()
    expect(res!.teamName).toBe("audit-alpha")
    expect(res!.markdown).toContain("# Ensemble Audit Report: audit-alpha")
    expect(res!.markdown).toContain("archived")
    expect(res!.markdown).toContain("hunter")
    expect(res!.markdown).toContain("refuter")
    expect(res!.markdown).toContain("[CONFIRMED] JWT alg=none bypass")
    expect(res!.markdown).toContain("src/auth.ts:42")
    expect(res!.markdown).toContain("[REFUTED] SQLi in /api/users")
    expect(res!.markdown).toContain("Audit auth middleware")
  })

  test("exportTeamJsonl emits valid NDJSON lines with parsed taskResult payloads", () => {
    const res = exportTeamJsonl(db, "t-audit")
    expect(res).not.toBeNull()
    const lines = res!.jsonl.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines.some((l) => l.type === "team" && l.name === "audit-alpha")).toBe(true)
    expect(lines.filter((l) => l.type === "member")).toHaveLength(2)
    expect(lines.filter((l) => l.type === "task")).toHaveLength(1)
    const msgLines = lines.filter((l) => l.type === "message")
    expect(msgLines).toHaveLength(2)
    const firstMsg = msgLines[0] as { taskResult?: { verdict?: string; evidence?: string } }
    expect(firstMsg.taskResult?.verdict).toBe("confirmed")
    expect(firstMsg.taskResult?.evidence).toBe("src/auth.ts:42")
  })
})
