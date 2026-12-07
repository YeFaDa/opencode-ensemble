import { describe, expect, test } from "bun:test"
import { createDb } from "../src/db"
import { MemberRegistry } from "../src/state"
import {
  buildSwarmDirective,
  parseSwarmInvocation,
  registerV2Commands,
  type V2CommandDef,
  type V2CommandDomain,
} from "../src/v2-commands"

function makeCommandHarness(opts: { directory?: string; isGitRepo?: (dir: string) => Promise<boolean> } = {}) {
  const db = createDb(":memory:")
  const registry = new MemberRegistry()
  const commands = new Map<string, V2CommandDef>()
  const prompts: Array<Record<string, unknown>> = []

  const commandDomain: V2CommandDomain = {
    async transform(cb) {
      cb({
        add(def) {
          commands.set(def.name, def)
        },
      })
      return { dispose: async () => undefined }
    },
  }

  return {
    db,
    registry,
    commands,
    prompts,
    commandDomain,
    deps: {
      db,
      registry,
      directory: opts.directory ?? "/tmp/project",
      sessionPrompt: async (input: Record<string, unknown>) => {
        prompts.push(input)
        return { id: "msg_1" }
      },
      isGitRepo: opts.isGitRepo ?? (async () => true),
    },
  }
}

describe("v2-commands (/swarm & /swarm-audit)", () => {
  test("parseSwarmInvocation handles general, audit prefix, case, empty, and swarm-audit", () => {
    expect(parseSwarmInvocation("swarm", "refactor auth middleware")).toEqual({
      mode: "general",
      goal: "refactor auth middleware",
    })
    expect(parseSwarmInvocation("swarm", "audit auth bypass in login")).toEqual({
      mode: "audit",
      goal: "auth bypass in login",
    })
    expect(parseSwarmInvocation("swarm", "AUDIT   check SSRF sinks")).toEqual({
      mode: "audit",
      goal: "check SSRF sinks",
    })
    expect(parseSwarmInvocation("swarm", "audit")).toEqual({
      mode: "audit",
      goal: "",
    })
    expect(parseSwarmInvocation("swarm", "   ")).toEqual({
      mode: "general",
      goal: "",
    })
    expect(parseSwarmInvocation("swarm-audit", "  trace jwt verification  ")).toEqual({
      mode: "audit",
      goal: "trace jwt verification",
    })
  })

  test("registerV2Commands registers both swarm and swarm-audit with descriptions", async () => {
    const h = makeCommandHarness()
    await registerV2Commands(h.commandDomain, h.deps)

    const swarm = h.commands.get("swarm")
    const swarmAudit = h.commands.get("swarm-audit")

    expect(swarm).toBeDefined()
    expect(swarmAudit).toBeDefined()
    expect(swarm?.description.length).toBeGreaterThan(10)
    expect(swarmAudit?.description.length).toBeGreaterThan(10)
  })

  test("/swarm <goal> on standalone session preserves goal at offset 0 and forwards attachments + delivery", async () => {
    const h = makeCommandHarness()
    await registerV2Commands(h.commandDomain, h.deps)

    const rawText = "Inspect @src/auth.ts and add unit tests"
    const files = [{ uri: "file:///tmp/project/src/auth.ts", mention: { start: 8, end: 19, text: "@src/auth.ts" } }]
    const agents = [{ name: "reviewer" }]
    const skills = [{ id: "opencode-ensemble" }]

    await h.commands.get("swarm")?.execute({
      sessionID: "ses_standalone",
      prompt: { text: rawText, files, agents, skills },
      delivery: "steer",
    })

    expect(h.prompts).toHaveLength(1)
    const sent = h.prompts[0]
    expect(sent?.sessionID).toBe("ses_standalone")
    expect(sent?.delivery).toBe("steer")
    expect(sent?.files).toEqual(files)
    expect(sent?.agents).toEqual(agents)
    expect(sent?.skills).toEqual(skills)
    expect(typeof sent?.text).toBe("string")
    expect((sent?.text as string).startsWith(rawText)).toBe(true)
    expect(sent?.text as string).toContain('<ensemble_swarm_command mode="general"')
    expect(sent?.text as string).toContain("team_create")
    expect(sent?.text as string).toContain("team_spawn")
  })

  test("/swarm <goal> in a non-git directory warns to use worktree: false", async () => {
    const h = makeCommandHarness({ isGitRepo: async () => false })
    await registerV2Commands(h.commandDomain, h.deps)

    await h.commands.get("swarm")?.execute({
      sessionID: "ses_nongit",
      prompt: { text: "audit local scripts" },
      delivery: "queue",
    })

    expect(h.prompts).toHaveLength(1)
    const text = h.prompts[0]?.text as string
    expect(text).toContain("not a Git repository")
    expect(text).toContain("worktree: false")
  })

  test("/swarm-audit <goal> and /swarm audit <goal> inject Hunt -> Refute -> Verify audit guidance", async () => {
    const h = makeCommandHarness()
    await registerV2Commands(h.commandDomain, h.deps)

    await h.commands.get("swarm-audit")?.execute({
      sessionID: "ses_lead_audit",
      prompt: { text: "audit OAuth callback handler" },
      delivery: "queue",
    })

    await h.commands.get("swarm")?.execute({
      sessionID: "ses_lead_audit_2",
      prompt: { text: "audit SSRF in webhook fetcher" },
      delivery: "queue",
    })

    expect(h.prompts).toHaveLength(2)
    for (const sent of h.prompts) {
      const text = sent.text as string
      expect(text).toContain('<ensemble_swarm_command mode="audit"')
      expect(text).toContain("Hunt -> Refute -> Verify")
      expect(text).toContain("<verdict>")
      expect(text).toContain("<evidence>")
      expect(text).toContain("/api/teams/:id/export?format=md|jsonl")
    }
  })

  test("/swarm <goal> on active Lead session steers existing team without team_create", async () => {
    const h = makeCommandHarness()
    const now = Date.now()
    h.db.run(
      "INSERT INTO team (id, name, lead_session_id, status, delegate, time_created, time_updated) VALUES (?, ?, ?, 'active', 0, ?, ?)",
      ["t1", "sec-ops", "ses_lead", now, now],
    )
    h.db.run(
      "INSERT INTO team_member (team_id, name, session_id, agent, status, execution_status, time_created, time_updated) VALUES (?, ?, ?, 'build', 'ready', 'completed', ?, ?)",
      ["t1", "hunter", "ses_hunter", now, now],
    )
    h.db.run(
      "INSERT INTO team_task (id, team_id, content, status, priority, time_created, time_updated) VALUES (?, ?, ?, 'in_progress', 'high', ?, ?)",
      ["task1", "t1", "Check auth", now, now],
    )
    h.registry.register("t1", "hunter", "ses_hunter")

    await registerV2Commands(h.commandDomain, h.deps)
    await h.commands.get("swarm")?.execute({
      sessionID: "ses_lead",
      prompt: { text: "Now verify token expiry on refresh" },
      delivery: "queue",
    })

    expect(h.prompts).toHaveLength(1)
    const text = h.prompts[0]?.text as string
    expect(text).toContain("sec-ops")
    expect(text).toContain("hunter (ready)")
    expect(text).toContain("Open tasks: 1")
    expect(text).toContain("Do NOT call team_create")
    expect(text).toContain("team_message")
    expect(text).toContain("sync_worktree: true")
  })

  test("/swarm with empty goal handles standalone usage vs active team summary", async () => {
    const h = makeCommandHarness()
    await registerV2Commands(h.commandDomain, h.deps)

    await h.commands.get("swarm")?.execute({
      sessionID: "ses_standalone",
      prompt: { text: "   " },
      delivery: "queue",
    })

    expect(h.prompts).toHaveLength(1)
    const standaloneText = h.prompts[0]?.text as string
    expect(standaloneText).toContain("/swarm <goal>")
    expect(standaloneText).toContain("/swarm audit <goal>")
    expect(standaloneText).toContain("/swarm-audit <goal>")
    expect(standaloneText).toContain("Do NOT create a team")

    const now = Date.now()
    h.db.run(
      "INSERT INTO team (id, name, lead_session_id, status, delegate, time_created, time_updated) VALUES (?, ?, ?, 'active', 0, ?, ?)",
      ["t2", "alpha", "ses_lead2", now, now],
    )
    await h.commands.get("swarm")?.execute({
      sessionID: "ses_lead2",
      prompt: { text: "" },
      delivery: "queue",
    })

    expect(h.prompts).toHaveLength(2)
    const leadText = h.prompts[1]?.text as string
    expect(leadText).toContain("team_status")
    expect(leadText).toContain("alpha")

    // Also verify buildSwarmDirective directly
    expect(buildSwarmDirective({ mode: "general", goal: "", isGitRepo: true })).toContain("/swarm <goal>")
  })

  test("/swarm and /swarm-audit reject when invoked from a teammate session", async () => {
    const h = makeCommandHarness()
    const now = Date.now()
    h.db.run(
      "INSERT INTO team (id, name, lead_session_id, status, delegate, time_created, time_updated) VALUES (?, ?, ?, 'active', 0, ?, ?)",
      ["t1", "alpha", "ses_lead", now, now],
    )
    h.db.run(
      "INSERT INTO team_member (team_id, name, session_id, agent, status, execution_status, time_created, time_updated) VALUES (?, ?, ?, 'build', 'ready', 'idle', ?, ?)",
      ["t1", "alice", "ses_alice", now, now],
    )
    h.registry.register("t1", "alice", "ses_alice")

    await registerV2Commands(h.commandDomain, h.deps)

    await expect(
      h.commands.get("swarm")!.execute({
        sessionID: "ses_alice",
        prompt: { text: "do something" },
        delivery: "queue",
      }),
    ).rejects.toThrow(/Cannot run \/swarm from teammate session "alice"/)

    await expect(
      h.commands.get("swarm-audit")!.execute({
        sessionID: "ses_alice",
        prompt: { text: "audit something" },
        delivery: "queue",
      }),
    ).rejects.toThrow(/Cannot run \/swarm-audit from teammate session "alice"/)

    expect(h.prompts).toHaveLength(0)
  })
})
