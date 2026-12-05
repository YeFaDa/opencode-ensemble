import { describe, expect, test } from "bun:test"
import { EnsembleRpc, emitBoardEvent, emitMemberEvent, emitNoticeEvent } from "../src/v2-rpc"

describe("v2-rpc bridge (issue #36)", () => {
  test("contract carries the ensemble id, events, and methods", () => {
    expect(EnsembleRpc.id).toBe("ensemble")
    expect(Object.keys(EnsembleRpc.events ?? {}).sort()).toEqual(["board", "member", "notice", "state", "view"])
    expect(Object.keys(EnsembleRpc.methods ?? {}).sort()).toEqual(["summary", "teamContext"])
  })

  test("emitMemberEvent publishes member transitions", async () => {
    const emitted: Array<{ name: string; data: unknown }> = []
    const registration = {
      events: {
        emit: async (name: string, data: unknown) => {
          emitted.push({ name, data })
        },
      },
    }
    await emitMemberEvent(registration as never, {
      memberName: "alice",
      teamId: "team1",
      from: "busy",
      to: "ready",
    })
    expect(emitted).toEqual([
      { name: "member", data: { memberName: "alice", teamId: "team1", from: "busy", to: "ready" } },
    ])
  })

  test("emitNoticeEvent publishes toast payloads", async () => {
    const emitted: Array<{ name: string; data: unknown }> = []
    const registration = {
      events: {
        emit: async (name: string, data: unknown) => {
          emitted.push({ name, data })
        },
      },
    }
    await emitNoticeEvent(registration as never, {
      title: "Team",
      message: "alice finished",
      variant: "success",
    })
    expect(emitted).toEqual([
      { name: "notice", data: { title: "Team", message: "alice finished", variant: "success" } },
    ])
  })

  test("emitBoardEvent publishes public Swarm Board posts", async () => {
    const emitted: Array<{ name: string; data: unknown }> = []
    const registration = {
      events: {
        emit: async (name: string, data: unknown) => {
          emitted.push({ name, data })
        },
      },
    }
    await emitBoardEvent(registration as never, {
      teamId: "team1",
      seq: 3,
      from: "alice",
      to: "bob",
      preview: "API ready",
    })
    expect(emitted).toEqual([
      { name: "board", data: { teamId: "team1", seq: 3, from: "alice", to: "bob", preview: "API ready" } },
    ])
  })
})
