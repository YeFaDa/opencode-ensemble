/** @jsxImportSource @opentui/solid */
import "@opentui/solid"
import { RGBA, TextAttributes } from "@opentui/core"
import type {
  CliRenderer,
  TextNodeRenderable,
} from "@opentui/core"
import { onCleanup, onMount } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { EnsembleRpc } from "./rpc"
import {
  formatBoardLine,
  getLayoutWidth,
  isPrimaryLinkActivation,
  type LayoutMeasureNode,
  type SidebarBoardEntry,
} from "./tui-view"

const DASHBOARD_URL = "http://localhost:4747/"

/** Team context shape from the server bridge. */
interface TeamContextData {
  team: string | null
  members: Array<{ name: string; status: string; sessionID?: string }>
  tasks: { pending: number; done: number }
  board?: SidebarBoardEntry[]
}

interface SidebarSnapshot {
  context: TeamContextData | null
  unavailable: boolean
}

type RpcClient = {
  teamContext(
    input: { sessionID: string },
    options?: { location?: unknown },
  ): Promise<TeamContextData>
  events: {
    on(name: "member" | "board" | "view", handler: (event: { data: unknown }) => void): () => void
  }
}

interface SidebarTheme {
  text: {
    base: RGBA
    muted: RGBA
    feedback: {
      info: { base: RGBA }
      success: { base: RGBA }
      warning: { base: RGBA }
      error: { base: RGBA }
    }
  }
}

/** Open the Ensemble dashboard in the user's default browser. */
function openDashboard(): void {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open"
  const args =
    process.platform === "win32"
      ? ["/c", "start", "", DASHBOARD_URL]
      : [DASHBOARD_URL]
  const child = spawn(command, args, { detached: true, stdio: "ignore" })
  child.on("error", (error) =>
    console.error("Unable to open Ensemble dashboard:", error),
  )
  child.unref()
}

function statusColor(status: string, theme: SidebarTheme): RGBA {
  switch (status) {
    case "busy":
      return theme.text.feedback.info.base
    case "shutdown_requested":
      return theme.text.feedback.warning.base
    case "error":
      return theme.text.feedback.error.base
    case "ready":
    case "shutdown":
    default:
      return theme.text.muted
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "busy":
      return "working"
    case "ready":
      return "idle"
    case "shutdown_requested":
      return "stopping"
    case "shutdown":
      return "done"
    default:
      return status
  }
}

function sameSnapshot(
  left: SidebarSnapshot | undefined,
  right: SidebarSnapshot,
): boolean {
  if (!left || left.unavailable !== right.unavailable) return false
  if (left.unavailable || right.unavailable) return left.unavailable === right.unavailable
  const previous = left.context
  const next = right.context
  if (!previous || !next) return previous === next
  const prevBoard = previous.board ?? []
  const nextBoard = next.board ?? []
  return (
    previous.team === next.team &&
    previous.tasks.done === next.tasks.done &&
    previous.tasks.pending === next.tasks.pending &&
    previous.members.length === next.members.length &&
    previous.members.every(
      (member, index) =>
        member.name === next.members[index]?.name &&
        member.status === next.members[index]?.status &&
        member.sessionID === next.members[index]?.sessionID,
    ) &&
    prevBoard.length === nextBoard.length &&
    prevBoard.every(
      (entry, index) =>
        entry.seq === nextBoard[index]?.seq &&
        entry.preview === nextBoard[index]?.preview,
    )
  )
}

