import { describe, expect, test } from "bun:test"
import {
  displayWidth,
  formatBoardLine,
  getLayoutWidth,
  isPrimaryLinkActivation,
  orderMembersHierarchy,
  summarizeMembers,
  truncateDisplayWidth,
  type SidebarMember,
} from "../src/tui-view"

function member(name: string, status: string): SidebarMember {
  return { name, status }
}

describe("tui-view helpers (issue #36)", () => {
  test("summarizeMembers counts by status and lists names", () => {
    const summary = summarizeMembers("alpha", [
      member("alice", "busy"),
      member("bob", "ready"),
      member("cara", "busy"),
    ])
    expect(summary).toMatchObject({ team: "alpha", working: 2, idle: 1, total: 3 })
    expect(summary.lines.join("\n")).toContain("alice")
    expect(summary.lines.join("\n")).toContain("bob")
  })

  test("empty team renders a placeholder line", () => {
    const summary = summarizeMembers("alpha", [])
    expect(summary.total).toBe(0)
    expect(summary.lines.length).toBe(1)
  })

  test("terminal states group as done", () => {
    const summary = summarizeMembers("alpha", [
      member("alice", "shutdown"),
      member("bob", "error"),
    ])
    expect(summary).toMatchObject({ working: 0, idle: 0, total: 2 })
  })

  test("dashboard links activate only on an un-dragged primary click", () => {
    expect(isPrimaryLinkActivation({ button: 0 })).toBe(true)
    expect(isPrimaryLinkActivation({ button: 1 })).toBe(false)
    expect(isPrimaryLinkActivation({ button: 0, isDragging: true })).toBe(false)
  })

  test("reads widths from both OpenTUI layout APIs", () => {
    expect(getLayoutWidth({ getLayout: () => ({ width: 42 }) })).toBe(42)
    expect(
      getLayoutWidth({ getLayoutNode: () => ({ getComputedWidth: () => 64 }) }),
    ).toBe(64)
    expect(getLayoutWidth(undefined)).toBeUndefined()
  })

  test("formatBoardLine formats #seq, sender, target, and truncates by display width", () => {
    const line = formatBoardLine({
      seq: 3,
      from: "alice",
      to: "api-dev",
      preview: "Found race condition in checkout webhook",
      time: 1000,
    })
    expect(line).toBe("#3 alice→api-dev: Found race condition in checkout webhook")
    const clipped = formatBoardLine(
      { seq: 4, from: "qa", to: null, preview: "All regression tests passed cleanly", time: 1001 },
      24,
    )
    expect(displayWidth(clipped)).toBeLessThanOrEqual(24)
    expect(clipped.endsWith("…")).toBe(true)

    // CJK wide-char truncation stays within terminal column budget
    const cjkClipped = truncateDisplayWidth("中文测试边界宽度不会溢出", 10)
    expect(displayWidth(cjkClipped)).toBeLessThanOrEqual(10)
    expect(cjkClipped.endsWith("…")).toBe(true)
  })

  test("orderMembersHierarchy groups helpers directly beneath their parent", () => {
    const ordered = orderMembersHierarchy([
      { name: "api", status: "busy", parentMember: null },
      { name: "qa-helper", status: "ready", parentMember: "qa" },
      { name: "qa", status: "busy", parentMember: null },
      { name: "api-helper", status: "busy", parentMember: "api" },
    ])
    expect(ordered.map((o) => [o.member.name, o.depth])).toEqual([
      ["api", 0],
      ["api-helper", 1],
      ["qa", 0],
      ["qa-helper", 1],
    ])
  })
})
