import type { Database } from "./db"
import { parseTaskResult, type TaskResult } from "./result-parser"
import { parseTaskDependencies } from "./task-graph"

/** Exported Markdown audit report payload. */
export interface TeamMarkdownExport {
  teamName: string
  markdown: string
}

/** Exported JSONL trace payload. */
export interface TeamJsonlExport {
  teamName: string
  jsonl: string
}

interface ExportTeamRow {
  id: string
  name: string
  project_id: string
  lead_session_id: string
  status: string
  time_created: number
  time_updated: number
}

interface ExportMemberRow {
  name: string
  session_id: string
  agent: string
  model: string | null
  status: string
  execution_status: string
  parent_member: string | null
  plan_approval: string
  worktree_branch: string | null
  time_created: number
  time_updated: number
}

interface ExportTaskRow {
  id: string
  content: string
  status: string
  priority: string
  assignee: string | null
  depends_on: string | null
  time_created: number
  time_updated: number
}

interface ExportMessageRow {
  id: string
  seq: number | null
  from_name: string
  to_name: string | null
  content: string
  visibility: string
  delivered: number
  time_created: number
}

/** Resolve a team row by ID first, or most recently updated team matching `idOrName`. */
export function resolveTeamForExport(db: Database, idOrName: string): ExportTeamRow | null {
  const byId = db.query(
    "SELECT id, name, project_id, lead_session_id, status, time_created, time_updated FROM team WHERE id = ?",
  ).get(idOrName) as ExportTeamRow | null
  if (byId) return byId
  return db.query(
    "SELECT id, name, project_id, lead_session_id, status, time_created, time_updated FROM team WHERE name = ? ORDER BY (status = 'active') DESC, time_updated DESC LIMIT 1",
  ).get(idOrName) as ExportTeamRow | null
}

function loadTeamData(db: Database, teamId: string): {
  members: ExportMemberRow[]
  tasks: ExportTaskRow[]
  messages: ExportMessageRow[]
} {
  const members = db.query(
    `SELECT name, session_id, agent, model, status, execution_status, parent_member, plan_approval, worktree_branch, time_created, time_updated
     FROM team_member WHERE team_id = ? ORDER BY time_created ASC`,
  ).all(teamId) as ExportMemberRow[]

  const tasks = db.query(
    "SELECT id, content, status, priority, assignee, depends_on, time_created, time_updated FROM team_task WHERE team_id = ? ORDER BY time_created ASC",
  ).all(teamId) as ExportTaskRow[]

  const messages = db.query(
    "SELECT id, seq, from_name, to_name, content, visibility, delivered, time_created FROM team_message WHERE team_id = ? ORDER BY time_created ASC, rowid ASC",
  ).all(teamId) as ExportMessageRow[]

  return { members, tasks, messages }
}

function formatIso(ms: number): string {
  return new Date(ms).toISOString()
}

