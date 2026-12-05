import type { ToolDeps } from "../types"
import { requireLead, checkWorktreeDirty, countBranchCommits } from "./shared"
import type { IsDirtyFn, CommitCountFn } from "./shared"
import { mergeBranch, deleteBranch, getOverlappingFiles, resolveBranchHead } from "./merge-helper"
import type { MergeBranchFn, DeleteBranchFn, OverlapCheckFn, ResolveBranchHeadFn } from "./merge-helper"
import { log } from "../log"

/**
 * Execute the team_merge tool.
 *
 * Supports two modes:
 * - Checkpoint merge when the teammate is `ready` (idle): applies committed changes
 *   incrementally as unstaged edits while keeping the session, context, and worktree alive.
 * - Final merge when the teammate is `shutdown` or `error`: applies any remaining changes,
 *   deletes the preserved branch, and clears `worktree_branch`.
 */
export async function executeTeamMerge(
  deps: ToolDeps,
  args: { member: string },
  sessionId: string,
  merge: MergeBranchFn = mergeBranch,
  delBranch: DeleteBranchFn = deleteBranch,
  overlapCheck: OverlapCheckFn = getOverlappingFiles,
  commitCount: CommitCountFn = countBranchCommits,
  isDirty: IsDirtyFn = checkWorktreeDirty,
  resolveHead: ResolveBranchHeadFn = resolveBranchHead,
): Promise<string> {
  const teamInfo = requireLead(deps, sessionId)

  const member = deps.db.query("SELECT status, worktree_branch, worktree_dir, last_merged_commit FROM team_member WHERE team_id = ? AND name = ?")
    .get(teamInfo.teamId, args.member) as { status: string; worktree_branch: string | null; worktree_dir: string | null; last_merged_commit: string | null } | null
  if (!member) throw new Error(`Teammate "${args.member}" not found in team "${teamInfo.teamName}"`)

  const isCheckpoint = member.status === "ready"
  if (!isCheckpoint && member.status !== "shutdown" && member.status !== "error") {
    throw new Error(`Teammate "${args.member}" is still active (status: ${member.status}). Wait for them to go idle (ready) for a checkpoint merge, or shut them down first with team_shutdown.`)
  }

  if (!member.worktree_branch) {
    throw new Error(`No branch to merge for "${args.member}". They may not have a worktree, or their work was already merged.`)
  }

  const branch = member.worktree_branch
  const sinceCommit = member.last_merged_commit ?? undefined
  const headSha = await resolveHead(branch, deps.directory)
  log(`merge:start member=${args.member} branch=${branch} checkpoint=${isCheckpoint} since=${sinceCommit ?? "none"}`)

  // Fast-path: already merged up to the current branch tip
  if (sinceCommit && headSha && sinceCommit === headSha) {
    if (isCheckpoint) {
      const dirty = member.worktree_dir ? await isDirty(member.worktree_dir).catch(() => false) : false
      if (dirty) {
        return [
          `Nothing new to merge for "${args.member}" — all committed changes up to ${headSha.slice(0, 7)} are already merged.`,
          `Their worktree still has uncommitted changes. Send a team_message to "${args.member}" asking them to commit before merging.`,
        ].join("\n")
      }
      return `Nothing new to merge for "${args.member}" — already merged up to ${headSha.slice(0, 7)}. They remain ready for follow-up tasks.`
    }
    await delBranch(branch, deps.directory)
    deps.db.run(
      "UPDATE team_member SET worktree_branch = NULL WHERE team_id = ? AND name = ?",
      [teamInfo.teamId, args.member],
    )
    deps.onStateChange?.(teamInfo.teamId, "team_merge")
    return `All changes from "${args.member}" were already checkpoint-merged (${headSha.slice(0, 7)}). Cleaned up preserved branch.`
  }

  // A branch with zero new commits produces a trivially "successful" no-op squash merge --
  // there is genuinely nothing to apply. Reporting that as "Merged ... changes" is
  // misleading: if the teammate's worktree still has uncommitted work, that work was never
  // captured on the branch at all and is about to be permanently lost the moment the
  // worktree is removed (e.g. by team_cleanup). Say so plainly instead of a false success,
  // and don't tear down the branch/worktree while it may be the only copy of the work.
  // A commit-count check failure returns -1 (unknown) -- never treat that as "nothing to
  // merge"; fall through to the real merge attempt so a check failure can't silently skip
  // real work.
  const commits = await commitCount(branch, deps.directory, sinceCommit)
  if (commits === 0) {
    const dirty = member.worktree_dir ? await isDirty(member.worktree_dir).catch(() => false) : false
    if (dirty) {
      if (isCheckpoint) {
        return [
          `Nothing to merge for "${args.member}" — their branch (${branch}) has no new commits.`,
          `Their worktree still has uncommitted changes. Send a team_message to "${args.member}" asking them to commit their changes before merging.`,
        ].join("\n")
      }
      return [
        `Nothing to merge for "${args.member}" — their branch (${branch}) has no commits.`,
        `Their worktree still has uncommitted changes that were never captured on the branch.`,
        `This work will be permanently lost if the worktree is removed (e.g. via team_cleanup).`,
        member.worktree_dir ? `Worktree: ${member.worktree_dir}` : ``,
        `Recover manually (copy files out of the worktree) before shutting down/cleaning up, or re-spawn and instruct them to commit their changes before reporting done.`,
      ].filter(Boolean).join("\n")
    }
    if (sinceCommit && !isCheckpoint) {
      await delBranch(branch, deps.directory)
      deps.db.run(
        "UPDATE team_member SET worktree_branch = NULL WHERE team_id = ? AND name = ?",
        [teamInfo.teamId, args.member],
      )
      deps.onStateChange?.(teamInfo.teamId, "team_merge")
      return `All changes from "${args.member}" were already checkpoint-merged. Cleaned up preserved branch.`
    }
    if (sinceCommit && isCheckpoint) {
      return `Nothing new to merge for "${args.member}" since the last checkpoint merge. They remain ready for follow-up tasks.`
    }
    return `Nothing to merge for "${args.member}" — their branch (${branch}) has no commits and no uncommitted changes. They made no changes.`
  }

  // Block merge if lead has local changes to files the agent also modified
  try {
    const overlap = await overlapCheck(branch, deps.directory, sinceCommit)
    if (overlap.length > 0) {
      const files = overlap.map(f => `  - ${f}`).join("\n")
      return [
        `Cannot merge ${args.member} — you have local changes to the same files:`,
        files,
        ``,
        `Commit or stash your changes first, then retry team_merge.`,
        `Branch preserved: ${branch}`,
      ].join("\n")
    }
  } catch {
    log(`merge:overlap-check:failed member=${args.member} branch=${branch}`)
  }

  const result = await merge(branch, deps.directory, sinceCommit)
  if (!result.ok) {
    const manualSteps = sinceCommit
      ? [`  git cherry-pick --no-commit ${sinceCommit.slice(0, 7)}..${branch}`]
      : [`  git merge --squash ${branch}`, `  git reset HEAD`]
    return [
      `Merge conflict merging ${args.member}'s branch (${branch}).`,
      `Resolve manually:`,
      ...manualSteps,
      ``,
      `Error: ${result.error}`,
    ].join("\n")
  }

  if (isCheckpoint) {
    if (headSha) {
      deps.db.run(
        "UPDATE team_member SET last_merged_commit = ? WHERE team_id = ? AND name = ?",
        [headSha, teamInfo.teamId, args.member],
      )
    }
    const dirty = member.worktree_dir ? await isDirty(member.worktree_dir).catch(() => false) : false
    deps.onStateChange?.(teamInfo.teamId, "team_merge")
    log(`merge:checkpoint:done member=${args.member} branch=${branch} sha=${headSha ?? "unknown"}`)
    const lines = [
      `Merged ${args.member}'s changes into your working directory (unstaged) [checkpoint]. Review with: git diff`,
      `${args.member} remains alive (ready) with their worktree and context intact for follow-up tasks.`,
    ]
    if (dirty) {
      lines.push(`Note: ${args.member} still has uncommitted changes in their worktree.`)
    }
    return lines.join("\n")
  }

  // Final merge succeeded — delete the preserved branch and clear DB
  await delBranch(branch, deps.directory)
  deps.db.run(
    "UPDATE team_member SET worktree_branch = NULL, last_merged_commit = COALESCE(?, last_merged_commit) WHERE team_id = ? AND name = ?",
    [headSha, teamInfo.teamId, args.member],
  )
  deps.onStateChange?.(teamInfo.teamId, "team_merge")

  log(`merge:done member=${args.member} branch=${branch}`)
  return `Merged ${args.member}'s changes into your working directory (unstaged). Review with: git diff`
}
