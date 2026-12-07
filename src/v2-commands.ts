import type { Database } from "./db"
import { vlog } from "./log"
import type { MemberRegistry } from "./state"
import { isGitRepository, type IsGitRepoFn } from "./tools/shared"
import { findTeamBySession } from "./types"

/** Prompt payload delivered to a V2 command executor. */
export interface V2CommandPrompt {
  readonly text: string
  readonly files?: ReadonlyArray<unknown>
  readonly agents?: ReadonlyArray<unknown>
  readonly skills?: ReadonlyArray<unknown>
}

/** Invocation context passed to a V2 command's `execute` callback. */
export interface V2CommandInvocation {
  readonly sessionID: string
  readonly prompt: V2CommandPrompt
  readonly delivery: "steer" | "queue"
}

/** Structural definition of a V2 slash command. */
export interface V2CommandDef {
  readonly name: string
  readonly description: string
  readonly execute: (input: V2CommandInvocation) => Promise<void>
}

/** Minimal structural subset of the V2 command domain. */
export interface V2CommandDomain {
  transform(cb: (editor: { add(def: V2CommandDef): void }) => void): Promise<{ dispose(): Promise<void> }>
}

/** Dependencies required to register and execute V2 slash commands. */
export interface V2CommandDeps {
  db: Database
  registry: MemberRegistry
  directory: string
  sessionPrompt: (input: Record<string, unknown>) => Promise<unknown>
  isGitRepo?: IsGitRepoFn
}

/** Swarm command mode. */
export type SwarmMode = "general" | "audit"

/** Snapshot of an already-active team for steering via `/swarm`. */
export interface ActiveSwarmSnapshot {
  name: string
  members: Array<{ name: string; status: string }>
  openTasks: number
}

const AUDIT_PREFIX_RE = /^audit(?:\s+([\s\S]*))?$/i

const AUDIT_GUIDANCE = [
  "Authorized security research rules (Hunt -> Refute -> Verify):",
  "- Split work into parallel hunter/verifier/refuter roles; pass worktree: false for read-only analysis.",
  "- Require teammates to report findings with <verdict>confirmed|refuted|inconclusive</verdict> and <evidence>...</evidence>.",
  "- Export the final audit trail from the Dashboard via /api/teams/:id/export?format=md|jsonl when wrapping up.",
].join("\n")

/** Parse a `/swarm` or `/swarm-audit` invocation into mode and goal. */
export function parseSwarmInvocation(
  commandName: "swarm" | "swarm-audit",
  rawText: string,
): { mode: SwarmMode; goal: string } {
  const trimmed = rawText.trim()
  if (commandName === "swarm-audit") {
    return { mode: "audit", goal: trimmed }
  }
  const match = AUDIT_PREFIX_RE.exec(trimmed)
  if (match) {
    return { mode: "audit", goal: (match[1] ?? "").trim() }
  }
  return { mode: "general", goal: trimmed }
}

/** Format an active team snapshot into a single summary line. */
function formatActiveTeamSummary(activeTeam: ActiveSwarmSnapshot): string {
  const memberList = activeTeam.members.length > 0
    ? activeTeam.members.map((m) => `${m.name} (${m.status})`).join(", ")
    : "none"
  return `Active team: "${activeTeam.name}" | Members: ${memberList} | Open tasks: ${activeTeam.openTasks}`
}

/** Build the structured English directive injected into the Lead session. */
export function buildSwarmDirective(options: {
  mode: SwarmMode
  goal: string
  isGitRepo: boolean
  activeTeam?: ActiveSwarmSnapshot
}): string {
  const { mode, goal, isGitRepo, activeTeam } = options

  if (goal.length === 0) {
    if (activeTeam) {
      return [
        `<ensemble_swarm_command mode="${mode}" state="status">`,
        formatActiveTeamSummary(activeTeam),
        "Call team_status to inspect live member progress and recent Swarm Board messages, summarize them concisely for the user, and ask for the next Swarm objective.",
        "</ensemble_swarm_command>",
      ].join("\n")
    }
    return [
      `<ensemble_swarm_command mode="${mode}" state="usage">`,
      "No goal was provided. Do NOT create a team.",
      "Briefly explain these commands and ask the user for a goal:",
      "- /swarm <goal> — launch or steer a multi-agent Ensemble swarm",
      "- /swarm audit <goal> — run an authorized security Hunt -> Refute -> Verify swarm",
      "- /swarm-audit <goal> — shortcut for security audit swarms",
      "</ensemble_swarm_command>",
    ].join("\n")
  }

  if (activeTeam) {
    const lines = [
      `<ensemble_swarm_command mode="${mode}" state="steer">`,
      formatActiveTeamSummary(activeTeam),
      "An active team already exists. Do NOT call team_create.",
      "Add or update work via team_tasks_add, reuse ready teammates via team_message (pass sync_worktree: true if you merged code they need), or spawn new specialists if needed. Coordinate through the Swarm Board.",
    ]
    if (mode === "audit") {
      lines.push(AUDIT_GUIDANCE)
    }
    lines.push("</ensemble_swarm_command>")
    return lines.join("\n")
  }

  const lines = [
    `<ensemble_swarm_command mode="${mode}" state="kickoff">`,
    "Start and coordinate an Ensemble agent swarm for the goal above:",
    "1. Call team_create with a concise lowercase-hyphen project_name derived from the goal.",
  ]
  if (!isGitRepo) {
    lines.push(
      "WARNING: The current directory is not a Git repository — every team_spawn call MUST pass worktree: false.",
    )
  }
  lines.push(
    "2. Break the goal into parallel tasks with team_tasks_add and spawn specialized persistent teammates via team_spawn (pass worktree: false for read-only explorers/reviewers/verifiers; keep default worktree isolation for code editors in git repos).",
    "3. Coordinate via team_message and the Swarm Board, reuse ready teammates across follow-up rounds, use team_merge for incremental checkpoints (with sync_worktree: true when downstream workers need lead updates), and run team_cleanup after verification.",
  )
  if (mode === "audit") {
    lines.push(AUDIT_GUIDANCE)
  }
  lines.push("</ensemble_swarm_command>")
  return lines.join("\n")
}

