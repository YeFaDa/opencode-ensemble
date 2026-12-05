/** Minimal member shape for sidebar rendering. */
export interface SidebarMember {
  name: string
  status: string
  sessionID?: string
  parentMember?: string | null
  planApproval?: string
  isRetrying?: boolean
  retryUntil?: number | null
  nudged?: boolean
  task?: string | null
}

/** Compact Swarm Board message entry for sidebar rendering. */
export interface SidebarBoardEntry {
  seq: number
  from: string
  to: string | null
  preview: string
  content?: string
  time: number
}

/** Mouse-up events that should activate a dashboard link or member row. */
export interface LinkActivationEvent {
  button: number
  isDragging?: boolean
}

/** Accept only an un-dragged primary-button release as a link activation. */
export function isPrimaryLinkActivation(event: LinkActivationEvent): boolean {
  return event.button === 0 && event.isDragging !== true
}

/** Cross-version layout measurement surface for OpenTUI renderables. */
export interface LayoutMeasureNode {
  getLayout?: () => { width: number }
  getLayoutNode?: () => { getComputedWidth: () => number }
}

/** Read a renderable width across OpenTUI versions. */
export function getLayoutWidth(node: LayoutMeasureNode | undefined): number | undefined {
  const layoutWidth = node?.getLayout?.().width
  if (layoutWidth && layoutWidth > 0) return layoutWidth
  return node?.getLayoutNode?.().getComputedWidth()
}

function charColumns(cp: number): number {
  if (cp === 0) return 0
  // East Asian Wide / Fullwidth + common CJK & Emoji blocks
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd)
  ) {
    return 2
  }
  return 1
}

/** Measure approximate terminal display columns (CJK/fullwidth = 2, ASCII = 1). */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    width += charColumns(cp)
  }
  return width
}

/** Truncate text to at most `maxCols` terminal display columns with `…`. */
export function truncateDisplayWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return ""
  if (displayWidth(text) <= maxCols) return text
  if (maxCols === 1) return "…"
  let out = ""
  let used = 0
  for (const ch of text) {
    const w = charColumns(ch.codePointAt(0) ?? 0)
    if (used + w > maxCols - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

/** Order members so scoped helpers appear immediately under their parent with depth 1. */
export function orderMembersHierarchy<T extends { name: string; parentMember?: string | null }>(
  members: T[],
): Array<{ member: T; depth: 0 | 1 }> {
  const byParent = new Map<string, T[]>()
  const topLevel: T[] = []
  const topNames = new Set(members.filter((m) => !m.parentMember).map((m) => m.name))

  for (const m of members) {
    if (m.parentMember && topNames.has(m.parentMember)) {
      const list = byParent.get(m.parentMember) ?? []
      list.push(m)
      byParent.set(m.parentMember, list)
    } else {
      topLevel.push(m)
    }
  }

  const ordered: Array<{ member: T; depth: 0 | 1 }> = []
  for (const parent of topLevel) {
    ordered.push({ member: parent, depth: 0 })
    for (const child of byParent.get(parent.name) ?? []) {
      ordered.push({ member: child, depth: 1 })
    }
  }
  return ordered
}

/** Default number of Swarm Board lines visible at once in the TUI sidebar. */
export const BOARD_WINDOW_SIZE = 8

/** Viewport slice for the scrollable Swarm Board. */
export interface BoardWindow<T> {
  items: T[]
  startIndex: number
  endIndex: number
  offset: number
  maxOffset: number
  canScrollUp: boolean
  canScrollDown: boolean
}

/** Clamp a board scroll offset into `[0, max(0, total - windowSize)]`. */
export function clampBoardScrollOffset(total: number, windowSize: number, offset: number): number {
  const maxOffset = Math.max(0, total - Math.max(1, windowSize))
  if (!Number.isFinite(offset)) return maxOffset
  return Math.max(0, Math.min(maxOffset, Math.trunc(offset)))
}

/** Slice a visible window from `entries` for scrollable Swarm Board rendering. */
export function sliceBoardWindow<T>(
  entries: readonly T[],
  windowSize: number,
  offset: number,
  pinnedToBottom: boolean,
): BoardWindow<T> {
  const size = Math.max(1, windowSize)
  const maxOffset = Math.max(0, entries.length - size)
  const effectiveOffset = pinnedToBottom ? maxOffset : clampBoardScrollOffset(entries.length, size, offset)
  const endIndex = Math.min(entries.length, effectiveOffset + size)
  return {
    items: entries.slice(effectiveOffset, endIndex),
    startIndex: effectiveOffset,
    endIndex,
    offset: effectiveOffset,
    maxOffset,
    canScrollUp: effectiveOffset > 0,
    canScrollDown: effectiveOffset < maxOffset,
  }
}

/** Format a single Swarm Board entry for compact sidebar display. */
export function formatBoardLine(entry: SidebarBoardEntry, maxWidth?: number): string {
  const target = entry.to ?? "all"
  const full = `#${entry.seq} ${entry.from}→${target}: ${entry.preview}`
  if (!maxWidth || maxWidth <= 1) return full
  return truncateDisplayWidth(full, maxWidth)
}

/** Format a Swarm Board entry with its full untruncated text for multi-line wrapped display. */
export function formatBoardEntryText(entry: SidebarBoardEntry): string {
  const target = entry.to ?? "all"
  const body = (entry.content ?? entry.preview).trim()
  return `#${entry.seq} ${entry.from}→${target}: ${body}`
}

/** Format a millisecond timestamp as `HH:MM:SS` (24-hour). */
export function formatBoardTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const ss = String(d.getSeconds()).padStart(2, "0")
  return `${hh}:${mm}:${ss}`
}

/** Rendered sidebar model: counts plus one line per member. */
export interface SidebarSummary {
  team: string
  working: number
  idle: number
  total: number
  lines: string[]
}

/** Glyph per member status (paired with text elsewhere — never color-only). */
function glyph(status: string): string {
  switch (status) {
    case "busy":
      return "●"
    case "ready":
      return "○"
    case "shutdown_requested":
      return "◐"
    case "shutdown":
      return "■"
    case "error":
      return "✕"
    default:
      return "?"
  }
}

/**
 * Build the sidebar model for a team. Busy members count as working, ready
 * as idle, terminal states (shutdown/error) as done.
 */
export function summarizeMembers(team: string, members: SidebarMember[]): SidebarSummary {
  if (members.length === 0) {
    return { team, working: 0, idle: 0, total: 0, lines: ["No teammates"] }
  }
  let working = 0
  let idle = 0
  const lines = members.map((member) => {
    if (member.status === "busy") working += 1
    else if (member.status === "ready") idle += 1
    return `${glyph(member.status)} ${member.name} (${member.status})`
  })
  return { team, working, idle, total: members.length, lines }
}
