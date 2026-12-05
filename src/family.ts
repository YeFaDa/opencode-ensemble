import type { Database } from "./db"

/** Return the parent member name for a helper, or null for top-level members / lead. */
export function getMemberParent(db: Database, teamId: string, memberName: string): string | null {
  if (memberName === "lead") return null
  const row = db
    .query("SELECT parent_member FROM team_member WHERE team_id = ? AND name = ?")
    .get(teamId, memberName) as { parent_member: string | null } | null
  return row?.parent_member ?? null
}

/** List active (non-shutdown, non-error) helper names owned by a parent member. */
export function listHelpersOf(db: Database, teamId: string, parentName: string): string[] {
  const rows = db
    .query(
      `SELECT name FROM team_member
       WHERE team_id = ? AND parent_member = ? AND status NOT IN ('shutdown', 'error')
       ORDER BY time_created ASC`,
    )
    .all(teamId, parentName) as Array<{ name: string }>
  return rows.map((r) => r.name)
}

/**
 * Enforce nuclear-family communication boundaries:
 * - Lead can communicate with any member.
 * - Helpers can only communicate with their parent worker or sibling helpers.
 * - Top-level workers cannot message another worker's private helper.
 */
export function canCommunicate(
  db: Database,
  teamId: string,
  fromName: string,
  toName: string,
): { allowed: boolean; reason?: string } {
  if (fromName === "lead" || fromName === "system" || fromName === "external") {
    return { allowed: true }
  }
  const senderParent = getMemberParent(db, teamId, fromName)
  if (senderParent !== null) {
    if (toName === senderParent) return { allowed: true }
    const targetParent = getMemberParent(db, teamId, toName)
    if (targetParent === senderParent) return { allowed: true }
    return {
      allowed: false,
      reason: `Helper "${fromName}" can only message its parent "${senderParent}" or sibling helpers.`,
    }
  }

  if (toName === "lead") return { allowed: true }
  const targetParent = getMemberParent(db, teamId, toName)
  if (targetParent !== null && targetParent !== fromName) {
    return {
      allowed: false,
      reason: `Cannot message "${toName}" — it is a private helper of "${targetParent}".`,
    }
  }
  return { allowed: true }
}

/**
 * Filter broadcast recipients according to nuclear-family scoping rules.
 */
export function filterBroadcastTargets(
  db: Database,
  teamId: string,
  senderName: string,
  candidates: Array<{ name: string; sessionId: string }>,
): Array<{ name: string; sessionId: string }> {
  return candidates.filter((c) => canCommunicate(db, teamId, senderName, c.name).allowed)
}
