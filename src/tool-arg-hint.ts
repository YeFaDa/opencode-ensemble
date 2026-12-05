/**
 * Weak-model tool-argument fumble detection and error hints (issue #39).
 *
 * Some models trained on other harness conventions call OpenCode's built-in
 * or Ensemble tools with aliased parameter names (e.g. `cmd` instead of `command`,
 * `message` instead of `text`). OpenCode V2 rejects the call with a generic
 * validation error that the model may fail to act on. This module detects that
 * exact dead-call shape and produces an explicit hint appended to the error so
 * the model can self-correct. Arguments are never rewritten — the model stays
 * in the correction loop.
 */

interface ArgAliasRule {
  param: string
  aliases: readonly string[]
}

const ARG_ALIASES: Readonly<Record<string, readonly ArgAliasRule[]>> = {
  shell: [{ param: "command", aliases: ["cmd", "bash", "script"] }],
  team_message: [
    { param: "text", aliases: ["message", "content", "body", "msg"] },
    { param: "to", aliases: ["recipient", "member", "target", "receiver"] },
  ],
  team_broadcast: [{ param: "text", aliases: ["message", "content", "body", "msg"] }],
  team_shutdown: [{ param: "member", aliases: ["name", "teammate", "agent", "worker"] }],
  team_merge: [{ param: "member", aliases: ["name", "teammate", "agent", "worker"] }],
  team_view: [{ param: "member", aliases: ["name", "teammate", "agent", "worker"] }],
  team_tasks_complete: [{ param: "task_id", aliases: ["id", "taskId", "task"] }],
  team_claim: [{ param: "task_id", aliases: ["id", "taskId", "task"] }],
  team_spawn: [
    { param: "prompt", aliases: ["task", "instructions", "message"] },
    { param: "name", aliases: ["member", "teammate"] },
  ],
}

function matchArgFumble(tool: string, input: unknown): { param: string; alias: string } | null {
  const rules = ARG_ALIASES[tool]
  if (!rules) return null
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null
  const args = input as Record<string, unknown>
  for (const rule of rules) {
    if (rule.param in args) continue
    for (const alias of rule.aliases) {
      const value = args[alias]
      if (typeof value === "string" && value !== "") {
        return { param: rule.param, alias }
      }
    }
  }
  return null
}

/**
 * Return the alias a weak model used instead of the tool's canonical
 * parameter, or null when the input is not a recognized fumble.
 */
export function detectArgFumble(tool: string, input: unknown): string | null {
  return matchArgFumble(tool, input)?.alias ?? null
}

/**
 * Build the hint text for a fumbled tool call, or null when the input is
 * not a recognized fumble.
 */
export function buildArgHint(tool: string, input: unknown): string | null {
  const match = matchArgFumble(tool, input)
  if (!match) return null
  return (
    `Hint: the "${tool}" tool has no "${match.alias}" parameter. The correct parameter ` +
    `name is "${match.param}" — call the tool again with the same arguments, ` +
    `moving the "${match.alias}" value into "${match.param}".`
  )
}

/**
 * Append the fumble hint to a failed tool call's error message in place.
 * Returns true when the message was modified. Never throws — a malformed
 * error or input leaves the original message untouched.
 */
export function enrichToolError(tool: string, error: { message?: unknown }, input: unknown): boolean {
  if (typeof error.message !== "string") return false
  const hint = buildArgHint(tool, input)
  if (!hint) return false
  error.message = `${error.message}\n\n${hint}`
  return true
}