/** Load active team member statuses and open task count for a Lead session. */
function loadActiveTeamSnapshot(
  db: Database,
  teamId: string,
  teamName: string,
): ActiveSwarmSnapshot {
  const members = db.query(
    "SELECT name, status FROM team_member WHERE team_id = ? AND status != 'shutdown' ORDER BY time_created ASC",
  ).all(teamId) as Array<{ name: string; status: string }>
  const openRow = db.query(
    "SELECT COUNT(*) as count FROM team_task WHERE team_id = ? AND status IN ('pending', 'in_progress')",
  ).get(teamId) as { count: number } | null
  return {
    name: teamName,
    members,
    openTasks: openRow?.count ?? 0,
  }
}

/** Build and dispatch a `/swarm` or `/swarm-audit` command into the Lead session. */
async function handleSwarmCommand(
  commandName: "swarm" | "swarm-audit",
  deps: V2CommandDeps,
  input: V2CommandInvocation,
): Promise<void> {
  const teamInfo = findTeamBySession(deps.db, deps.registry, input.sessionID)
  if (teamInfo?.role === "member") {
    throw new Error(
      `Cannot run /${commandName} from teammate session "${teamInfo.memberName ?? "member"}". Switch to the Lead session instead.`,
    )
  }

  const { mode, goal } = parseSwarmInvocation(commandName, input.prompt.text)
  const activeTeam = teamInfo?.role === "lead"
    ? loadActiveTeamSnapshot(deps.db, teamInfo.teamId, teamInfo.teamName)
    : undefined

  const isGitRepo = !teamInfo && goal.length > 0
    ? await (deps.isGitRepo ?? isGitRepository)(deps.directory)
    : true

  const directive = buildSwarmDirective({ mode, goal, isGitRepo, activeTeam })
  // Keep raw user text verbatim at offset 0 so OpenCode mention { start, end } indices stay valid.
  const text = input.prompt.text.trim().length > 0
    ? `${input.prompt.text}\n\n${directive}`
    : directive

  const payload: Record<string, unknown> = {
    sessionID: input.sessionID,
    text,
    delivery: input.delivery,
  }
  if (input.prompt.files && input.prompt.files.length > 0) {
    payload.files = input.prompt.files
  }
  if (input.prompt.agents && input.prompt.agents.length > 0) {
    payload.agents = input.prompt.agents
  }
  if (input.prompt.skills && input.prompt.skills.length > 0) {
    payload.skills = input.prompt.skills
  }

  vlog(`v2-commands:execute cmd=/${commandName} mode=${mode} session=${input.sessionID} active=${Boolean(activeTeam)}`)
  await deps.sessionPrompt(payload)
}

/** Register `/swarm` and `/swarm-audit` slash commands on a V2 command domain. */
export async function registerV2Commands(
  commandDomain: V2CommandDomain,
  deps: V2CommandDeps,
): Promise<{ dispose(): Promise<void> }> {
  return commandDomain.transform((editor) => {
    editor.add({
      name: "swarm",
      description: "Start or steer an Ensemble agent swarm for a goal (prefix with 'audit' for security Hunt->Refute->Verify)",
      execute: (input) => handleSwarmCommand("swarm", deps, input),
    })
    editor.add({
      name: "swarm-audit",
      description: "Start or steer a security-audit Ensemble swarm (Hunt -> Refute -> Verify with verdict/evidence)",
      execute: (input) => handleSwarmCommand("swarm-audit", deps, input),
    })
  })
}
