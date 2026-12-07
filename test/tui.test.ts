import { describe, expect, test } from "bun:test"
import {
  RGBA,
  TextAttributes,
  isTextNodeRenderable,
  type Renderable,
  type TextRenderable,
  type TextNodeRenderable,
} from "@opentui/core"
import { type JSX, testRender } from "@opentui/solid"
import tui from "../src/tui"

type TuiContext = Parameters<typeof tui.setup>[0]
type TeamContextData = {
  team: string | null
  teamStatus?: "active" | "archived"
  leadSessionID?: string
  dashboardUrl?: string | null
  playbookVersion?: number | null
  members: Array<{
    name: string
    status: string
    sessionID?: string
    parentMember?: string | null
    planApproval?: string
    isRetrying?: boolean
    retryUntil?: number | null
    nudged?: boolean
  }>
  tasks: { pending: number; done: number }
  board?: Array<{ seq: number; from: string; to: string | null; preview: string; content?: string; time: number }>
}
type SlotPanel = { sessionID: string }
type SlotClaim = {
  append: string
  render: (panel: SlotPanel) => JSX.Element
}
type Registration = { claim: SlotClaim; disposed: boolean }
type ContextReader = (sessionID: string) => Promise<TeamContextData>
type RendererSetup = Awaited<ReturnType<typeof testRender>>
const browserSolidRuntime = import.meta.resolve("solid-js").endsWith("/dist/solid.js")

function colorBuffer(color: RGBA | undefined): number[] {
  if (!color) throw new Error("Expected a rendered foreground color")
  return color.toInts()
}

function findLink(renderable: Renderable): TextNodeRenderable | undefined {
  if (isTextNodeRenderable(renderable) && renderable.link) return renderable
  const children =
    "getTextChildren" in renderable
      ? (renderable as TextRenderable).getTextChildren()
      : renderable.getChildren()
  return children
    .map((child) => findLink(child as Renderable))
    .find((child) => child !== undefined)
}

function createHarness(readContext: ContextReader) {
  const registrations: Registration[] = []
  const eventHandlers = new Map<string, Array<() => void>>()
  const rendererHandlers = new Map<string, Set<() => void>>()
  const unsubscribedEvents: string[] = []

  const renderer = {
    on: (name: string, handler: () => void) => {
      const handlers = rendererHandlers.get(name) ?? new Set()
      handlers.add(handler)
      rendererHandlers.set(name, handlers)
    },
    off: (name: string, handler: () => void) => {
      rendererHandlers.get(name)?.delete(handler)
    },
    emit: (name: string) => {
      rendererHandlers.get(name)?.forEach((handler) => {
        handler()
      })
    },
    listenerCount: (name: string) => rendererHandlers.get(name)?.size ?? 0,
  }

  const rpc = {
    teamContext: ({ sessionID }: { sessionID: string }) =>
      readContext(sessionID),
    events: {
      on: (name: string, handler: () => void) => {
        const handlers = eventHandlers.get(name) ?? []
        handlers.push(handler)
        eventHandlers.set(name, handlers)
        return () => unsubscribedEvents.push(name)
      },
    },
  }
  const context = {
    client: { rpc: () => rpc },
    location: { directory: "/project" },
    data: { location: { default: () => ({ directory: "/project" }) } },
    theme: {
      text: {
        base: RGBA.fromHex("#ffffff"),
        muted: RGBA.fromHex("#888888"),
        feedback: {
          info: { base: RGBA.fromHex("#60a5fa") },
          success: { base: RGBA.fromHex("#44bb66") },
          warning: { base: RGBA.fromHex("#ffaa33") },
          error: { base: RGBA.fromHex("#ee4444") },
        },
      },
    },
    ui: {
      tabs: { enabled: () => false, focus: async () => undefined },
      router: { navigate: async () => undefined },
      slot: (claim: SlotClaim) => {
        const registration = { claim, disposed: false }
        registrations.push(registration)
        return () => {
          registration.disposed = true
        }
      },
    },
    renderer,
  } as unknown as TuiContext
  const cleanup = tui.setup(context) as () => void
  const roots = new Set<RendererSetup>()

  return {
    registrations,
    renderer,
    unsubscribedEvents,
    emitMember: () =>
      eventHandlers.get("member")?.forEach((handler) => {
        handler()
      }),
    emitBoard: () =>
      eventHandlers.get("board")?.forEach((handler) => {
        handler()
      }),
    emitState: () =>
      eventHandlers.get("state")?.forEach((handler) => {
        handler()
      }),
    render: async (
      index: number,
      sessionID = "lead-session",
      width = 80,
    ) => {
      const registration = registrations[index]
      if (!registration) {
        throw new Error(`Sidebar registration ${index} is missing`)
      }
      const root = await testRender(
        () => registration.claim.render({ sessionID }),
        { width, height: 24 },
      )
      roots.add(root)
      return root
    },
    renderLatest: async (sessionID = "lead-session", width = 80) => {
      const registration = registrations.filter((r) => r.claim.append === "sidebar.content").at(-1)
      if (!registration) throw new Error("No sidebar registration is available")
      const root = await testRender(
        () => registration.claim.render({ sessionID }),
        { width, height: 24 },
      )
      roots.add(root)
      return root
    },
    release: (root: RendererSetup) => {
      root.renderer.destroy()
      roots.delete(root)
    },
    dispose: () => {
      roots.forEach((root) => {
        root.renderer.destroy()
      })
      cleanup()
    },
  }
}

