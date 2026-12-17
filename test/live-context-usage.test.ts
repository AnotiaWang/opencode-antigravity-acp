import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeProc } from "./_helpers/fake-proc.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"
import { encodeGenMetadataBlob, encodeVarint } from "./_helpers/protobuf.js"
import {
  readAgyLatestContextUsage,
  readAgyToolStep,
  readAgyUsageBaselineMaxIdx,
  readAgyUsageDelta,
  readAgyUsageDeltaWithCursor,
} from "../src/agy-usage-db.js"
import {
  contextUsagePercent,
  contextUsageTone,
  formatContextPillSegment,
  formatContextSummary,
  formatTokenCount,
} from "../src/context-format.js"
import plugin from "../src/index.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  resetSharedCatalogForTests()
})

const createFakeCtx = () => createMockCtx({ includeInstructionsApi: true }).ctx

describe("context-format helpers", () => {
  test("formatTokenCount formats tokens compactly across ranges including 1MiB window", () => {
    expect(formatTokenCount(0)).toBe("0")
    expect(formatTokenCount(850)).toBe("850")
    expect(formatTokenCount(12_400)).toBe("12.4k")
    expect(formatTokenCount(12_000)).toBe("12k")
    expect(formatTokenCount(142_300)).toBe("142k")
    expect(formatTokenCount(1_048_576)).toBe("1M")
    expect(formatTokenCount(1_500_000)).toBe("1.5M")
    expect(formatTokenCount(2_000_000)).toBe("2M")
    expect(formatTokenCount(2_097_152)).toBe("2.1M")
  })

  test("formatContextPillSegment, formatContextSummary, and tones respect thresholds", () => {
    expect(formatContextPillSegment(null)).toBeNull()
    expect(
      formatContextPillSegment({ used: 0, size: 1_048_576, source: "usage_update", updatedAt: 1 }),
    ).toBeNull()

    const normal = { used: 142_000, size: 1_048_576, source: "usage_update" as const, updatedAt: 1 }
    expect(contextUsagePercent(normal)).toBe(13.5)
    expect(contextUsageTone(normal)).toBe("ok")
    expect(formatContextPillSegment(normal)).toBe("142k/1M (14%)")
    expect(formatContextSummary(normal)).toBe("142k / 1M · 13.5%")

    const high = { used: 800_000, size: 1_048_576, source: "usage_update" as const, updatedAt: 1 }
    expect(contextUsageTone(high)).toBe("low")

    const critical = { used: 960_000, size: 1_048_576, source: "gen_metadata" as const, updatedAt: 1 }
    expect(contextUsageTone(critical)).toBe("critical")

    const noSize = { used: 64_500, size: null, source: "usage_update" as const, updatedAt: 1 }
    expect(contextUsagePercent(noSize)).toBeNull()
    expect(formatContextPillSegment(noSize)).toBe("64.5k ctx")
    expect(formatContextSummary(noSize)).toBe("64.5k tokens")
  })
})

