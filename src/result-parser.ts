/** Verification verdict for structured `<task-result>` reports. */
export type TaskVerdict = "confirmed" | "refuted" | "inconclusive"

const VALID_VERDICTS = new Set<TaskVerdict>(["confirmed", "refuted", "inconclusive"])

/** Structured result parsed from `<task-result>` XML. */
export interface TaskResult {
  status: string
  summary: string
  details: string
  branch?: string
  verdict?: TaskVerdict
  evidence?: string
}

/**
 * Parse `<task-result>` XML from message content.
 * Returns null if not found or missing required fields.
 */
export function parseTaskResult(content: string): TaskResult | null {
  const match = content.match(/<task-result>([\s\S]*?)<\/task-result>/)
  if (!match) return null

  const inner = match[1]!
  const status = inner.match(/<status>([\s\S]*?)<\/status>/)?.[1]?.trim()
  const summary = inner.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim()
  const details = inner.match(/<details>([\s\S]*?)<\/details>/)?.[1]?.trim()
  const branch = inner.match(/<branch>([\s\S]*?)<\/branch>/)?.[1]?.trim()
  const rawVerdict = inner.match(/<verdict>([\s\S]*?)<\/verdict>/)?.[1]?.trim().toLowerCase()
  const verdict = rawVerdict && VALID_VERDICTS.has(rawVerdict as TaskVerdict)
    ? (rawVerdict as TaskVerdict)
    : undefined
  const evidence = inner.match(/<evidence>([\s\S]*?)<\/evidence>/)?.[1]?.trim()

  if (!status || !summary || !details) return null

  return {
    status,
    summary,
    details,
    branch: branch || undefined,
    ...(verdict ? { verdict } : {}),
    ...(evidence ? { evidence } : {}),
  }
}

/**
 * Format a TaskResult as clean readable text.
 */
export function formatTaskResult(from: string, result: TaskResult): string {
  const lines = [
    `[Result from ${from}]:`,
    `  Status: ${result.status}`,
  ]
  if (result.verdict) lines.push(`  Verdict: ${result.verdict}`)
  lines.push(`  Summary: ${result.summary}`, `  Details: ${result.details}`)
  if (result.evidence) lines.push(`  Evidence: ${result.evidence}`)
  if (result.branch) lines.push(`  Branch: ${result.branch}`)
  return lines.join("\n")
}