/** Render the sidebar from a snapshot, without async reactive dependencies. */
function TeamSidebar(props: {
  snapshot: SidebarSnapshot | undefined
  barWidth: number
  sidebarWidth: number | undefined
  onBarWidthMeasured: (width: number, sidebarWidth: number) => void
  onSelectSession: (sessionID: string) => void
  theme: SidebarTheme
  renderer: CliRenderer
}) {
  let sidebarBox: LayoutMeasureNode | undefined
  let teamLink: TextNodeRenderable | undefined
  const context = () => props.snapshot?.context
  const team = () => context()?.team
  const boardEntries = () => (context()?.board ?? []).slice(-5)
  const totalTasks = () => {
    const tasks = context()?.tasks
    return (tasks?.done ?? 0) + (tasks?.pending ?? 0)
  }
  const completedBars = () => {
    const total = totalTasks()
    if (total === 0) return 0
    return Math.min(
      props.barWidth,
      Math.round(((context()?.tasks.done ?? 0) / total) * props.barWidth),
    )
  }

  const measureBar = () => {
    const width = getLayoutWidth(sidebarBox)
    if (!width || !Number.isFinite(width)) return
    const floored = Math.floor(width)
    const labelWidth = "tasks ".length
    const countWidth = `${context()?.tasks.done ?? 0}/${totalTasks()}`.length
    const next = Math.max(1, floored - labelWidth - countWidth - 1)
    if (next !== props.barWidth || floored !== props.sidebarWidth) {
      props.onBarWidthMeasured(next, floored)
    }
  }

  const setTeamLinkHover = (hovered: boolean) => {
    if (!teamLink) return
    teamLink.attributes = hovered
      ? TextAttributes.UNDERLINE
      : TextAttributes.NONE
  }

  onMount(() => {
    props.renderer.on("frame", measureBar)
    props.renderer.on("resize", measureBar)
    measureBar()
    onCleanup(() => {
      props.renderer.off("frame", measureBar)
      props.renderer.off("resize", measureBar)
    })
  })

  return (
    <box
      ref={(node) => (sidebarBox = node)}
      onSizeChange={measureBar}
      flexDirection="column"
      width="100%"
      flexGrow={1}
      minWidth={0}
    >
      <box
        flexDirection="row"
        justifyContent="space-between"
        width="100%"
        alignItems="center"
      >
        <text attributes={TextAttributes.BOLD}>Ensemble</text>
        <text
          fg={props.theme.text.muted}
          onMouseUp={(event: { button: number; isDragging?: boolean }) => {
            if (team() && isPrimaryLinkActivation(event)) {
              openDashboard()
            }
          }}
          onMouseOver={() => setTeamLinkHover(true)}
          onMouseOut={() => setTeamLinkHover(false)}
          attributes={TextAttributes.NONE}
        >
          {props.snapshot?.unavailable
            ? "unavailable"
            : team()
              ? (
                  <a
                    ref={(node) => (teamLink = node)}
                    href={DASHBOARD_URL}
                  >
                    {team()}
                  </a>
                )
              : "no active team"}
        </text>
      </box>
      {(context()?.members ?? []).map((member) => (
        <box
          flexDirection="row"
          justifyContent="space-between"
          width="100%"
          alignItems="center"
          onMouseUp={(event: { button: number; isDragging?: boolean }) => {
            if (member.sessionID && isPrimaryLinkActivation(event)) {
              props.onSelectSession(member.sessionID)
            }
          }}
        >
          <box flexDirection="row" alignItems="center">
            <text fg={statusColor(member.status, props.theme)}>●</text>
            <text fg={member.status === "ready" ? props.theme.text.muted : props.theme.text.base}>
              {" "}{member.name}
            </text>
          </box>
          <text fg={props.theme.text.muted}>
            {statusLabel(member.status)}
          </text>
        </box>
      ))}
      {team() ? (
        <text
          width="100%"
          wrapMode="none"
        >
          <span style={{ fg: props.theme.text.muted }}>tasks </span>
          <span style={{ fg: props.theme.text.feedback.success.base }}>
            {"━".repeat(completedBars())}
          </span>
          <span style={{ fg: props.theme.text.muted }}>
            {"─".repeat(Math.max(0, props.barWidth - completedBars()))}
          </span>
          <span style={{ fg: props.theme.text.muted }}>
            {" "}
            {context()?.tasks.done ?? 0}/{totalTasks()}
          </span>
        </text>
      ) : null}
      {boardEntries().length > 0 ? (
        <box flexDirection="column" width="100%">
          <text fg={props.theme.text.muted} attributes={TextAttributes.BOLD}>
            Board
          </text>
          {boardEntries().map((entry) => (
            <text fg={props.theme.text.muted} width="100%" wrapMode="none">
              {formatBoardLine(entry, props.sidebarWidth)}
            </text>
          ))}
        </box>
      ) : null}
      {props.snapshot?.unavailable ? (
        <text fg={props.theme.text.feedback.error.base}>
          Team status unavailable
        </text>
      ) : null}
    </box>
  )
}

