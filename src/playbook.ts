import type { Database } from "./db"
import { generateId } from "./util"
import { parseTaskResult } from "./result-parser"

/** A versioned project-level Swarm Playbook snapshot. */
export interface PlaybookEntry {
  id: string
  projectId: string
  version: number
  summary: string
  lessons: string[]
  sourceTeam: string | null
  active: boolean
  timeCreated: number
}

interface RawPlaybookRow {
  id: string
  project_id: string
  version: number
  summary: string
  lessons: string
  source_team: string | null
  active: number
  time_created: number
}

function parseLessons(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === "string")
  } catch {
    return []
  }
}

function toPlaybookEntry(row: RawPlaybookRow): PlaybookEntry {
  return {
    id: row.id,
    projectId: row.project_id,
    version: row.version,
    summary: row.summary,
    lessons: parseLessons(row.lessons),
    sourceTeam: row.source_team,
    active: row.active === 1,
    timeCreated: row.time_created,
  }
}

function clipLesson(text: string, maxLen = 120): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

/**
 * Extract evidence-backed lessons from a completed team's trajectory
 * (member outcomes, provider retries/stalls, task completion, and task-result summaries).
 */
export function extractTrajectoryLessons(
  db: Database,
  teamId: string,
): { summary: string; lessons: string[] } {
  const team = db.query("SELECT name FROM team WHERE id = ?").get(teamId) as { name: string } | null
  const members = db
    .query(
      `SELECT name, agent, model, status, execution_status, retry_provider, retry_attempt, last_nudged_at
       FROM team_member WHERE team_id = ?`,
    )
    .all(teamId) as Array<{
    name: string
    agent: string
    model: string | null
    status: string
    execution_status: string
    retry_provider: string | null
    retry_attempt: number | null
    last_nudged_at: number | null
  }>

  const tasks = db
    .query("SELECT status FROM team_task WHERE team_id = ?")
    .all(teamId) as Array<{ status: string }>

  if (members.length === 0 && tasks.length === 0) {
    return { summary: "", lessons: [] }
  }

  const completedTasks = tasks.filter((t) => t.status === "completed").length
  const summary = `Team "${team?.name ?? teamId}": ${completedTasks}/${tasks.length} tasks completed, ${members.length} members.`

  const lessons: string[] = []
  const seen = new Set<string>()
  const pushLesson = (raw: string): void => {
    const clipped = clipLesson(raw, 120)
    const key = clipped.toLowerCase()
    if (!clipped || seen.has(key) || lessons.length >= 6) return
    seen.add(key)
    lessons.push(clipped)
  }

  // 1. Effective clean setups
  for (const m of members) {
    const clean = m.status !== "error" && m.execution_status !== "failed" && m.execution_status !== "timed_out" && !m.retry_attempt && !m.last_nudged_at
    if (clean && m.model) {
      pushLesson(`Effective setup: ${m.agent} (${m.model}) completed cleanly as "${m.name}".`)
    }
  }

  // 2. Provider retries / stall warnings
  for (const m of members) {
    if (m.retry_attempt || m.last_nudged_at) {
      const providerNote = m.retry_provider ? ` (${m.retry_provider})` : ""
      pushLesson(`Watch out: member "${m.name}" hit provider retries${providerNote} or stall nudges.`)
    }
  }

  // 3. Failure patterns
  for (const m of members) {
    if (m.status === "error" || m.execution_status === "failed" || m.execution_status === "timed_out") {
      pushLesson(`Failure pattern: member "${m.name}" (${m.agent}) ended in ${m.status}/${m.execution_status}.`)
    }
  }

  // 4. Task completion ratio + up to 2 <task-result> summaries
  if (tasks.length > 0) {
    pushLesson(`Throughput: ${completedTasks}/${tasks.length} tasks completed.`)
  }

  const msgs = db
    .query("SELECT content FROM team_message WHERE team_id = ? ORDER BY time_created DESC LIMIT 20")
    .all(teamId) as Array<{ content: string }>
  let takeaways = 0
  for (const msg of msgs) {
    if (takeaways >= 3) break
    const parsed = parseTaskResult(msg.content)
    if (!parsed || !parsed.summary.trim()) continue
    if (parsed.verdict === "confirmed") {
      pushLesson(`Confirmed: ${parsed.summary}`)
      takeaways++
    } else if (parsed.verdict === "refuted") {
      pushLesson(`Refuted (false positive): ${parsed.summary}`)
      takeaways++
    } else if (parsed.verdict === "inconclusive") {
      pushLesson(`Inconclusive: ${parsed.summary}`)
      takeaways++
    } else if (parsed.status === "completed") {
      pushLesson(`Outcome: ${parsed.summary}`)
      takeaways++
    }
  }

  return { summary, lessons }
}