/** Export a team's full audit report (members, tasks, structured findings, and Swarm Board log) as Markdown. */
export function exportTeamMarkdown(db: Database, idOrName: string): TeamMarkdownExport | null {
  const team = resolveTeamForExport(db, idOrName)
  if (!team) return null
  const { members, tasks, messages } = loadTeamData(db, team.id)

  const lines: string[] = [
    `# Ensemble Audit Report: ${team.name}`,
    "",
    `- **Team ID**: \`${team.id}\``,
    `- **Project**: \`${team.project_id}\``,
    `- **Status**: ${team.status}`,
    `- **Created**: ${formatIso(team.time_created)}`,
    `- **Updated**: ${formatIso(team.time_updated)}`,
    "",
    "## Members",
    "",
  ]

  if (members.length === 0) {
    lines.push("_No members recorded._")
  } else {
    lines.push("| Name | Agent | Model | Status | Parent | Branch |")
    lines.push("| --- | --- | --- | --- | --- | --- |")
    for (const m of members) {
      lines.push(
        `| ${m.name} | ${m.agent} | ${m.model ?? "default"} | ${m.status} (${m.execution_status}) | ${m.parent_member ?? "-"} | ${m.worktree_branch ?? "-"} |`,
      )
    }
  }

  lines.push("", "## Tasks", "")
  if (tasks.length === 0) {
    lines.push("_No tasks recorded._")
  } else {
    lines.push("| ID | Priority | Status | Assignee | Dependencies | Description |")
    lines.push("| --- | --- | --- | --- | --- | --- |")
    for (const t of tasks) {
      const deps = parseTaskDependencies(t.depends_on).join(", ") || "-"
      const cleanContent = t.content.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim()
      lines.push(`| \`${t.id}\` | ${t.priority} | ${t.status} | ${t.assignee ?? "-"} | ${deps} | ${cleanContent} |`)
    }
  }

  const findings: Array<{ from: string; time: number; seq: number | null; result: TaskResult }> = []
  for (const msg of messages) {
    const parsed = parseTaskResult(msg.content)
    if (parsed) findings.push({ from: msg.from_name, time: msg.time_created, seq: msg.seq, result: parsed })
  }

  lines.push("", "## Structured Findings & Results", "")
  if (findings.length === 0) {
    lines.push("_No structured `<task-result>` reports recorded._")
  } else {
    for (const f of findings) {
      const tag = f.result.verdict ? `[${f.result.verdict.toUpperCase()}]` : `[${f.result.status.toUpperCase()}]`
      const seqLabel = f.seq ? ` (#${f.seq})` : ""
      lines.push(`### ${tag} ${f.result.summary}${seqLabel}`)
      lines.push(`- **Reporter**: ${f.from} at ${formatIso(f.time)}`)
      if (f.result.evidence) lines.push(`- **Evidence**: \`${f.result.evidence}\``)
      if (f.result.branch) lines.push(`- **Branch**: \`${f.result.branch}\``)
      lines.push("", f.result.details, "")
    }
  }

  lines.push("", "## Communication & Swarm Board Log", "")
  if (messages.length === 0) {
    lines.push("_No messages recorded._")
  } else {
    for (const msg of messages) {
      const target = msg.to_name ?? "all"
      const seqPrefix = msg.seq ? `#${msg.seq} ` : ""
      lines.push(`- **${seqPrefix}${msg.from_name} → ${target}** (${msg.visibility}, ${formatIso(msg.time_created)}):`)
      lines.push(`  ${msg.content.replace(/\n/g, "\n  ")}`)
    }
  }

  return { teamName: team.name, markdown: `${lines.join("\n")}\n` }
}

/** Export a team's full trajectory (team, members, tasks, and parsed messages) as NDJSON lines. */
export function exportTeamJsonl(db: Database, idOrName: string): TeamJsonlExport | null {
  const team = resolveTeamForExport(db, idOrName)
  if (!team) return null
  const { members, tasks, messages } = loadTeamData(db, team.id)

  const records: unknown[] = [
    {
      type: "team",
      id: team.id,
      name: team.name,
      projectId: team.project_id,
      leadSessionId: team.lead_session_id,
      status: team.status,
      timeCreated: team.time_created,
      timeUpdated: team.time_updated,
    },
    ...members.map((m) => ({
      type: "member",
      teamId: team.id,
      name: m.name,
      sessionId: m.session_id,
      agent: m.agent,
      model: m.model,
      status: m.status,
      executionStatus: m.execution_status,
      parentMember: m.parent_member,
      planApproval: m.plan_approval,
      worktreeBranch: m.worktree_branch,
      timeCreated: m.time_created,
      timeUpdated: m.time_updated,
    })),
    ...tasks.map((t) => ({
      type: "task",
      teamId: team.id,
      id: t.id,
      content: t.content,
      status: t.status,
      priority: t.priority,
      assignee: t.assignee,
      dependsOn: parseTaskDependencies(t.depends_on),
      timeCreated: t.time_created,
      timeUpdated: t.time_updated,
    })),
    ...messages.map((msg) => ({
      type: "message",
      teamId: team.id,
      id: msg.id,
      seq: msg.seq,
      from: msg.from_name,
      to: msg.to_name,
      visibility: msg.visibility,
      delivered: msg.delivered === 1,
      content: msg.content,
      taskResult: parseTaskResult(msg.content),
      timeCreated: msg.time_created,
    })),
  ]

  return {
    teamName: team.name,
    jsonl: `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
  }
}