/**
 * Terminal companion for opencode-ensemble (issue #36).
 *
 * The sidebar shows live member status, task progress, and the live Swarm Board.
 * Clicking a member row or calling team_view(navigate: true) switches to that
 * teammate's session.
 */
export default Plugin.define({
  id: "ensemble.tui",
  setup(context) {
    const rpc = context.client.rpc(EnsembleRpc) as unknown as RpcClient
    const location = (context as unknown as { location?: unknown; data: { location: { default(): unknown } } }).location
      ?? (context as unknown as { data: { location: { default(): unknown } } }).data.location.default()
    const snapshots = new Map<string, SidebarSnapshot>()
    const barWidths = new Map<string, number>()
    const sidebarWidths = new Map<string, number>()
    const inFlight = new Set<string>()
    const queuedRefresh = new Set<string>()
    let activeSessionID: string | undefined
    let disposed = false
    let offSidebar: (() => void) | undefined

    const navigateToSession = (sessionID: string): void => {
      if (context.ui.tabs.enabled()) {
        void context.ui.tabs.focus(sessionID)
      } else {
        void context.ui.router.navigate({
          type: "session",
          sessionID,
        })
      }
    }

    async function refreshSession(sessionID: string) {
      if (disposed) return
      if (inFlight.has(sessionID)) {
        queuedRefresh.add(sessionID)
        return
      }
      inFlight.add(sessionID)
      let changed = false
      try {
        const result = await rpc.teamContext(
          { sessionID },
          { location },
        )
        if (disposed) return
        const snapshot = { context: result, unavailable: false }
        changed = !sameSnapshot(snapshots.get(sessionID), snapshot)
        snapshots.set(sessionID, snapshot)
      } catch {
        if (disposed) return
        const snapshot = { context: null, unavailable: true }
        changed = !sameSnapshot(snapshots.get(sessionID), snapshot)
        snapshots.set(sessionID, snapshot)
      } finally {
        inFlight.delete(sessionID)
        if (changed && activeSessionID === sessionID && !disposed) {
          registerSidebar()
        }
        if (queuedRefresh.delete(sessionID)) void refreshSession(sessionID)
      }
    }

    function registerSidebar() {
      offSidebar?.()
      offSidebar = context.ui.slot({
        append: "sidebar.content",
        render: (panel: { sessionID?: string }) => {
          const sessionID = panel.sessionID ?? ""
          activeSessionID = sessionID
          if (
            sessionID &&
            !snapshots.has(sessionID) &&
            !inFlight.has(sessionID)
          ) {
            void refreshSession(sessionID)
          }
          return (
            <TeamSidebar
              snapshot={snapshots.get(sessionID)}
              barWidth={barWidths.get(sessionID) ?? 1}
              sidebarWidth={sidebarWidths.get(sessionID)}
              onBarWidthMeasured={(width, measuredSidebarWidth) => {
                const prevBar = barWidths.get(sessionID) ?? 1
                const prevSidebar = sidebarWidths.get(sessionID)
                if (prevBar === width && prevSidebar === measuredSidebarWidth) return
                barWidths.set(sessionID, width)
                sidebarWidths.set(sessionID, measuredSidebarWidth)
                if (activeSessionID === sessionID && !disposed) {
                  registerSidebar()
                }
              }}
              onSelectSession={navigateToSession}
              theme={context.theme as unknown as SidebarTheme}
              renderer={context.renderer as unknown as CliRenderer}
            />
          )
        },
      })
    }

    const refreshActiveSession = () => {
      const sessionID = activeSessionID
      if (!sessionID || disposed) return
      void refreshSession(sessionID)
    }

    const offView = rpc.events.on("view", (event) => {
      const data = event.data as unknown as { sessionID?: string }
      if (!data.sessionID) return
      navigateToSession(data.sessionID)
    })

    const offMember = rpc.events.on("member", refreshActiveSession)
    const offBoard = rpc.events.on("board", refreshActiveSession)
    const timer = setInterval(refreshActiveSession, 10_000)
    registerSidebar()

    return () => {
      disposed = true
      clearInterval(timer)
      offView()
      offMember()
      offBoard()
      offSidebar?.()
    }
  },
})