/**
 * Persist a new active playbook snapshot for a project, merging with active lessons
 * and archiving prior versions for rollback.
 */
export function savePlaybookSnapshot(
  db: Database,
  projectId: string,
  input: { summary: string; lessons: string[]; sourceTeam?: string },
): PlaybookEntry {
  const persist = db.transaction((): PlaybookEntry => {
    const activeRow = db
      .query("SELECT lessons FROM project_playbook WHERE project_id = ? AND active = 1 ORDER BY version DESC LIMIT 1")
      .get(projectId) as { lessons: string } | null
    const existingLessons = activeRow ? parseLessons(activeRow.lessons) : []

    const merged: string[] = []
    const seen = new Set<string>()
    for (const item of [...existingLessons, ...input.lessons]) {
      const clipped = clipLesson(item, 120)
      const key = clipped.toLowerCase()
      if (!clipped || seen.has(key)) continue
      seen.add(key)
      merged.push(clipped)
    }
    const capped = merged.slice(-10)

    const verRow = db
      .query("SELECT COALESCE(MAX(version), 0) AS max_ver FROM project_playbook WHERE project_id = ?")
      .get(projectId) as { max_ver: number } | null
    const version = (verRow?.max_ver ?? 0) + 1
    const id = generateId("pb")
    const now = Date.now()
    const sourceTeam = input.sourceTeam ?? null

    db.run("UPDATE project_playbook SET active = 0 WHERE project_id = ?", [projectId])
    db.run(
      `INSERT INTO project_playbook (id, project_id, version, summary, lessons, source_team, active, time_created)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      [id, projectId, version, input.summary, JSON.stringify(capped), sourceTeam, now],
    )

    return {
      id,
      projectId,
      version,
      summary: input.summary,
      lessons: capped,
      sourceTeam,
      active: true,
      timeCreated: now,
    }
  })

  return persist()
}

/** Return the currently active playbook snapshot for a project, or null if none exists. */
export function getActivePlaybook(db: Database, projectId: string): PlaybookEntry | null {
  const row = db
    .query("SELECT * FROM project_playbook WHERE project_id = ? AND active = 1 ORDER BY version DESC LIMIT 1")
    .get(projectId) as RawPlaybookRow | null
  return row ? toPlaybookEntry(row) : null
}

/** List playbook snapshot versions for a project, newest first. */
export function listPlaybookVersions(db: Database, projectId: string, limit = 10): PlaybookEntry[] {
  const rows = db
    .query("SELECT * FROM project_playbook WHERE project_id = ? ORDER BY version DESC LIMIT ?")
    .all(projectId, Math.max(1, limit)) as RawPlaybookRow[]
  return rows.map(toPlaybookEntry)
}

/**
 * Roll back the active playbook for a project to `targetVersion`, or to the
 * previous version if omitted. Returns null if no target version exists.
 */
export function rollbackPlaybook(
  db: Database,
  projectId: string,
  targetVersion?: number,
): PlaybookEntry | null {
  const runRollback = db.transaction((): PlaybookEntry | null => {
    let target: RawPlaybookRow | null = null
    if (targetVersion !== undefined) {
      target = db
        .query("SELECT * FROM project_playbook WHERE project_id = ? AND version = ?")
        .get(projectId, targetVersion) as RawPlaybookRow | null
    } else {
      const current = db
        .query("SELECT version FROM project_playbook WHERE project_id = ? AND active = 1 ORDER BY version DESC LIMIT 1")
        .get(projectId) as { version: number } | null
      if (!current) return null
      target = db
        .query("SELECT * FROM project_playbook WHERE project_id = ? AND version < ? ORDER BY version DESC LIMIT 1")
        .get(projectId, current.version) as RawPlaybookRow | null
    }
    if (!target) return null

    db.run("UPDATE project_playbook SET active = 0 WHERE project_id = ?", [projectId])
    db.run("UPDATE project_playbook SET active = 1 WHERE id = ?", [target.id])
    return toPlaybookEntry({ ...target, active: 1 })
  })

  return runRollback()
}

/** Format an active playbook snapshot for concise system-prompt injection. */
export function formatPlaybookPrompt(entry: PlaybookEntry | null): string {
  if (!entry || entry.lessons.length === 0) return ""
  const header = `Project Playbook (v${entry.version}):`
  const lines = [header]
  let total = header.length
  for (const lesson of entry.lessons) {
    const line = `- ${lesson}`
    if (total + 1 + line.length > 650) break
    lines.push(line)
    total += 1 + line.length
  }
  return lines.length > 1 ? lines.join("\n") : ""
}
