import { existsSync } from "node:fs"
import type { ToolDeps } from "../types"
import { findTeamBySession } from "../types"
import { runCommand } from "../process"

/** Function type for git repository check — injectable for testing. */
export type IsGitRepoFn = (dir: string) => Promise<boolean>

/**
 * Return true if `dir` is inside a git work tree. Returns true for
 * non-existent virtual paths (e.g. unit-test fixtures) so only real
 * non-git directories on disk trigger pre-check warnings/errors.
 */
export async function isGitRepository(dir: string): Promise<boolean> {
  if (!dir || !existsSync(dir)) return true
  try {
    const result = await runCommand(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"])
    return result.exitCode === 0 && result.stdout.trim() === "true"
  } catch {
    return false
  }
}

/** Function type for dirty worktree check — injectable for testing. */
export type IsDirtyFn = (dir: string) => Promise<boolean>

/** Function type for counting commits on a branch — injectable for testing. */
export type CommitCountFn = (branch: string, cwd: string, sinceCommit?: string) => Promise<number>

/** Count commits a branch has ahead of HEAD (or `sinceCommit`). Approximate — may include base divergence. Returns -1 if check fails. */
export async function countBranchCommits(branch: string, cwd: string, sinceCommit?: string): Promise<number> {
  try {
    const base = sinceCommit ?? "HEAD"
    const result = await runCommand(["git", "rev-list", "--count", `${base}..${branch}`], { cwd })
    if (result.exitCode !== 0) return -1
    const n = Number.parseInt(result.stdout.trim(), 10)
    return Number.isNaN(n) ? -1 : n
  } catch { return -1 }
}

/** Check if a worktree directory has uncommitted changes via git status. */
export async function checkWorktreeDirty(dir: string): Promise<boolean> {
  try {
    const result = await runCommand(["git", "-C", dir, "status", "--porcelain"])
    if (result.exitCode !== 0) return false // git failed — assume clean
    return result.stdout.trim().length > 0
  } catch {
    return false // can't check — assume clean
  }
}

/** Validate that the session belongs to the team lead. Throws if not. */
export function requireLead(
  deps: Pick<ToolDeps, "db" | "registry">,
  sessionId: string,
): { teamId: string; teamName: string } {
  const teamInfo = findTeamBySession(deps.db, deps.registry, sessionId)
  if (!teamInfo) throw new Error("This session is not in a team. Use team_create first.")
  if (teamInfo.role !== "lead") throw new Error("Only the team lead can use this tool.")
  return { teamId: teamInfo.teamId, teamName: teamInfo.teamName }
}

/** Validate that the session belongs to any team member (lead or teammate). Throws if not. */
export function requireTeamMember(
  deps: Pick<ToolDeps, "db" | "registry">,
  sessionId: string,
): { teamId: string; teamName: string; role: "lead" | "member"; memberName?: string } {
  const teamInfo = findTeamBySession(deps.db, deps.registry, sessionId)
  if (!teamInfo) throw new Error("This session is not in a team.")
  return teamInfo
}

/** Validate that a session can purge archived teams. Throws if not allowed. */
export function requireCanPurgeArchivedTeams(
  deps: Pick<ToolDeps, "db" | "registry" | "tracker">,
  sessionId: string,
): void {
  const activeMembers = deps.db.query(
    `SELECT tm.session_id
     FROM team_member tm
     JOIN team t ON tm.team_id = t.id
     WHERE t.status = 'active'`
  ).all() as Array<{ session_id: string }>

  if (activeMembers.some(member => member.session_id === sessionId)) {
    throw new Error("Team members cannot purge archived teams")
  }

  const activeLeads = deps.db.query("SELECT lead_session_id FROM team WHERE status = 'active'")
    .all() as Array<{ lead_session_id: string }>

  if (deps.tracker.getParent(sessionId)) {
    throw new Error("Sub-agents cannot purge archived teams")
  }

  if (activeLeads.some(team => team.lead_session_id === sessionId)) return

  const activeTeamSessions = new Set([
    ...activeMembers.map(member => member.session_id),
    ...activeLeads.map(team => team.lead_session_id),
  ])

  if (deps.tracker.isDescendantOf(sessionId, activeTeamSessions)) {
    throw new Error("Sub-agents cannot purge archived teams")
  }
}
