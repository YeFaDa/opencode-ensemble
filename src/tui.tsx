/** @jsxImportSource @opentui/solid */
import "@opentui/solid"
import { RGBA, TextAttributes } from "@opentui/core"
import type {
  CliRenderer,
  TextNodeRenderable,
  TextRenderable,
} from "@opentui/core"
import { createSignal, onCleanup, onMount } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { EnsembleRpc } from "./rpc"
import {
  BOARD_WINDOW_SIZE,
  clampBoardScrollOffset,
  displayWidth,
  formatBoardLine,
  formatBoardTime,
  getLayoutWidth,
  isPrimaryLinkActivation,
  orderMembersHierarchy,
  sliceBoardWindow,
  truncateDisplayWidth,
  type LayoutMeasureNode,
  type SidebarBoardEntry,
  type SidebarMember,
} from "./tui-view"

const DEFAULT_DASHBOARD_URL = "http://localhost:4747/"

/** Team context shape from the server bridge. */
interface TeamContextData {
  team: string | null
  teamStatus?: "active" | "archived"
  leadSessionID?: string
  dashboardUrl?: string | null
  playbookVersion?: number | null
  members: SidebarMember[]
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
    on(name: "member" | "board" | "state" | "view", handler: (event: { data: unknown }) => void): () => void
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
function openDashboard(url: string): void {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open"
  const args =
    process.platform === "win32"
      ? ["/c", "start", "", url]
      : [url]
  const child = spawn(command, args, { detached: true, stdio: "ignore" })
  child.on("error", (error) =>
    console.error("Unable to open Ensemble dashboard:", error),
  )
  child.unref()
}

function statusColor(member: SidebarMember, theme: SidebarTheme): RGBA {
  if (member.planApproval === "pending" || member.isRetrying || (member.status === "busy" && member.nudged)) {
    return theme.text.feedback.warning.base
  }
  switch (member.status) {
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

function statusLabel(member: SidebarMember): string {
  if (member.planApproval === "pending") return "plan!"
  if (member.isRetrying) {
    if (member.retryUntil && member.retryUntil > Date.now()) {
      const secs = Math.max(1, Math.round((member.retryUntil - Date.now()) / 1000))
      return `retry ~${secs}s`
    }
    return "retry"
  }
  if (member.status === "busy" && member.nudged) return "stalled?"
  switch (member.status) {
    case "busy":
      return "working"
    case "ready":
      return "idle"
    case "shutdown_requested":
      return "stopping"
    case "shutdown":
      return "done"
    default:
      return member.status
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
    previous.teamStatus === next.teamStatus &&
    previous.leadSessionID === next.leadSessionID &&
    previous.dashboardUrl === next.dashboardUrl &&
    previous.playbookVersion === next.playbookVersion &&
    previous.tasks.done === next.tasks.done &&
    previous.tasks.pending === next.tasks.pending &&
    previous.members.length === next.members.length &&
    previous.members.every(
      (member, index) =>
        member.name === next.members[index]?.name &&
        member.status === next.members[index]?.status &&
        member.sessionID === next.members[index]?.sessionID &&
        member.parentMember === next.members[index]?.parentMember &&
        member.planApproval === next.members[index]?.planApproval &&
        member.isRetrying === next.members[index]?.isRetrying &&
        member.nudged === next.members[index]?.nudged,
    ) &&
    prevBoard.length === nextBoard.length &&
    prevBoard.every(
      (entry, index) =>
        entry.seq === nextBoard[index]?.seq &&
        entry.preview === nextBoard[index]?.preview &&
        entry.content === nextBoard[index]?.content,
    )
  )
}

/** Render the sidebar from a snapshot, without async reactive dependencies. */
function TeamSidebar(props: {
  snapshot: SidebarSnapshot | undefined
  activeSessionID: string
  barWidth: number
  sidebarWidth: number | undefined
  boardOffset: number
  boardPinnedToBottom: boolean
  onScrollBoard: (delta: number) => void
  onOpenBoardPanel: () => void
  onBarWidthMeasured: (width: number, sidebarWidth: number) => void
  onSelectSession: (sessionID: string) => void
  onSelectAgentDialog?: (contextData: TeamContextData) => void
  keymap?: {
    layer?: (input: () => {
      mode?: string
      enabled?: boolean | (() => boolean)
      commands?: ReadonlyArray<{
        id?: string
        title?: string
        description?: string
        group?: string
        palette?: true
        slash?: { name: string }
        run: () => void
      }>
    }) => void
  }
  theme: SidebarTheme
  renderer: CliRenderer
}) {
  let sidebarBox: LayoutMeasureNode | undefined
  let teamLink: TextNodeRenderable | undefined
  let leadBackText: TextRenderable | undefined
  let scrollUpText: TextRenderable | undefined
  let scrollDownText: TextRenderable | undefined
  let fullBoardText: TextRenderable | undefined
  const context = () => props.snapshot?.context
  const team = () => context()?.team
  const teamLabel = () => {
    const name = team()
    if (!name) return undefined
    return context()?.teamStatus === "archived" ? `${name} (archived)` : name
  }
  const dashboardUrl = () => {
    const raw = context()?.dashboardUrl
    return raw === undefined ? DEFAULT_DASHBOARD_URL : raw
  }
  const allBoardEntries = () => context()?.board ?? []
  const boardWindow = () =>
    sliceBoardWindow(
      allBoardEntries(),
      BOARD_WINDOW_SIZE,
      props.boardOffset,
      props.boardPinnedToBottom,
    )
  const orderedMembers = () => orderMembersHierarchy(context()?.members ?? [])
  const showBackToLead = () => {
    const leadId = context()?.leadSessionID
    return Boolean(team() && leadId && props.activeSessionID && leadId !== props.activeSessionID)
  }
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
    if (typeof props.keymap?.layer === "function") {
      props.keymap.layer(() => {
        const ctxData = context()
        return {
          mode: "base",
          enabled: Boolean(ctxData?.team),
          commands: [
            {
              id: "ensemble.switch-agent",
              title: "Ensemble: Switch to agent",
              description: "Jump to any teammate or lead session (active, idle, shutdown, or archived)",
              group: "Ensemble",
              palette: true,
              slash: { name: "team-agent" },
              run: () => {
                if (ctxData) props.onSelectAgentDialog?.(ctxData)
              },
            },
            {
              id: "ensemble.open-board",
              title: "Ensemble: Toggle Swarm Board",
              description: "Open or close the full scrollable Swarm Board panel",
              group: "Ensemble",
              palette: true,
              slash: { name: "team-board" },
              run: () => {
                props.onOpenBoardPanel()
              },
            },
          ],
        }
      })
    }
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
          selectable={false}
          onMouseUp={(event: { button: number; isDragging?: boolean }) => {
            const url = dashboardUrl()
            if (team() && url && isPrimaryLinkActivation(event)) {
              openDashboard(url)
            }
          }}
          onMouseOver={() => setTeamLinkHover(true)}
          onMouseOut={() => setTeamLinkHover(false)}
          attributes={TextAttributes.NONE}
        >
          {props.snapshot?.unavailable
            ? "unavailable"
            : teamLabel()
              ? dashboardUrl()
                ? (
                    <a
                      ref={(node) => (teamLink = node)}
                      href={dashboardUrl()!}
                    >
                      {teamLabel()}
                    </a>
                  )
                : teamLabel()
              : "no active team"}
        </text>
      </box>
      {showBackToLead() ? (
        <text
          ref={(node) => (leadBackText = node as unknown as TextRenderable)}
          fg={props.theme.text.feedback.info.base}
          selectable={false}
          onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
            if (event.button === 0) event.stopPropagation?.()
          }}
          onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
            const leadId = context()?.leadSessionID
            if (leadId && isPrimaryLinkActivation(event)) {
              event.stopPropagation?.()
              props.onSelectSession(leadId)
            }
          }}
          onMouseOver={() => {
            if (leadBackText) leadBackText.attributes = TextAttributes.UNDERLINE
          }}
          onMouseOut={() => {
            if (leadBackText) leadBackText.attributes = TextAttributes.NONE
          }}
        >
          ← lead
        </text>
      ) : null}
      {orderedMembers().map(({ member, depth }) => {
        let nameText: TextRenderable | undefined
        const isViewing = Boolean(member.sessionID && member.sessionID === props.activeSessionID)
        const prefix = depth === 1 ? (isViewing ? "└▸" : "└ ") : (isViewing ? "▸" : " ")
        const label = statusLabel(member)
        const badgeColor =
          member.planApproval === "pending" || member.isRetrying || (member.status === "busy" && member.nudged)
            ? props.theme.text.feedback.warning.base
            : props.theme.text.muted
        return (
          <box
            flexDirection="row"
            justifyContent="space-between"
            width="100%"
            alignItems="center"
            onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
              if (member.sessionID && event.button === 0) event.stopPropagation?.()
            }}
            onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
              if (member.sessionID && isPrimaryLinkActivation(event)) {
                event.stopPropagation?.()
                props.onSelectSession(member.sessionID)
              }
            }}
            onMouseOver={() => {
              if (nameText && member.sessionID) nameText.attributes = TextAttributes.UNDERLINE
            }}
            onMouseOut={() => {
              if (nameText) nameText.attributes = TextAttributes.NONE
            }}
          >
            <box flexDirection="row" alignItems="center">
              <text fg={statusColor(member, props.theme)} selectable={false}>●</text>
              <text
                ref={(node) => (nameText = node as unknown as TextRenderable)}
                selectable={false}
                fg={
                  isViewing
                    ? props.theme.text.feedback.info.base
                    : member.status === "ready" || member.status === "shutdown"
                      ? props.theme.text.muted
                      : props.theme.text.base
                }
              >
                {prefix}{member.name}
              </text>
            </box>
            <text fg={badgeColor} selectable={false}>
              {label}
            </text>
          </box>
        )
      })}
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
      {team() && context()?.playbookVersion ? (
        <text fg={props.theme.text.muted}>
          playbook v{context()?.playbookVersion}
        </text>
      ) : null}
      {allBoardEntries().length > 0 ? (
        <box
          flexDirection="column"
          width="100%"
          onMouseScroll={(event: { scroll?: { direction?: string; delta?: number } }) => {
            const dir = event.scroll?.direction
            const delta = Math.max(1, event.scroll?.delta ?? 1)
            if (dir === "up") props.onScrollBoard(-delta)
            else if (dir === "down") props.onScrollBoard(delta)
          }}
        >
          <box flexDirection="row" justifyContent="space-between" width="100%" alignItems="center">
            <text fg={props.theme.text.muted} attributes={TextAttributes.BOLD}>
              {allBoardEntries().length > BOARD_WINDOW_SIZE
                ? `Board (${boardWindow().startIndex + 1}-${boardWindow().endIndex}/${allBoardEntries().length})`
                : `Board (${allBoardEntries().length})`}
            </text>
            <box flexDirection="row" alignItems="center">
              <box
                onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
                  if (event.button === 0) event.stopPropagation?.()
                }}
                onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
                  if (isPrimaryLinkActivation(event)) {
                    event.stopPropagation?.()
                    props.onOpenBoardPanel()
                  }
                }}
                onMouseOver={() => {
                  if (fullBoardText) fullBoardText.attributes = TextAttributes.UNDERLINE
                }}
                onMouseOut={() => {
                  if (fullBoardText) fullBoardText.attributes = TextAttributes.NONE
                }}
              >
                <text
                  ref={(node) => (fullBoardText = node as unknown as TextRenderable)}
                  selectable={false}
                  fg={props.theme.text.feedback.info.base}
                >
                  [full]
                </text>
              </box>
              {allBoardEntries().length > BOARD_WINDOW_SIZE ? (
                <box flexDirection="row" alignItems="center">
                  <text fg={props.theme.text.muted} selectable={false}> </text>
                  <box
                    onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
                      if (event.button === 0) event.stopPropagation?.()
                    }}
                    onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
                      if (boardWindow().canScrollUp && isPrimaryLinkActivation(event)) {
                        event.stopPropagation?.()
                        props.onScrollBoard(-1)
                      }
                    }}
                    onMouseOver={() => {
                      if (scrollUpText && boardWindow().canScrollUp) scrollUpText.attributes = TextAttributes.UNDERLINE
                    }}
                    onMouseOut={() => {
                      if (scrollUpText) scrollUpText.attributes = TextAttributes.NONE
                    }}
                  >
                    <text
                      ref={(node) => (scrollUpText = node as unknown as TextRenderable)}
                      selectable={false}
                      fg={boardWindow().canScrollUp ? props.theme.text.base : props.theme.text.muted}
                    >
                      ▲
                    </text>
                  </box>
                  <text fg={props.theme.text.muted} selectable={false}> </text>
                  <box
                    onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
                      if (event.button === 0) event.stopPropagation?.()
                    }}
                    onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
                      if (boardWindow().canScrollDown && isPrimaryLinkActivation(event)) {
                        event.stopPropagation?.()
                        props.onScrollBoard(1)
                      }
                    }}
                    onMouseOver={() => {
                      if (scrollDownText && boardWindow().canScrollDown) scrollDownText.attributes = TextAttributes.UNDERLINE
                    }}
                    onMouseOut={() => {
                      if (scrollDownText) scrollDownText.attributes = TextAttributes.NONE
                    }}
                  >
                    <text
                      ref={(node) => (scrollDownText = node as unknown as TextRenderable)}
                      selectable={false}
                      fg={boardWindow().canScrollDown ? props.theme.text.base : props.theme.text.muted}
                    >
                      ▼
                    </text>
                  </box>
                </box>
              ) : null}
            </box>
          </box>
          {boardWindow().items.map((entry) => (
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

/** Full-width scrollable Swarm Board panel rendered inside `session.panel`. */
function SwarmBoardPanel(props: {
  getSnapshot: () => SidebarSnapshot | undefined
  width?: number
  presentation?: "panel" | "fullscreen"
  onClose: () => void
  onToggleFullscreen: () => void
  theme: SidebarTheme
}) {
  let fullscreenText: TextRenderable | undefined
  let closeText: TextRenderable | undefined
  const ctxData = () => props.getSnapshot()?.context
  const entries = () => ctxData()?.board ?? []
  const teamLabel = () => {
    const name = ctxData()?.team
    if (!name) return "No active team"
    return ctxData()?.teamStatus === "archived" ? `${name} (archived)` : name
  }
  const toggleLabel = () => (props.presentation === "fullscreen" ? "[split]" : "[full]")
  const closeLabel = "[close]"
  const displayTitle = () => {
    const fullTitle = `Swarm Board — ${teamLabel()} (${entries().length})`
    const headerCols = Math.max(10, (props.width ?? 80) - 2)
    const controlsCols = displayWidth(toggleLabel()) + 1 + displayWidth(closeLabel)
    const maxTitleCols = Math.max(8, headerCols - controlsCols - 1)
    return truncateDisplayWidth(fullTitle, maxTitleCols)
  }

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      flexGrow={1}
      minHeight={0}
      minWidth={0}
      paddingLeft={1}
      paddingRight={1}
    >
      <box
        flexDirection="row"
        justifyContent="space-between"
        width="100%"
        height={1}
        flexShrink={0}
        alignItems="center"
        minWidth={0}
      >
        <text
          fg={props.theme.text.base}
          attributes={TextAttributes.BOLD}
          selectable={false}
          wrapMode="none"
          flexShrink={1}
        >
          {displayTitle()}
        </text>
        <box flexDirection="row" alignItems="center" flexShrink={0}>
          <box
            flexShrink={0}
            onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
              if (event.button === 0) event.stopPropagation?.()
            }}
            onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
              if (isPrimaryLinkActivation(event)) {
                event.stopPropagation?.()
                props.onToggleFullscreen()
              }
            }}
            onMouseOver={() => {
              if (fullscreenText) fullscreenText.attributes = TextAttributes.UNDERLINE
            }}
            onMouseOut={() => {
              if (fullscreenText) fullscreenText.attributes = TextAttributes.NONE
            }}
          >
            <text
              ref={(node) => (fullscreenText = node as unknown as TextRenderable)}
              selectable={false}
              wrapMode="none"
              fg={props.theme.text.feedback.info.base}
            >
              {toggleLabel()}
            </text>
          </box>
          <text selectable={false} wrapMode="none" flexShrink={0} fg={props.theme.text.muted}> </text>
          <box
            flexShrink={0}
            onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
              if (event.button === 0) event.stopPropagation?.()
            }}
            onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
              if (isPrimaryLinkActivation(event)) {
                event.stopPropagation?.()
                props.onClose()
              }
            }}
            onMouseOver={() => {
              if (closeText) closeText.attributes = TextAttributes.UNDERLINE
            }}
            onMouseOut={() => {
              if (closeText) closeText.attributes = TextAttributes.NONE
            }}
          >
            <text
              ref={(node) => (closeText = node as unknown as TextRenderable)}
              selectable={false}
              wrapMode="none"
              fg={props.theme.text.muted}
            >
              {closeLabel}
            </text>
          </box>
        </box>
      </box>
      <scrollbox scrollY stickyScroll stickyStart="bottom" flexGrow={1} minHeight={0} width="100%">
        {entries().length === 0 ? (
          <text fg={props.theme.text.muted}>No Swarm Board messages yet.</text>
        ) : (
          entries().map((entry) => (
            <box flexDirection="column" width="100%" marginBottom={1}>
              <text fg={props.theme.text.feedback.info.base} width="100%">
                #{entry.seq}  {entry.from} → {entry.to ?? "all"}  ({formatBoardTime(entry.time)})
              </text>
              <text fg={props.theme.text.base} width="100%" wrapMode="word">
                {(entry.content ?? entry.preview).trim()}
              </text>
            </box>
          ))
        )}
      </scrollbox>
    </box>
  )
}