async function nextTurn(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function member(status: string, name = status): TeamContextData["members"][number] {
  return { name, status, sessionID: `ses-${name}` }
}

async function assertProgressLayout(input: {
  width: number
  done: number
  pending: number
}): Promise<void> {
  const tasks = { done: input.done, pending: input.pending }
  const harness = createHarness(async () => ({
    team: "alpha",
    members: [],
    tasks,
  }))
  let attempts = 0

  const renderStableSlot = async (): Promise<RendererSetup> => {
    attempts += 1
    if (attempts > 3) throw new Error("Progress layout did not settle")
    const registrationCount = harness.registrations.length
    const root = await harness.renderLatest("lead-session", input.width)
    await root.flush()
    if (harness.registrations.length > registrationCount) {
      harness.release(root)
      return renderStableSlot()
    }
    return root
  }

  try {
    const initial = await harness.render(0, "lead-session", input.width)
    await nextTurn()
    harness.release(initial)

    const root = await renderStableSlot()
    const count = `${input.done}/${input.done + input.pending}`
    const row = root
      .captureCharFrame()
      .split("\n")
      .find((line) => line.includes(count))
    expect(row).toBeDefined()
    const taskLine = row ?? ""
    const countPosition = taskLine.indexOf(count)
    const labelPosition = taskLine.indexOf("tasks ")
    const availableWidth =
      countPosition - labelPosition - "tasks ".length - 1
    const completedWidth = taskLine.match(/━/g)?.length ?? 0
    const remainingWidth = taskLine.match(/─/g)?.length ?? 0
    const trackWidth = completedWidth + remainingWidth

    expect(taskLine.length).toBe(input.width)
    expect(availableWidth).toBe(trackWidth)
    expect(trackWidth).toBeGreaterThan(1)
    expect(completedWidth).toBe(
      input.done + input.pending === 0
        ? 0
        : Math.round((input.done / (input.done + input.pending)) * trackWidth),
    )
    harness.release(root)
  } finally {
    harness.dispose()
  }
}

describe("tui companion (issue #36)", () => {
  test("default export carries the companion id and setup", () => {
    const plugin = tui as unknown as { id?: unknown; setup?: unknown }
    expect(plugin.id).toBe("ensemble.tui")
    expect(typeof plugin.setup).toBe("function")
  })

  test("renders member status, task progress, and live Swarm Board updates on member & board events", async () => {
    let phase = 0
    const harness = createHarness(async () => {
      if (phase === 0) {
        return {
          team: "alpha",
          members: [
            member("busy", "busy-agent"),
            member("ready", "ready-agent"),
            member("shutdown_requested", "stopping-agent"),
            member("error", "error-agent"),
          ],
          tasks: { pending: 1, done: 2 },
          board: [
            { seq: 1, from: "busy-agent", to: "lead", preview: "Investigating stripe webhook", time: 1000 },
          ],
        }
      }
      return {
        team: "alpha",
        members: [member("ready", "busy-agent")],
        tasks: { pending: 0, done: 3 },
        board: [
          { seq: 2, from: "busy-agent", to: "qa", preview: "Ready for regression tests", time: 2000 },
        ],
      }
    })
    try {
      const initial = await harness.render(0)
      await nextTurn()
      harness.release(initial)

      const current = await harness.renderLatest()
      await current.flush()
      const frame = current.captureCharFrame().split("\n")
      const rows = current.captureSpans().lines.map((row) => row.spans)
      const rowFor = (label: string) =>
        rows.find((spans) => spans.some((span) => span.text.trim() === label))

      const expectedRows: Array<[string, readonly [number, number, number, number]]> = [
        ["working", [96, 165, 250, 255]],
        ["idle", [136, 136, 136, 255]],
        ["stopping", [255, 170, 51, 255]],
        ["error", [238, 68, 68, 255]],
      ]
      expectedRows.forEach(([label, expectedColor]) => {
        const spans = rowFor(label)
        expect(spans).toBeDefined()
        const rowSpans = spans ?? []
        const icon = rowSpans.find((span) => span.text.includes("●"))
        const labelSpan = rowSpans.find((span) => span.text.trim() === label)
        expect(colorBuffer(icon?.fg)).toEqual([...expectedColor])
        expect(colorBuffer(labelSpan?.fg)).toEqual([136, 136, 136, 255])
        const line = frame.find((value) => value.includes(label))?.trimEnd()
        expect(line?.endsWith(label)).toBe(true)
      })

      expect(current.captureCharFrame()).toContain("Board")
      expect(current.captureCharFrame()).toContain("Investigating stripe webhook")

      const link = findLink(current.renderer.root)
      expect(link?.link?.url).toBe("http://localhost:4747/")
      harness.release(current)

      // Trigger board event -> refreshes sidebar with seq 2
      phase = 1
      harness.emitBoard()
      await nextTurn()
      const updated = await harness.renderLatest()
      await updated.flush()
      expect(updated.captureCharFrame()).toContain("Ready for regression tests")
      harness.release(updated)
    } finally {
      harness.dispose()
    }
  })

  test("renders empty and fully complete task bars at their endpoints", async () => {
    const assertTaskCase = async (
      tasks: TeamContextData["tasks"],
      count: string,
      completed: boolean,
    ) => {
      const harness = createHarness(async () => ({
        team: "alpha",
        members: [],
        tasks,
      }))
      try {
        const initial = await harness.render(0)
        await nextTurn()
        harness.release(initial)
        const current = await harness.renderLatest()
        await current.flush()
        const spans = current.captureSpans().lines.find((row) =>
          row.spans.some((span) => span.text.includes(count)),
        )?.spans
        expect(spans?.some((span) => span.text.includes("━"))).toBe(completed)
        expect(current.captureCharFrame()).toContain(count)
        harness.release(current)
      } finally {
        harness.dispose()
      }
    }

    await assertTaskCase({ pending: 0, done: 0 }, "0/0", false)
    await assertTaskCase({ pending: 0, done: 3 }, "3/3", true)
  })

  // `bun test` uses Solid's server entry; CI also runs these in the browser runtime.
  test.skipIf(!browserSolidRuntime)(
    "underlines the team link only while hovered",
    async () => {
      const harness = createHarness(async () => ({
        team: "alpha",
        members: [member("busy", "worker")],
        tasks: { pending: 1, done: 2 },
      }))
      try {
        const initial = await harness.render(0, "lead-session", 40)
        await nextTurn()
        harness.release(initial)

        const measured = await harness.renderLatest("lead-session", 40)
        await measured.flush()
        expect(harness.renderer.listenerCount("frame")).toBeGreaterThan(0)

        const line = measured.captureCharFrame().split("\n")[0] ?? ""
        const teamColumn = line.indexOf("alpha")
        expect(teamColumn).toBeGreaterThanOrEqual(0)
        const linkBefore = findLink(measured.renderer.root)
        expect(linkBefore?.attributes).toBe(TextAttributes.NONE)

        await measured.mockMouse.moveTo(teamColumn, 0)
        expect(findLink(measured.renderer.root)?.attributes).toBe(
          TextAttributes.UNDERLINE,
        )
        await measured.mockMouse.moveTo(0, 10)
        expect(findLink(measured.renderer.root)?.attributes).toBe(
          TextAttributes.NONE,
        )

        harness.release(measured)
        expect(harness.renderer.listenerCount("frame")).toBe(0)
      } finally {
        harness.dispose()
      }
    },
  )

  test.skipIf(!browserSolidRuntime)(
    "fills the measured bar width for varied task counts and terminal widths",
    async () => {
      await assertProgressLayout({ width: 32, done: 0, pending: 0 })
      await assertProgressLayout({ width: 40, done: 1, pending: 2 })
      await assertProgressLayout({ width: 80, done: 2, pending: 5 })
      await assertProgressLayout({ width: 32, done: 8, pending: 1 })
      await assertProgressLayout({ width: 40, done: 12, pending: 8 })
    },
  )

  test("renders triage badges (plan!, retry, helper hierarchy), back-to-lead, playbook, and state event refresh", async () => {
    let phase = 0
    const harness = createHarness(async () => ({
      team: "alpha",
      leadSessionID: "lead-session",
      dashboardUrl: "http://localhost:4848/",
      playbookVersion: 2,
      members: [
        { name: "api", status: "busy", sessionID: "ses-api", planApproval: "pending" },
        { name: "api-helper", status: "ready", sessionID: "ses-h1", parentMember: "api" },
        { name: "qa", status: "busy", sessionID: "ses-qa", isRetrying: true, retryUntil: Date.now() + 15_000 },
      ],
      tasks: { pending: phase === 0 ? 2 : 0, done: phase === 0 ? 1 : 3 },
      board: [{ seq: 5, from: "api", to: "lead", preview: "Need plan signoff", time: 1000 }],
    }))
    try {
      // Render from a teammate session so `← lead` back-link appears
      const initial = await harness.render(0, "ses-api")
      await nextTurn()
      harness.release(initial)

      const current = await harness.renderLatest("ses-api")
      await current.flush()
      const frame = current.captureCharFrame()
      expect(frame).toContain("← lead")
      expect(frame).toContain("plan!")
      expect(frame).toContain("└ api-helper")
      expect(frame).toContain("retry ~")
      expect(frame).toContain("playbook v2")
      expect(frame).toContain("#5 api→lead: Need plan signoff")
      expect(findLink(current.renderer.root)?.link?.url).toBe("http://localhost:4848/")
      harness.release(current)

      // State event refreshes task counts immediately
      phase = 1
      harness.emitState()
      await nextTurn()
      const updated = await harness.renderLatest("ses-api")
      await updated.flush()
      expect(updated.captureCharFrame()).toContain("3/3")
      harness.release(updated)
    } finally {
      harness.dispose()
    }
  })

  test("disposes the active slot and RPC event subscriptions", () => {
    const harness = createHarness(async () => ({
      team: null,
      members: [],
      tasks: { pending: 0, done: 0 },
    }))
    harness.dispose()
    expect(harness.registrations[0]?.disposed).toBe(true)
    expect(harness.unsubscribedEvents).toContain("member")
    expect(harness.unsubscribedEvents).toContain("board")
    expect(harness.unsubscribedEvents).toContain("state")
    expect(harness.unsubscribedEvents).toContain("view")
  })

  test("scrolls through all board messages, wraps full text, opens board panel, and navigates into any agent directly via router", async () => {
    const navigated: string[] = []
    const openedPanels: string[] = []
    const board = Array.from({ length: 12 }, (_, idx) => ({
      seq: idx + 1,
      from: idx % 2 === 0 ? "lead" : "dev",
      to: idx % 2 === 0 ? "dev" : "lead",
      preview: `msg-${idx + 1}`,
      content: idx === 11
        ? "msg-12 full multi-line board content that should wrap cleanly without truncation"
        : `msg-${idx + 1}`,
      time: 1000 + idx,
    }))

    const registrations: Registration[] = []
    const renderer = {
      on: () => {},
      off: () => {},
    }
    const context = {
      client: {
        rpc: () => ({
          teamContext: async () => ({
            team: "alpha",
            teamStatus: "archived" as const,
            leadSessionID: "lead-session",
            members: [
              { name: "dev", status: "shutdown", sessionID: "ses-dev" },
              { name: "qa", status: "error", sessionID: "ses-qa" },
            ],
            tasks: { pending: 0, done: 2 },
            board,
          }),
          events: { on: () => () => {} },
        }),
      },
      location: { directory: "/project" },
      data: { location: { default: () => ({ directory: "/project" }) } },
      theme: {
        text: {
          base: RGBA.fromHex("#ffffff"),
          muted: RGBA.fromHex("#888888"),
          feedback: {
            info: { base: RGBA.fromHex("#60a5fa") },
            success: { base: RGBA.fromHex("#44bb66") },
            warning: { base: RGBA.fromHex("#ffaa33") },
            error: { base: RGBA.fromHex("#ee4444") },
          },
        },
      },
      ui: {
        // Even when tabs.enabled() & tabs.focus() both return true, navigateToSession MUST call router.navigate!
        tabs: {
          enabled: () => true,
          focus: () => true,
        },
        panel: {
          open: (name: string) => {
            openedPanels.push(name)
            return true
          },
        },
        router: {
          navigate: async (route: { sessionID: string }) => {
            navigated.push(route.sessionID)
          },
        },
        slot: (claim: SlotClaim) => {
          const registration = { claim, disposed: false }
          registrations.push(registration)
          return () => {
            registration.disposed = true
          }
        },
      },
      renderer,
    } as unknown as TuiContext

    const latestSidebar = () => registrations.filter((r) => r.claim.append === "sidebar.content").at(-1)!
    const latestBoardPanel = () => registrations.filter((r) => r.claim.append === "session.panel").at(-1)!

    const dispose = tui.setup(context) as () => void
    let root: RendererSetup | undefined
    try {
      const first = await testRender(() => latestSidebar().claim.render({ sessionID: "ses-dev" }), { width: 45, height: 30 })
      await nextTurn()
      first.renderer.destroy()

      root = await testRender(() => latestSidebar().claim.render({ sessionID: "ses-dev" }), { width: 45, height: 30 })
      await root.flush()
      const frame = root.captureCharFrame()
      expect(frame).toContain("(archived)")
      expect(frame).toContain("← lead")
      expect(frame).toContain("Board (5-12/12)")
      expect(frame).toContain("[full]")
      // Sidebar stays compact single-line; full content is shown in SwarmBoardPanel
      expect(frame).toContain("#12 dev→lead: msg-12")
      expect(frame).not.toContain("without truncation")
      expect(frame).not.toContain("#1 lead→dev: msg-1")

      // Click `[full]` -> opens `board` panel
      const lines = frame.split("\n")
      const boardHeaderRow = lines.findIndex((l) => l.includes("Board (5-12/12)"))
      const fullCol = lines[boardHeaderRow]!.indexOf("[full]")
      expect(fullCol).toBeGreaterThanOrEqual(0)
      await root.mockMouse.click(fullCol + 1, boardHeaderRow)
      expect(openedPanels).toContain("board")

      // Click `▲` to scroll up
      const upCol = lines[boardHeaderRow]!.indexOf("▲")
      expect(upCol).toBeGreaterThanOrEqual(0)
      await root.mockMouse.click(upCol, boardHeaderRow)
      await root.flush()

      root.renderer.destroy()
      root = await testRender(() => latestSidebar().claim.render({ sessionID: "ses-dev" }), { width: 45, height: 30 })
      await root.flush()
      const scrolledFrame = root.captureCharFrame()
      expect(scrolledFrame).toContain("Board (4-11/12)")
      expect(scrolledFrame).toContain("#4 dev→lead: msg-4")

      // Click `qa` (error status) row -> calls router.navigate directly (never trapped by tabs.focus)
      const qaRow = scrolledFrame.split("\n").findIndex((l) => l.includes("qa"))
      expect(qaRow).toBeGreaterThanOrEqual(0)
      await root.mockMouse.click(2, qaRow)
      expect(navigated).toContain("ses-qa")

      // Click `← lead` -> navigates to lead-session
      const leadRow = scrolledFrame.split("\n").findIndex((l) => l.includes("← lead"))
      expect(leadRow).toBeGreaterThanOrEqual(0)
      await root.mockMouse.click(2, leadRow)
      expect(navigated).toContain("lead-session")

      // Mouse wheel scroll down on Board returns to bottom (5-12/12)
      await root.mockMouse.scroll(5, boardHeaderRow + 1, "down")
      await root.flush()
      root.renderer.destroy()
      root = await testRender(() => latestSidebar().claim.render({ sessionID: "ses-dev" }), { width: 45, height: 30 })
      await root.flush()
      expect(root.captureCharFrame()).toContain("Board (5-12/12)")

      // Render full SwarmBoardPanel in `session.panel` slot
      root.renderer.destroy()
      root = await testRender(
        () => (latestBoardPanel().claim.render as (p: unknown) => JSX.Element)({ name: "board", sessionID: "ses-dev" }),
        { width: 80, height: 24 },
      )
      await root.flush()
      const panelFrame = root.captureCharFrame()
      expect(panelFrame).toContain("Swarm Board — alpha (archived) (12)")
      expect(panelFrame.replace(/[█▄▀\s]+/g, " ")).toContain("msg-12 full multi-line board content that should wrap cleanly without truncation")
    } finally {
      root?.renderer.destroy()
      dispose()
      expect(latestBoardPanel().disposed).toBe(true)
    }
  })

  test("SwarmBoardPanel keeps [full]/[split] and [close] clickable at half width, updates live, and falls back to ui.panel", async () => {
    const registrations: Registration[] = []
    const eventHandlers = new Map<string, Array<() => void>>()
    const openedPanels: Array<{ name: string; options?: unknown }> = []
    let closePanelCalls = 0
    let boardItems = Array.from({ length: 15 }, (_, idx) => ({
      seq: idx + 1,
      from: "hunter",
      to: "lead",
      preview: `Finding ${idx + 1}`,
      content: `Long message body for finding ${idx + 1} with lots of text that wraps across multiple lines in the panel`,
      time: 1_700_000_000_000 + idx * 1000,
    }))

    const renderer = {
      on: () => {},
      off: () => {},
    }

    const context = {
      client: {
        rpc: () => ({
          teamContext: async () => ({
            team: "auth-security-audit-swarm",
            teamStatus: "active" as const,
            leadSessionID: "lead-session",
            members: [{ name: "hunter", status: "ready", sessionID: "ses-hunter" }],
            tasks: { pending: 1, done: 2 },
            board: boardItems,
          }),
          events: {
            on: (name: string, handler: () => void) => {
              const handlers = eventHandlers.get(name) ?? []
              handlers.push(handler)
              eventHandlers.set(name, handlers)
              return () => {}
            },
          },
        }),
      },
      location: { directory: "/project" },
      data: {
        location: { default: () => ({ directory: "/project" }) },
        session: { sync: async () => {} },
      },
      theme: {
        text: {
          base: RGBA.fromHex("#ffffff"),
          muted: RGBA.fromHex("#888888"),
          feedback: {
            info: { base: RGBA.fromHex("#60a5fa") },
            success: { base: RGBA.fromHex("#44bb66") },
            warning: { base: RGBA.fromHex("#ffaa33") },
            error: { base: RGBA.fromHex("#ee4444") },
          },
        },
      },
      ui: {
        panel: {
          open: (name: string, options?: unknown) => {
            openedPanels.push({ name, options })
            return true
          },
          close: () => {
            closePanelCalls += 1
          },
        },
        router: { navigate: async () => {} },
        slot: (claim: SlotClaim) => {
          const registration = { claim, disposed: false }
          registrations.push(registration)
          return () => {
            registration.disposed = true
          }
        },
      },
      renderer,
    } as unknown as TuiContext

    const latestSidebar = () => registrations.filter((r) => r.claim.append === "sidebar.content").at(-1)!
    const latestBoardPanel = () => registrations.filter((r) => r.claim.append === "session.panel").at(-1)!

    const dispose = tui.setup(context) as () => void
    let root: RendererSetup | undefined
    try {
      // Prime activeSessionID + initial snapshot
      const sidebar = await testRender(() => latestSidebar().claim.render({ sessionID: "ses-lead" }), { width: 32, height: 18 })
      await nextTurn()
      sidebar.renderer.destroy()

      let panelCloseCalls = 0
      let panelFullscreenCalls = 0
      root = await testRender(
        () =>
          (latestBoardPanel().claim.render as (p: unknown) => JSX.Element)({
            name: "board",
            sessionID: "ses-lead",
            width: 42,
            presentation: "panel",
            focused: true,
            focus: () => {},
            close: () => {
              panelCloseCalls += 1
            },
            toggleFullscreen: () => {
              panelFullscreenCalls += 1
            },
          }),
        { width: 42, height: 18 },
      )
      await root.flush()

      const frame = root.captureCharFrame()
      const lines = frame.split("\n")
      const row0 = lines[0] ?? ""
      const row1 = lines[1] ?? ""
      expect(row0).toContain("[full]")
      expect(row0).toContain("[close]")
      expect(row1).not.toContain("full")
      expect(row1).not.toContain("close")

      const fullCol = row0.indexOf("[full]")
      const closeCol = row0.indexOf("[close]")
      await root.mockMouse.click(fullCol + 1, 0)
      await root.mockMouse.click(closeCol + 1, 0)
      expect(panelFullscreenCalls).toBe(1)
      expect(panelCloseCalls).toBe(1)

      // Live update via RPC "board" event re-registers session.panel with new message #16
      const panelCountBefore = registrations.filter((r) => r.claim.append === "session.panel").length
      boardItems = [
        ...boardItems,
        {
          seq: 16,
          from: "verifier",
          to: "lead",
          preview: "Finding 16",
          content: "Live update #16 verified",
          time: 1_700_000_020_000,
        },
      ]
      eventHandlers.get("board")?.forEach((fn) => fn())
      await nextTurn()
      expect(registrations.filter((r) => r.claim.append === "session.panel").length).toBeGreaterThan(panelCountBefore)
      root.renderer.destroy()
      root = await testRender(
        () =>
          (latestBoardPanel().claim.render as (p: unknown) => JSX.Element)({
            name: "board",
            sessionID: "ses-lead",
            width: 42,
            presentation: "panel",
            focused: true,
            focus: () => {},
            close: () => {},
            toggleFullscreen: () => {},
          }),
        { width: 42, height: 18 },
      )
      await root.flush()
      expect(root.captureCharFrame()).toContain("Live update #16 verified")

      // Fullscreen mode shows [split] on row 0 and toggles via click
      root.renderer.destroy()
      let splitCalls = 0
      root = await testRender(
        () =>
          (latestBoardPanel().claim.render as (p: unknown) => JSX.Element)({
            name: "board",
            sessionID: "ses-lead",
            width: 80,
            presentation: "fullscreen",
            focused: true,
            focus: () => {},
            close: () => {},
            toggleFullscreen: () => {
              splitCalls += 1
            },
          }),
        { width: 80, height: 24 },
      )
      await root.flush()
      const fsRow0 = root.captureCharFrame().split("\n")[0] ?? ""
      expect(fsRow0).toContain("[split]")
      expect(fsRow0).toContain("[close]")
      const splitCol = fsRow0.indexOf("[split]")
      await root.mockMouse.click(splitCol + 1, 0)
      expect(splitCalls).toBe(1)

      // Fallback when panel.close / panel.toggleFullscreen are absent
      root.renderer.destroy()
      root = await testRender(
        () =>
          (latestBoardPanel().claim.render as (p: unknown) => JSX.Element)({
            name: "board",
            sessionID: "ses-lead",
            width: 42,
            presentation: "panel",
          }),
        { width: 42, height: 18 },
      )
      await root.flush()
      const fbRow0 = root.captureCharFrame().split("\n")[0] ?? ""
      await root.mockMouse.click(fbRow0.indexOf("[full]") + 1, 0)
      await root.mockMouse.click(fbRow0.indexOf("[close]") + 1, 0)
      expect(openedPanels).toEqual([{ name: "board", options: { presentation: "fullscreen" } }])
      expect(closePanelCalls).toBe(1)
    } finally {
      root?.renderer.destroy()
      dispose()
    }
  })
})