describe("A1 + A2: multi-step context semantics & live usage_update telemetry", () => {
  test("attributes parallel and late tool calls to their generating round, independent of live and billing cursors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-rounds-"))
    const sid = "rounds"
    const db = new Database(join(dir, `${sid}.db`))
    db.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, task_details BLOB)`)
    cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
    const bytes = (tag: number, value: string | number[]) => {
      const raw = typeof value === "string" ? [...new TextEncoder().encode(value)] : value
      return [...encodeVarint(tag * 8 + 2), ...encodeVarint(raw.length), ...raw]
    }
    const tool = (idx: number, generation: number, id: string, task?: string) => {
      const call = bytes(4, [...bytes(1, id), ...bytes(2, "run_command")])
      const origin = bytes(20, [16, idx, ...(generation ? [24, generation] : [])])
      db.query("INSERT INTO steps VALUES (?,132,?,?)").run(
        idx, new Uint8Array([...call, ...origin]), task ? new Uint8Array(bytes(1, task)) : null,
      )
    }
    const options = { conversationsDir: dir }
    const history: number[][] = []
    const bridge = new SessionBridgeManager(createFakeCtx(), dir, (id) => {
      const usage = bridge.getState(id).contextUsage
      if (usage?.generationIndex !== undefined) history.push([usage.generationIndex, usage.used])
    }, {
      readUsageDbBaseline: (id) => readAgyUsageBaselineMaxIdx(id, options),
      readUsageDbDelta: (id, start) => readAgyUsageDelta(id, start, options),
      readToolStep: (id, callId) => readAgyToolStep(id, callId, options),
      readPreamble: () => undefined,
      createProc: (opts) =>
        createFakeProc({
          opts,
          sessionId: sid,
          prompt: async () => {
            const gen = db.prepare("INSERT INTO gen_metadata VALUES (?,?)")
            gen.run(0, encodeGenMetadataBlob({ inputTokens: 100, cachedReadTokens: 480_000, outputTokens: 300 }))
            gen.run(1, encodeGenMetadataBlob({ inputTokens: 20_000, cachedReadTokens: 0, outputTokens: 400 }))
            tool(1, 0, "call_1", "rounds/task-1")
            tool(2, 0, "call_2", "unrelated/task-2")
            tool(3, 0, "call_3")
            tool(5, 1, "call_10")
            expect(readAgyToolStep(sid, "call_1", options)?.background).toBe(true)
            expect(readAgyToolStep(sid, "call_2", options)?.background).toBe(false)
            expect(readAgyToolStep(sid, "call_", options)).toBeUndefined()
            opts.onUpdate?.(sid, { sessionUpdate: "usage_update", used: 200, size: 500_000 })
            for (const toolCallId of ["call_1", "call_2", "call_10", "call_3"]) {
              opts.onUpdate?.(sid, { sessionUpdate: "tool_call", name: "run_command", toolCallId,
                rawInput: { CommandLine: "pwd" }, status: "completed" })
            }
            return { stopReason: "end_turn" }
          },
        }),
    })
    cleanups.push(() => bridge.disposeAll())
    const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
      headers: { "x-opencode-session-id": "ses-rounds" },
      prompt: [{ role: "user", content: [{ type: "text", text: "work" }] }],
    })
    const parts: any[] = await Array.fromAsync(stream)
    expect(history).toEqual([[0, 480_100], [1, 20_000]])
    expect(parts.filter((p) => p.type === "tool-call").map((p) =>
      p.providerMetadata["antigravity-acp"].contextUsage.used,
    )).toEqual([480_100, 480_100, 20_000, 480_100])
    expect(parts.at(-1).usage).toMatchObject({ inputTokens: { total: 20_000 }, outputTokens: { total: 700 } })
  })

  test("multi-step native-tool turn reports latest step input/cacheRead (not N-step sum) while preserving cumulative output/reasoning and live contextUsage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-multistep-a1-a2-"))
    const acpSid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    const db = new Database(join(dir, `${acpSid}.db`))
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);")
    const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
    cleanups.push(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const stateHistory: Array<{ busy: boolean; used: number | null; source: string | null }> = []
    let bridgeRef!: SessionBridgeManager
    const bridge = new SessionBridgeManager(
      createFakeCtx(),
      dir,
      (sid) => {
        const st = bridgeRef.getState(sid)
        stateHistory.push({
          busy: st.busy,
          used: st.contextUsage?.used ?? null,
          source: st.contextUsage?.source ?? null,
        })
      },
      {
        readPreamble: () => undefined,
        readUsageDbBaseline: (sid) => readAgyUsageBaselineMaxIdx(sid, { conversationsDir: dir }),
        readUsageDbDelta: (sid, baseline) => readAgyUsageDelta(sid, baseline, { conversationsDir: dir }),
        readUsageDbDeltaWithCursor: (sid, baseline) =>
          readAgyUsageDeltaWithCursor(sid, baseline, { conversationsDir: dir }),
        readLatestContextUsage: (sid) => readAgyLatestContextUsage(sid, { conversationsDir: dir }),
        createProc: (opts) =>
          createFakeProc({
            opts,
            sessionId: acpSid,
            prompt: async (sid: string) => {
              // Simulate 5 internal native-tool steps whose cumulative cachedRead would
              // reach 1.5M (> 1M context window!) if summed, while actual occupancy is 310k.
              for (let i = 0; i < 5; i++) {
                const cached = 290_000 + i * 4_000
                const uncached = 4_000
                insert.run(
                  i,
                  encodeGenMetadataBlob({
                    inputTokens: uncached,
                    cachedReadTokens: cached,
                    outputTokens: 200,
                    thoughtTokens: 80,
                  }),
                )
                opts.onUpdate?.(sid, {
                  sessionUpdate: "usage_update",
                  used: cached + uncached,
                  size: 1_048_576,
                })
                opts.onUpdate?.(sid, {
                  sessionUpdate: "tool_call",
                  toolCallId: `tc_${i}`,
                  name: "read_file",
                  rawInput: { Path: `/tmp/file-${i}.ts` },
                })
                opts.onUpdate?.(sid, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: `tc_${i}`,
                  status: "completed",
                  rawOutput: "ok",
                })
              }
              // agy acp returns the 5-step SUM in session/prompt RPC response!
              return {
                stopReason: "end_turn",
                usage: {
                  inputTokens: 20_000,
                  cachedReadTokens: 1_490_000,
                  outputTokens: 1_000,
                  thoughtTokens: 400,
                  totalTokens: 1_511_000,
                },
              }
            },
          }),
      },
    )
    bridgeRef = bridge
    cleanups.push(() => bridge.disposeAll())

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "audit codebase" }] }],
      headers: { "x-opencode-session-id": "ses-multistep" },
    } as any)
    const parts = await Array.fromAsync(res.stream)
    const finish = parts.find((p) => p.type === "finish")

    // A1: input/cacheRead is step 5 (4k + 306k = 310k), NOT 5-step sum (1.51M)!
    expect(finish?.usage.inputTokens.noCache).toBe(4_000)
    expect(finish?.usage.inputTokens.cacheRead).toBe(306_000)
    expect(finish?.usage.inputTokens.total).toBe(310_000)
    // Output & reasoning remain exact cumulative sums across all 5 steps
    expect(finish?.usage.outputTokens.total).toBe(1_000)
    expect(finish?.usage.outputTokens.reasoning).toBe(400)
    expect(finish?.usage.outputTokens.text).toBe(600)

    // A2: live usage_update pushed mid-turn while busy, then finalized with gen_metadata breakdown
    expect(stateHistory.some((h) => h.busy && h.source === "usage_update" && h.used === 294_000)).toBe(true)
    expect(stateHistory.some((h) => h.busy && h.source === "usage_update" && h.used === 310_000)).toBe(true)

    const finalState = bridge.getState("ses-multistep")
    expect(finalState.busy).toBe(false)
    expect(finalState.contextUsage).toMatchObject({
      used: 310_000,
      size: 1_048_576,
      inputTokens: 4_000,
      cachedReadTokens: 306_000,
      outputTokens: 1_000,
      source: "gen_metadata",
    })

    // Resetting session clears stale contextUsage cleanly
    await bridge.resetSession("ses-multistep")
    expect(bridge.getState("ses-multistep").contextUsage).toBeNull()
  })

  test("DB-less multi-step fallback caps cumulative RPC input tokens to observed usage_update.used", async () => {
    const bridge = new SessionBridgeManager(createFakeCtx(), "/tmp/agy-dbless-cap", undefined, {
      readPreamble: () => undefined,
      readUsageDbBaseline: () => -1,
      readUsageDbDelta: () => undefined,
      createProc: (opts) =>
        createFakeProc({
          opts,
          sessionId: "acp-dbless",
          prompt: async (sid: string) => {
            opts.onUpdate?.(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "tc_1",
              name: "read_file",
              rawInput: { Path: "/tmp/a.ts" },
            })
            opts.onUpdate?.(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_1",
              status: "completed",
              rawOutput: "ok",
            })
            opts.onUpdate?.(sid, {
              sessionUpdate: "usage_update",
              used: 150_000,
              size: 1_048_576,
            })
            return {
              stopReason: "end_turn",
              usage: {
                inputTokens: 150_000,
                cachedReadTokens: 1_350_000,
                outputTokens: 900,
                thoughtTokens: 300,
                totalTokens: 1_500_900,
              },
            }
          },
        }),
    })
    cleanups.push(() => bridge.disposeAll())

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      headers: { "x-opencode-session-id": "ses-dbless" },
    } as any)
    const parts = await Array.fromAsync(res.stream)
    const finish = parts.find((p) => p.type === "finish")

    expect(finish?.usage.inputTokens.total).toBe(150_000)
    expect(finish?.usage.inputTokens.noCache).toBe(15_000)
    expect(finish?.usage.inputTokens.cacheRead).toBe(135_000)
    expect(finish?.usage.outputTokens.total).toBe(900)
    expect(finish?.usage.outputTokens.reasoning).toBe(300)
  })

  test("index.ts wires AcpRpc stateChanged events when rpc registration provides events.emit", async () => {
    const { ctx, rpcEmitted, getRpcHandlers } = createMockCtx({
      directory: "/tmp/acp-rpc-push-test",
    })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* plugin.effect(ctx)
          const st = yield* getRpcHandlers().setMode({ sessionID: "ses-rpc-evt", mode: "plan" })
          expect(st.mode).toBe("plan")
          expect(st.contextUsage).toBeNull()
        }),
      ),
    )

    // Allow forked emit fiber to flush
    await new Promise((r) => setTimeout(r, 10))
    expect(rpcEmitted.some((e) => e.name === "stateChanged" && e.data?.sessionID === "ses-rpc-evt" && e.data?.mode === "plan")).toBe(true)
  })
})