/**
 * Terminal companion for opencode-ensemble (issue #36).
 *
 * The sidebar shows live member triage status (plan approvals, retries, stalls,
 * helper hierarchy), task progress, active playbook version, and the live Swarm Board.
 * Clicking a member row or `← lead` switches to that session.
 */
export default Plugin.define({
  id: "ensemble.tui",
  setup(context) {
    const rpc = context.client.rpc(EnsembleRpc) as unknown as RpcClient
    const location = (context as unknown as { location?: unknown; data: { location: { default(): unknown } } }).location
      ?? (context as unknown as { data: { location: { default(): unknown } } }).data.location.default()
    const snapshots = new Map<string, SidebarSnapshot>()
    const [snapshotTick, setSnapshotTick] = createSignal(0)
    const barWidths = new Map<string, number>()
    const sidebarWidths = new Map<string, number>()
    const boardScroll = new Map<string, { offset: number; pinnedToBottom: boolean }>()
    const inFlight = new Set<string>()
    const queuedRefresh = new Set<string>()
    let activeSessionID: string | undefined
    let disposed = false
    let offSidebar: (() => void) | undefined
    let offPanel: (() => void) | undefined

    const navigateToSession = (sessionID: string): void => {
      try {
        const dataApi = context.data as unknown as {
          session?: { sync?: (id: string) => Promise<void> }
        }
        void dataApi.session?.sync?.(sessionID)?.catch?.(() => undefined)
        void context.ui.router.navigate({
          type: "session",
          sessionID,
        })
      } catch (err) {
        const toastApi = (context.ui as unknown as {
          toast?: { show?: (opts: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error" }) => void }
        }).toast
        toastApi?.show?.({
          title: "Ensemble",
          message: `Unable to open session: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        })
      }
    }

    const openBoardPanel = (presentation?: "panel" | "fullscreen"): void => {
      const panelApi = (context.ui as unknown as {
        panel?: { open?: (name: string, options?: { presentation?: "panel" | "fullscreen" }) => boolean }
      }).panel
      panelApi?.open?.("board", presentation ? { presentation } : undefined)
    }

    const closeBoardPanel = (): void => {
      const panelApi = (context.ui as unknown as {
        panel?: { close?: () => void }
      }).panel
      panelApi?.close?.()
    }

    const toggleBoardPanel = (): void => {
      const panelApi = (context.ui as unknown as {
        panel?: { current?: () => { name?: string } | undefined }
      }).panel
      if (panelApi?.current?.()?.name === "board") {
        closeBoardPanel()
        return
      }
      openBoardPanel()
    }

    const openAgentPicker = async (data: TeamContextData): Promise<void> => {
      const dialogApi = (context.ui as unknown as {
        dialog?: {
          select?: <T>(opts: {
            title: string
            placeholder?: string
            options: ReadonlyArray<{ title: string; value: T; description?: string }>
          }) => Promise<T | undefined>
        }
      }).dialog
      if (!dialogApi?.select) return
      const options: Array<{ title: string; value: string; description?: string }> = []
      if (data.leadSessionID) {
        options.push({ title: "lead", value: data.leadSessionID, description: "Team lead session" })
      }
      for (const m of data.members) {
        if (!m.sessionID) continue
        options.push({
          title: m.name,
          value: m.sessionID,
          description: `${statusLabel(m)}${m.parentMember ? ` (helper of ${m.parentMember})` : ""}`,
        })
      }
      if (options.length === 0) return
      const chosen = await dialogApi.select({
        title: `Switch to agent (${data.team ?? "team"})`,
        placeholder: "Filter agents...",
        options,
      })
      if (chosen) navigateToSession(chosen)
    }

    const scrollBoard = (sessionID: string, delta: number): void => {
      const total = snapshots.get(sessionID)?.context?.board?.length ?? 0
      if (total <= BOARD_WINDOW_SIZE) return
      const current = boardScroll.get(sessionID) ?? { offset: 0, pinnedToBottom: true }
      const win = sliceBoardWindow(
        snapshots.get(sessionID)?.context?.board ?? [],
        BOARD_WINDOW_SIZE,
        current.offset,
        current.pinnedToBottom,
      )
      const nextOffset = clampBoardScrollOffset(total, BOARD_WINDOW_SIZE, win.offset + delta)
      const pinnedToBottom = nextOffset >= win.maxOffset
      if (nextOffset === win.offset && pinnedToBottom === current.pinnedToBottom) return
      boardScroll.set(sessionID, { offset: nextOffset, pinnedToBottom })
      if (activeSessionID === sessionID && !disposed) {
        registerSidebar()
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
        if (changed) {
          setSnapshotTick((tick) => tick + 1)
          if (activeSessionID === sessionID && !disposed) {
            registerSidebar()
            registerBoardPanel()
          }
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
          const scrollState = boardScroll.get(sessionID) ?? { offset: 0, pinnedToBottom: true }
          return (
            <TeamSidebar
              snapshot={snapshots.get(sessionID)}
              activeSessionID={sessionID}
              barWidth={barWidths.get(sessionID) ?? 1}
              sidebarWidth={sidebarWidths.get(sessionID)}
              boardOffset={scrollState.offset}
              boardPinnedToBottom={scrollState.pinnedToBottom}
              onScrollBoard={(delta) => scrollBoard(sessionID, delta)}
              onOpenBoardPanel={toggleBoardPanel}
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
              onSelectAgentDialog={(data) => {
                void openAgentPicker(data)
              }}
              keymap={context.keymap}
              theme={context.theme as unknown as SidebarTheme}
              renderer={context.renderer as unknown as CliRenderer}
            />
          )
        },
      })
    }

    function registerBoardPanel() {
      offPanel?.()
      offPanel = context.ui.slot({
        append: "session.panel",
        render: (panel: {
          name?: string
          sessionID?: string
          width?: number
          presentation?: "panel" | "fullscreen"
          close?: () => void
          toggleFullscreen?: () => void
        }) => {
          if (panel.name !== "board") return null
          const sessionID = panel.sessionID ?? ""
          if (sessionID && !snapshots.has(sessionID) && !inFlight.has(sessionID)) {
            void refreshSession(sessionID)
          }
          return (
            <SwarmBoardPanel
              getSnapshot={() => {
                snapshotTick()
                return snapshots.get(sessionID)
              }}
              width={panel.width}
              presentation={panel.presentation}
              onClose={() => {
                if (panel.close) panel.close()
                else closeBoardPanel()
              }}
              onToggleFullscreen={() => {
                if (panel.toggleFullscreen) panel.toggleFullscreen()
                else openBoardPanel(panel.presentation === "fullscreen" ? "panel" : "fullscreen")
              }}
              theme={context.theme as unknown as SidebarTheme}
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
    const offState = rpc.events.on("state", refreshActiveSession)
    const timer = setInterval(refreshActiveSession, 10_000)
    registerSidebar()
    registerBoardPanel()

    return () => {
      disposed = true
      clearInterval(timer)
      offView()
      offMember()
      offBoard()
      offState()
      offSidebar?.()
      offPanel?.()
    }
  },
})
