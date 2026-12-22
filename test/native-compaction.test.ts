import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFakeProc as buildFakeProc } from "./_helpers/fake-proc.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"
import { encodeCheckpointPayload } from "./_helpers/protobuf.js"
import { readAllParts } from "./_helpers/stream.js"
import {
  MIN_AGY_NATIVE_COMPACT_VERSION,
  extractAcpAgentVersion,
  isAgyVersionAtLeast,
} from "../src/acp-client.js"
import {
  decodeAgyCheckpointSummary,
  readAgyCheckpointStepBaseline,
  readAgyLatestCheckpointSummary,
} from "../src/agy-usage-db.js"
import {
  classifyCompactionInvocation,
  extractToolResultsFromCompactionMessages,
} from "../src/bridge-compaction.js"
import { consumeIntermediateStepUsage } from "../src/bridge-usage.js"
import { resolvePluginConfig } from "../src/config.js"
import {
  extractCompactionCheckpointFingerprints,
  hashCompactionSummary,
  isCompactionCheckpointOnlyPrompt,
} from "../src/history-sanitizer.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const createFakeCtx = () => createMockCtx({ includeInstructionsApi: true })

interface FakeProcHarness {
  readonly proc: any
  readonly prompts: Array<{ readonly sessionId: string; readonly text: string; readonly blocks: any[] }>
  readonly cancelled: string[]
  readonly closedSessions: string[]
  readonly newSessionCalls: number[]
  readonly resumeCalls: string[]
  emitUpdate(sessionId: string, update: Record<string, unknown>): void
}

function createFakeProc(
  opts: any,
  config: {
    readonly agentVersion?: string
    readonly availableCommands?: ReadonlyArray<{ readonly name: string; readonly description?: string }>
    readonly onPrompt?: (
      sessionId: string,
      blocks: any[],
      harness: FakeProcHarness,
    ) => Promise<any>
    readonly failResume?: boolean
  } = {},
): FakeProcHarness {
  let seq = 0
  const prompts: FakeProcHarness["prompts"] = []
  const cancelled: string[] = []
  const closedSessions: string[] = []
  const newSessionCalls: number[] = []
  const resumeCalls: string[] = []

  const harness: FakeProcHarness = {
    proc: null,
    prompts,
    cancelled,
    closedSessions,
    newSessionCalls,
    resumeCalls,
    emitUpdate: (sessionId, update) => {
      opts.onUpdate?.(sessionId, update)
    },
  }

  const proc = buildFakeProc({
    opts,
    agentVersion: config.agentVersion,
    availableCommands: config.availableCommands,
    failResume: config.failResume,
    supportsSystemPromptAppend: () => false,
    supportsSessionFork: () => false,
    onNewSession: () => {
      seq++
      newSessionCalls.push(seq)
      return { sessionId: `acp-sess-${seq}` }
    },
    onResumeSession: (params) => {
      resumeCalls.push(params.sessionId)
    },
    onCloseSession: (sid) => {
      closedSessions.push(sid)
    },
    onPrompt: async (sessionId, blocks) => {
      const text = blocks
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n")
      prompts.push({ sessionId, text, blocks: [...blocks] })
      if (config.onPrompt) return config.onPrompt(sessionId, [...blocks], harness)
      if (text.trim() === "/compact") {
        opts.onUpdate?.(sessionId, {
          sessionUpdate: "usage_update",
          used: 480_000,
          size: 500_000,
        })
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 3000, cachedReadTokens: 470000, outputTokens: 500, thoughtTokens: 50 },
        }
      }
      opts.onUpdate?.(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      })
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 1200, cachedReadTokens: 0, outputTokens: 20, thoughtTokens: 0 },
      }
    },
    onCancel: (sid) => {
      cancelled.push(sid)
    },
  })
  ;(harness as any).proc = proc
  return harness
}

const tempDirs: string[] = []
afterEach(() => {
  resetSharedCatalogForTests()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("agy version gating and checkpoint summary decoding", () => {
  test("isAgyVersionAtLeast gates native /compact strictly at 1.3.5+", () => {
    expect(isAgyVersionAtLeast("1.3.4", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
    expect(isAgyVersionAtLeast("1.2.99", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
    expect(isAgyVersionAtLeast("0.9.0", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
    expect(isAgyVersionAtLeast("1.3.5", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(true)
    expect(isAgyVersionAtLeast("v1.5.23", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(true)
    expect(isAgyVersionAtLeast("1.5.23-rc.1", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(true)
    expect(isAgyVersionAtLeast("2.0.0", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(true)
    expect(isAgyVersionAtLeast(undefined, MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
    expect(isAgyVersionAtLeast("", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
    expect(isAgyVersionAtLeast("dev", MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
  })

  test("extractAcpAgentVersion reads camelCase and snake_case initialize agentInfo", () => {
    expect(extractAcpAgentVersion({ agentInfo: { name: "Antigravity ACP Server", version: "1.5.23" } })).toBe(
      "1.5.23",
    )
    expect(extractAcpAgentVersion({ agent_info: { version: " 1.3.5 " } })).toBe("1.3.5")
    expect(extractAcpAgentVersion({ agentInfo: {} })).toBeUndefined()
    expect(extractAcpAgentVersion(null)).toBeUndefined()
  })

  test("reads native /compact checkpoint summary from agy steps SQLite (fast path & fallback path)", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-compact-db-"))
    tempDirs.push(dir)
    const acpSid = "5d34f4e6-f1e1-47d4-b945-6aae47d5a618"
    const db = new Database(join(dir, `${acpSid}.db`))
    try {
      db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)")
      db.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)", [
        1,
        14,
        new Uint8Array([1, 2, 3]),
      ])
      expect(readAgyCheckpointStepBaseline(acpSid, { conversationsDir: dir })).toBe(-1)
      expect(readAgyLatestCheckpointSummary(acpSid, -1, { conversationsDir: dir })).toBeUndefined()

      // Insert native checkpoint (step_type=23) using verified root.f30.f5 path
      const payload1 = encodeCheckpointPayload("<summary>\n1. **Task Overview**\n   - Built feature A.\n</summary>")
      db.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)", [3, 23, payload1])
      expect(readAgyCheckpointStepBaseline(acpSid, { conversationsDir: dir })).toBe(3)
      expect(readAgyLatestCheckpointSummary(acpSid, -1, { conversationsDir: dir })).toBe(
        "1. **Task Overview**\n   - Built feature A.",
      )
      // Nothing newer than baseline=3 yet
      expect(readAgyLatestCheckpointSummary(acpSid, 3, { conversationsDir: dir })).toBeUndefined()

      // Insert a newer checkpoint using shifted field numbers to verify fallback walk
      const payload2 = encodeCheckpointPayload("<summary>\nShifted field summary.\n</summary>", 42, 9)
      db.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)", [7, 23, payload2])
      expect(decodeAgyCheckpointSummary(payload2)).toBe("Shifted field summary.")
      expect(readAgyLatestCheckpointSummary(acpSid, 3, { conversationsDir: dir })).toBe(
        "Shifted field summary.",
      )
    } finally {
      db.close()
    }
  })
})

describe("SessionBridgeManager native /compact integration and anti-loop protection", () => {
  test("idle compact invokes agy /compact on >=1.3.5, returns native summary, clears stale contextUsage, and deduplicates repeat calls", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let nativeSummary: string | undefined
    let compactCount = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => 2,
      readLatestCheckpointSummary: (_sid, minIdx) => (minIdx === 2 ? nativeSummary : undefined),
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [
            { name: "goal", description: "Goal" },
            { name: "compact", description: "Compact" },
          ],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              compactCount++
              // Simulate agy pushing pre-compact usage_update & title during /compact
              h.emitUpdate(sid, { sessionUpdate: "usage_update", used: 485_000, size: 500_000 })
              h.emitUpdate(sid, { sessionUpdate: "session_info_update", title: "Should Be Ignored" })
              nativeSummary =
                compactCount === 1
                  ? "Native structured summary from agy /compact"
                  : "Second native summary"
              return { stopReason: "end_turn", usage: { inputTokens: 3000, cachedReadTokens: 480_000, outputTokens: 400 } }
            }
            h.emitUpdate(sid, { sessionUpdate: "usage_update", used: 475_000, size: 500_000 })
            h.emitUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
            return { stopReason: "end_turn", usage: { inputTokens: 475_000, outputTokens: 20 } }
          },
        })
        return harness.proc
      },
    })

    try {
      // Empty session without ACP history never spawns a proc
      const emptyRes = await bridge.compactSession("ses-empty", { fallbackSummary: "local empty" })
      expect(emptyRes).toEqual({ summary: "local empty", compactedNative: false })
      expect(harness).toBeUndefined()

      // Run a real turn first
      const model = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Do work" }] }],
        headers: { "x-opencode-session-id": "ses-live" },
      } as any)
      await readAllParts(stream)
      expect(bridge.getState("ses-live").contextUsage?.used).toBe(475_000)

      // Idle compaction runs native /compact
      const res1 = await bridge.compactSession("ses-live", {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback",
      })
      expect(res1).toEqual({
        summary: "Native structured summary from agy /compact",
        compactedNative: true,
      })
      expect(harness.prompts.map((p) => p.text)).toEqual(["Do work", "/compact"])
      // Stale pre-compact usage_update and title update during /compact were ignored, and contextUsage was cleared
      expect(bridge.getState("ses-live").contextUsage).toBeNull()
      expect(fake.titleUpdates).not.toContain("Should Be Ignored")

      // Immediate back-to-back compact with no new prompt is skipped (anti-loop)
      const res2 = await bridge.compactSession("ses-live", {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback 2",
      })
      expect(res2).toEqual({ summary: "local fallback 2", compactedNative: false })
      expect(harness.prompts.map((p) => p.text)).toEqual(["Do work", "/compact"])

      // After a new user prompt, compact runs again
      const { stream: stream2 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Next task" }] }],
        headers: { "x-opencode-session-id": "ses-live" },
      } as any)
      await readAllParts(stream2)

      nativeSummary = "Second native summary"
      const res3 = await bridge.compactSession("ses-live", {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback 3",
      })
      expect(res3).toEqual({ summary: "Second native summary", compactedNative: true })
      expect(harness.prompts.map((p) => p.text)).toEqual(["Do work", "/compact", "Next task", "/compact"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("mid-turn relay auto-compaction suppresses remaining turn overflow usage, defers /compact to turn end, and next turn awaits it", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    let releaseCompact!: () => void
    let compactStartedResolve!: () => void
    const compactStarted = new Promise<void>((r) => {
      compactStartedResolve = r
    })
    let dbStep = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      pluginConfig: resolvePluginConfig({ contextLimit: "500k" }, {}),
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readUsageDbBaseline: () => 0,
      readUsageDbDeltaWithCursor: (_sid, cursor) => {
        if (dbStep <= (cursor ?? 0)) return undefined
        const outputTokens = dbStep === 3 ? 150 : 200
        const thoughtTokens = dbStep === 3 ? 30 : 50
        return {
          maxIdx: dbStep,
          usage: {
            inputTokens: 3_000,
            cachedReadTokens: 468_000 + dbStep * 2_000,
            outputTokens,
            thoughtTokens,
            totalTokens: 471_000 + outputTokens + dbStep * 2_000,
          },
        }
      },
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              compactStartedResolve()
              await new Promise<void>((r) => {
                releaseCompact = r
              })
              return { stopReason: "end_turn" }
            }
            if (text === "Follow-up after compact") {
              h.emitUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "fresh-reply" },
              })
              return {
                stopReason: "end_turn",
                usage: { inputTokens: 12_000, cachedReadTokens: 0, outputTokens: 25, thoughtTokens: 0 },
              }
            }
            // Simulate a turn that invokes 2 sequential MCP relay calls before ending
            await new Promise((r) => setTimeout(r, 5))
            dbStep = 1
            const call1 = (bridge as any).handleIncomingMcpCall(
              "ses-relay",
              "execute",
              { code: "1" },
              new AbortController().signal,
            )
            await call1
            await new Promise((r) => setTimeout(r, 5))
            dbStep = 2
            const call2 = (bridge as any).handleIncomingMcpCall(
              "ses-relay",
              "execute",
              { code: "2" },
              new AbortController().signal,
            )
            await call2
            dbStep = 3
            await new Promise<void>((r) => {
              finishMainPrompt = r
            })
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "all done" },
            })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      // Enable Code Mode and register `execute` tool in session snapshot so MCP relay exposes it
      await bridge.setCodeMode("ses-relay", true)
      bridge.updateContextSnapshot("ses-relay", {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Run code", input: { type: "object", properties: {} } },
        },
      })

      const model = bridge.createLanguageModel("gemini-4-neon")

      // Step 1: initial prompt emits tool-call #1 with full 473K context usage
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run multi-step task" }] }],
        headers: { "x-opencode-session-id": "ses-relay" },
      } as any)
      const parts1 = await readAllParts(s1)
      const toolCall1 = parts1.find((p) => p.type === "tool-call")
      const finish1 = parts1.find((p) => p.type === "finish")
      expect(toolCall1?.toolName).toBe("execute")
      expect(finish1.finishReason.unified).toBe("tool-calls")
      expect(finish1.usage.inputTokens.noCache + finish1.usage.inputTokens.cacheRead).toBe(473_000)

      // OpenCode sees 473K >= 470K and triggers auto-compaction mid-turn!
      const midCompact = await bridge.compactSession("ses-relay", {
        modelID: "gemini-4-neon",
        fallbackSummary: "mid-turn local checkpoint",
      })
      expect(midCompact).toEqual({
        summary: "mid-turn local checkpoint",
        compactedNative: false,
        deferred: true,
      })
      bridge.handleCompactionEnded("ses-relay", midCompact.summary)
      // Must NOT have sent /compact yet while activeTurn is still running
      expect(harness.prompts.map((p) => p.text)).toEqual(["Run multi-step task"])

      // Step 2: OpenCode feeds tool-result #1 -> triggers tool-call #2.
      // Because suppression is active for the rest of this turn, reported inputTokens is 0
      // (preventing repeated auto-compaction on every tool call), while outputTokens is kept!
      const { stream: s2 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Run multi-step task" }] },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: toolCall1.toolCallId, toolName: "execute", input: {} }],
          },
          {
            role: "tool",
            content: [{ type: "tool-result", toolCallId: toolCall1.toolCallId, toolName: "execute", output: { type: "text", value: "ok1" } }],
          },
        ],
        headers: { "x-opencode-session-id": "ses-relay" },
      } as any)
      const parts2 = await readAllParts(s2)
      const toolCall2 = parts2.find((p) => p.type === "tool-call")
      const finish2 = parts2.find((p) => p.type === "finish")
      expect(toolCall2?.toolName).toBe("execute")
      expect(finish2.usage.inputTokens.total).toBe(0)
      expect(finish2.usage.inputTokens.cacheRead).toBe(0)
      expect(finish2.usage.outputTokens.total).toBe(200)
      // Live UI telemetry still reflects real context usage
      expect(bridge.getState("ses-relay").contextUsage?.used).toBe(475_000)

      // Step 3: OpenCode feeds tool-result #2 -> turn finishes (stop)
      const stream3Promise = model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Run multi-step task" }] },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: toolCall2.toolCallId, toolName: "execute", input: {} }],
          },
          {
            role: "tool",
            content: [{ type: "tool-result", toolCallId: toolCall2.toolCallId, toolName: "execute", output: { type: "text", value: "ok2" } }],
          },
        ],
        headers: { "x-opencode-session-id": "ses-relay" },
      } as any)
      const { stream: s3 } = await stream3Promise
      // Let the ACP prompt complete
      await new Promise((r) => setTimeout(r, 15))
      finishMainPrompt()
      const parts3 = await readAllParts(s3)
      const finish3 = parts3.find((p) => p.type === "finish")
      expect(finish3.finishReason.unified).toBe("stop")
      expect(finish3.usage.inputTokens.total).toBe(0)
      expect(finish3.usage.outputTokens.total).toBe(150)

      // Deferred native /compact automatically kicks off after turn stop!
      await compactStarted
      expect(harness.prompts.map((p) => p.text)).toEqual(["Run multi-step task", "/compact"])

      // A follow-up user turn arriving while /compact is still in flight awaits the barrier
      let followUpFinished = false
      const followUpPromise = model
        .doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Follow-up after compact" }] }],
          headers: { "x-opencode-session-id": "ses-relay" },
        } as any)
        .then(async ({ stream }) => {
          const parts = await readAllParts(stream)
          followUpFinished = true
          return parts
        })

      await new Promise((r) => setTimeout(r, 25))
      expect(followUpFinished).toBe(false)
      expect(harness.prompts.map((p) => p.text)).toEqual(["Run multi-step task", "/compact"])

      // Release /compact -> follow-up prompt now proceeds cleanly
      releaseCompact()
      const followUpParts = await followUpPromise
      expect(followUpFinished).toBe(true)
      expect(followUpParts.some((p) => p.type === "text-delta" && p.delta === "fresh-reply")).toBe(true)
      expect(harness.prompts.map((p) => p.text)).toEqual([
        "Run multi-step task",
        "/compact",
        "Follow-up after compact",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("older agy (< 1.3.5) never receives /compact and rotates cleanly via softResetForHandoff", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.3.4",
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1 on old agy" }] }],
        headers: { "x-opencode-session-id": "ses-old" },
      } as any)
      await readAllParts(s1)
      expect(harness.newSessionCalls).toEqual([1])

      const compactRes = await bridge.compactSession("ses-old", {
        modelID: "gemini-4-neon",
        fallbackSummary: "Old agy summary",
      })
      expect(compactRes).toEqual({ summary: "Old agy summary", compactedNative: false })
      // Must NEVER send "/compact" as a chat message to agy < 1.3.5
      expect(harness.prompts.some((p) => p.text === "/compact")).toBe(false)
      // Old ACP session was closed via softResetForHandoff on the same live proc
      expect(harness.closedSessions).toEqual(["acp-sess-1"])

      // Next turn opens a fresh ACP session on the same proc and preserves the compaction checkpoint
      const { stream: s2 } = await model.doStream({
        prompt: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "<conversation-checkpoint>\n<summary>\nOld agy summary\n</summary>\n</conversation-checkpoint>\n\nContinue task",
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": "ses-old" },
      } as any)
      await readAllParts(s2)
      expect(harness.newSessionCalls).toEqual([1, 2])
      expect(harness.prompts[1].sessionId).toBe("acp-sess-2")
      expect(harness.prompts[1].text).toContain("Old agy summary")
      expect(harness.prompts[1].text).toContain("Continue task")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("available_commands_update without compact overrides >=1.3.5 version and avoids sending /compact", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          // Explicitly advertises commands WITHOUT "compact"
          availableCommands: [{ name: "plan" }, { name: "goal" }],
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        headers: { "x-opencode-session-id": "ses-no-cmd" },
      } as any)
      await readAllParts(stream)

      const res = await bridge.compactSession("ses-no-cmd", {
        modelID: "gemini-4-neon",
        fallbackSummary: "Fallback without compact cmd",
      })
      expect(res).toEqual({ summary: "Fallback without compact cmd", compactedNative: false })
      expect(harness.prompts.map((p) => p.text)).toEqual(["Hello"])
      expect(harness.closedSessions).toEqual(["acp-sess-1"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("idle compact resumes persisted acpSessionId when proc was parked/reloaded", async () => {
    const fake = createFakeCtx()
    fake.store.set("antigravity-acp:session:ses-persisted", "persisted-acp-99")
    let harness!: FakeProcHarness

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => 5,
      readLatestCheckpointSummary: () => "Resumed native summary",
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
        })
        return harness.proc
      },
    })

    try {
      const res = await bridge.compactSession("ses-persisted", {
        modelID: "gemini-4-neon",
        fallbackSummary: "fallback",
      })
      expect(res).toEqual({ summary: "Resumed native summary", compactedNative: true })
      expect(harness.resumeCalls).toEqual(["persisted-acp-99"])
      expect(harness.prompts.map((p) => ({ sid: p.sessionId, text: p.text }))).toEqual([
        { sid: "persisted-acp-99", text: "/compact" },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("native /compact failure backs off cleanly and cancels on timeout without breaking OpenCode compaction", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let compactAttempts = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      nativeCompactRetryCooldownMs: 60_000,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              compactAttempts++
              const err: any = new Error("ACP request session/prompt timed out")
              err.acpTimeout = true
              throw err
            }
            h.emitUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Start" }] }],
        headers: { "x-opencode-session-id": "ses-fail" },
      } as any)
      await readAllParts(stream)

      const res1 = await bridge.compactSession("ses-fail", {
        modelID: "gemini-4-neon",
        fallbackSummary: "safe fallback 1",
      })
      expect(res1).toEqual({ summary: "safe fallback 1", compactedNative: false })
      expect(compactAttempts).toBe(1)
      expect(harness.cancelled).toEqual(["acp-sess-1"])

      // Second call within cooldown backs off without retrying /compact
      const res2 = await bridge.compactSession("ses-fail", {
        modelID: "gemini-4-neon",
        fallbackSummary: "safe fallback 2",
      })
      expect(res2).toEqual({ summary: "safe fallback 2", compactedNative: false })
      expect(compactAttempts).toBe(1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("mid-turn auto-compaction on older agy (< 1.3.5) suppresses overflow in-turn and rotates via softResetForHandoff on the next turn", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    let dbStep = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readUsageDbBaseline: () => 0,
      readUsageDbDeltaWithCursor: (_sid, cursor) => {
        if (dbStep <= (cursor ?? 0)) return undefined
        return dbStep === 1
          ? {
              maxIdx: dbStep,
              usage: {
                inputTokens: 3_000,
                cachedReadTokens: 470_000,
                outputTokens: 100,
                thoughtTokens: 20,
                totalTokens: 473_100,
              },
            }
          : {
              maxIdx: dbStep,
              usage: {
                inputTokens: 3_000,
                cachedReadTokens: 472_000,
                outputTokens: 80,
                thoughtTokens: 10,
                totalTokens: 475_080,
              },
            }
      },
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.3.4",
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text.includes("Next turn after old-agy compact")) {
              h.emitUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "rotated-ok" },
              })
              return { stopReason: "end_turn", usage: { inputTokens: 8_000, outputTokens: 15 } }
            }
            await new Promise((r) => setTimeout(r, 5))
            dbStep = 1
            const call1 = (bridge as any).handleIncomingMcpCall(
              "ses-old-relay",
              "execute",
              { code: "1" },
              new AbortController().signal,
            )
            await call1
            dbStep = 2
            await new Promise<void>((r) => {
              finishMainPrompt = r
            })
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "turn1-done" },
            })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode("ses-old-relay", true)
      bridge.updateContextSnapshot("ses-old-relay", {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Run code", input: { type: "object", properties: {} } },
        },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")

      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Work on old agy" }] }],
        headers: { "x-opencode-session-id": "ses-old-relay" },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")
      expect(tc1?.toolName).toBe("execute")

      // Mid-turn compaction on agy 1.3.4 defers rotation instead of sending /compact
      const mid = await bridge.compactSession("ses-old-relay", {
        modelID: "gemini-4-neon",
        fallbackSummary: "Old agy mid-turn summary",
      })
      expect(mid).toEqual({ summary: "Old agy mid-turn summary", compactedNative: false, deferred: true })

      const { stream: s2 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: `<conversation-checkpoint><summary>${mid.summary}</summary></conversation-checkpoint>` }] },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: tc1.toolCallId, toolName: "execute", input: {} }],
          },
          {
            role: "tool",
            content: [{ type: "tool-result", toolCallId: tc1.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }],
          },
        ],
        headers: { "x-opencode-session-id": "ses-old-relay" },
      } as any)
      await new Promise((r) => setTimeout(r, 15))
      finishMainPrompt()
      const parts2 = await readAllParts(s2)
      const finish2 = parts2.find((p) => p.type === "finish")
      expect(finish2.finishReason.unified).toBe("stop")
      expect(finish2.usage.inputTokens.total).toBe(0)
      expect(finish2.usage.outputTokens.total).toBe(80)
      expect(harness.prompts.some((p) => p.text === "/compact")).toBe(false)

      // Next turn rotates to a fresh ACP session and preserves the checkpoint summary
      const { stream: s3 } = await model.doStream({
        prompt: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "<conversation-checkpoint>\n<summary>\nOld agy mid-turn summary\n</summary>\n</conversation-checkpoint>\n\nNext turn after old-agy compact",
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": "ses-old-relay" },
      } as any)
      const parts3 = await readAllParts(s3)
      expect(parts3.some((p) => p.type === "text-delta" && p.delta === "rotated-ok")).toBe(true)
      expect(harness.closedSessions).toEqual(["acp-sess-1"])
      expect(harness.newSessionCalls).toEqual([1, 2])
      expect(harness.prompts.some((p) => p.text === "/compact")).toBe(false)
      expect(harness.prompts.at(-1)?.sessionId).toBe("acp-sess-2")
      expect(harness.prompts.at(-1)?.text).toContain("Old agy mid-turn summary")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a prepared summary keeps 500k relay measurements visible through adoption, then guards only the old window", async () => {
    const { ctx } = createFakeCtx()
    const sessionID = "ses-precompute-relay"
    const headers = { "x-opencode-session-id": sessionID }
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
    const received: string[] = []
    const occupancy = [412_000, 473_000, 482_000]
    let generation = 0
    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      pluginConfig: resolvePluginConfig({ contextLimit: "500k" }, {}),
      readPreamble: () => undefined,
      readUsageDbBaseline: () => generation,
      readUsageDbDeltaWithCursor: (_sid, cursor) => generation > (cursor ?? 0) ? {
        maxIdx: generation,
        usage: { inputTokens: 2_000, cachedReadTokens: occupancy[generation - 1] - 2_000, outputTokens: 100, thoughtTokens: 30 },
      } : undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.28",
          onPrompt: async (_sid, blocks) => {
            if (blocks[0].text !== "start") return { stopReason: "end_turn", usage: { inputTokens: 27_000, outputTokens: 20 } }
            for (const used of occupancy) {
              generation++
              const result = await bridge["handleIncomingMcpCall"](
                sessionID, "execute", { code: String(used) }, new AbortController().signal,
              )
              received.push(result.content[0].text)
            }
            return {
              stopReason: "end_turn",
              usage: { inputTokens: 8_000, cachedReadTokens: 1_850_000, outputTokens: 340, thoughtTokens: 110 },
            }
          },
        })
        return harness.proc
      },
    })
    try {
      await bridge.setCodeMode(sessionID, true)
      bridge.updateContextSnapshot(sessionID, {
        systemText: "", agent: "build",
        tools: { execute: { description: "Run", input: { type: "object" } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const step = async (...prompt: any[]) => {
        const parts = await readAllParts((await model.doStream({ headers, prompt })).stream)
        return { call: parts.find((p) => p.type === "tool-call"), finish: parts.find((p) => p.type === "finish") }
      }
      const result = (id: string, value: string) => ({ role: "tool", content: [
        { type: "tool-result", toolCallId: id, toolName: "execute", output: { type: "text", value } },
      ] })
      const first = await step(user("start"))
      expect(first.finish.usage.inputTokens.total).toBe(412_000)
      const cached = await bridge.compactSession(sessionID, { fallbackSummary: "held summary" })
      bridge.handleCompactionEnded("other-session", cached.summary)
      bridge.handleCompactionEnded(sessionID, "an earlier summary")
      const second = await step(user("start"), result(first.call.toolCallId, "first"))
      expect(second.finish.usage.inputTokens).toMatchObject({ total: 473_000, noCache: 2_000, cacheRead: 471_000 })

      // The host applies the held summary without calling the hook again.
      bridge.handleToolResult(sessionID, second.call.toolCallId, { content: [{ type: "text", text: "second" }] }, false)
      const checkpoint = user(`<conversation-checkpoint><summary>${cached.summary}</summary></conversation-checkpoint>`)
      const third = await step(checkpoint)
      expect(third.finish.usage.inputTokens.total).toBe(0)
      expect(third.finish.usage.outputTokens).toMatchObject({ total: 100, reasoning: 30 })
      expect(bridge.getState(sessionID).contextUsage).toMatchObject({ used: 482_000, generationIndex: 3 })
      expect(harness.prompts.map((p) => p.text)).toEqual(["start"])
      bridge.handleCompactionEnded(sessionID, cached.summary)
      const end = await step(checkpoint, result(third.call.toolCallId, "third"))
      expect(end.finish.usage.inputTokens.total).toBe(0)
      expect(end.finish.usage.outputTokens).toMatchObject({ total: 40, reasoning: 20 })
      expect(received).toEqual(["first", "second", "third"])
      const next = await step(checkpoint, user("next"))
      expect(next.finish.usage.inputTokens.total).toBe(27_000)
      expect(harness.prompts.map((p) => p.text)).toEqual(["start", "/compact", "next"])
      expect(harness.cancelled).toEqual([])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reports high occupancy at both relay and stop when OpenCode does not compact mid-turn", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    let dbStep = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      pluginConfig: resolvePluginConfig({ contextLimit: "500k" }, {}),
      readUsageDbBaseline: () => 0,
      readCheckpointStepBaseline: () => 5,
      readLatestCheckpointSummary: (_sid, minIdx) =>
        minIdx === 5 ? "Real native /compact checkpoint summary" : undefined,
      readUsageDbDeltaWithCursor: (_sid, cursor) => {
        if (dbStep <= (cursor ?? 0)) return undefined
        return dbStep === 1
          ? {
              maxIdx: dbStep,
              usage: {
                inputTokens: 485_687,
                cachedReadTokens: 0,
                cachedWriteTokens: 0,
                outputTokens: 2_514,
                thoughtTokens: 432,
                totalTokens: 488_201,
              },
            }
          : {
              maxIdx: dbStep,
              usage: {
                inputTokens: 3_200,
                cachedReadTokens: 486_000,
                outputTokens: 320,
                thoughtTokens: 90,
                totalTokens: 489_520,
              },
            }
      },
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              return { stopReason: "end_turn" }
            }
            await new Promise((r) => setTimeout(r, 5))
            dbStep = 1
            const res = await (bridge as any).handleIncomingMcpCall(
              "ses-proactive-500k",
              "subagent",
              { description: "Analyze thread 1" },
              new AbortController().signal,
            )
            expect(res.isError).toBe(false)
            expect(res.content[0]?.text).toBe("spawned child ses-1")
            dbStep = 2
            await new Promise<void>((r) => {
              finishMainPrompt = r
            })
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Dispatched analysis cleanly." },
            })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode("ses-proactive-500k", true)
      bridge.updateContextSnapshot("ses-proactive-500k", {
        systemText: "",
        agent: "build",
        tools: {
          subagent: { description: "Spawn subagent", input: { type: "object", properties: {} } },
        },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")

      // The host can disable auto-compaction or choose its own buffer.
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Analyze both JSON exports" }] }],
        headers: { "x-opencode-session-id": "ses-proactive-500k" },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")
      const fin1 = parts1.find((p) => p.type === "finish")
      expect(tc1?.toolName).toBe("subagent")
      expect(fin1.finishReason.unified).toBe("tool-calls")
      expect(fin1.usage.inputTokens).toEqual({
        total: 485_687,
        noCache: 485_687,
        cacheRead: 0,
        cacheWrite: 0,
      })
      expect(fin1.usage.outputTokens.total).toBe(2_514)
      expect(fin1.usage.outputTokens.reasoning).toBe(432)
      expect(bridge.getState("ses-proactive-500k").contextUsage?.used).toBe(485_687)

      // Step 2: OpenCode feeds tool-result normally (no mid-turn compaction!) and turn finishes cleanly
      const { stream: s2 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Analyze both JSON exports" }] },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: tc1.toolCallId, toolName: "subagent", input: {} }],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: tc1.toolCallId,
                toolName: "subagent",
                output: { type: "text", value: "spawned child ses-1" },
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": "ses-proactive-500k" },
      } as any)
      await new Promise((r) => setTimeout(r, 15))
      finishMainPrompt()
      const parts2 = await readAllParts(s2)
      const fin2 = parts2.find((p) => p.type === "finish")
      expect(fin2.finishReason.unified).toBe("stop")
      // Real final-step context occupancy IS reported on finish=stop so OpenCode compacts while idle!
      expect(fin2.usage.inputTokens.noCache).toBe(3_200)
      expect(fin2.usage.inputTokens.cacheRead).toBe(486_000)
      expect(fin2.usage.outputTokens.total).toBe(320)
      expect(harness.cancelled).toEqual([])

      // Idle post-turn compaction runs native /compact cleanly and returns real structured summary
      const compactRes = await bridge.compactSession("ses-proactive-500k", {
        modelID: "gemini-4-neon",
        fallbackSummary: "ugly local fallback",
      })
      expect(compactRes).toEqual({
        summary: "Real native /compact checkpoint summary",
        compactedNative: true,
      })
      expect(harness.prompts.map((p) => p.text)).toEqual(["Analyze both JSON exports", "/compact"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([0, 28_000, 485_000])("after a high relay, reports only the RPC tail (%i input) if the DB has no newer row", async (tailInput) => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    let dbStep = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      pluginConfig: resolvePluginConfig({ contextLimit: "500k" }, {}),
      readUsageDbBaseline: () => 0,
      readUsageDbDeltaWithCursor: (_sid, cursor) => {
        if (dbStep <= (cursor ?? 0)) return undefined
        return {
          maxIdx: dbStep,
          usage: {
            inputTokens: 485_000,
            cachedReadTokens: 0,
            outputTokens: 1_200,
            thoughtTokens: 300,
          },
        }
      },
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, _blocks, h) => {
            await new Promise((r) => setTimeout(r, 5))
            dbStep = 1
            await (bridge as any).handleIncomingMcpCall(
              "ses-proactive-empty-tail",
              "execute",
              { code: "1" },
              new AbortController().signal,
            )
            await new Promise<void>((r) => {
              finishMainPrompt = r
            })
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "done" },
            })
            // The RPC total already includes the high-occupancy relay.
            return {
              stopReason: "end_turn",
              usage: { inputTokens: 485_000 + tailInput, outputTokens: 1_350, thoughtTokens: 340 },
            }
          },
        })
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode("ses-proactive-empty-tail", true)
      bridge.updateContextSnapshot("ses-proactive-empty-tail", {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")

      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Go" }] }],
        headers: { "x-opencode-session-id": "ses-proactive-empty-tail" },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")
      const fin1 = parts1.find((p) => p.type === "finish")
      expect(fin1.usage.inputTokens.total).toBe(485_000)
      expect(fin1.usage.outputTokens.total).toBe(1_200)

      const { stream: s2 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Go" }] },
          {
            role: "tool",
            content: [{ type: "tool-result", toolCallId: tc1.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }],
          },
        ],
        headers: { "x-opencode-session-id": "ses-proactive-empty-tail" },
      } as any)
      await new Promise((r) => setTimeout(r, 15))
      finishMainPrompt()
      const parts2 = await readAllParts(s2)
      const fin2 = parts2.find((p) => p.type === "finish")
      expect(fin2.finishReason.unified).toBe("stop")
      expect(fin2.usage.inputTokens.noCache).toBe(tailInput)
      expect(fin2.usage.inputTokens.total).toBe(tailInput)
      // Only tail output beyond the already-emitted 1,200 is billed on finish=stop
      expect(fin2.usage.outputTokens.total).toBe(150)
      expect(fin2.usage.outputTokens.reasoning).toBe(40)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("recovers completed relayed tool results when OpenCode v2 mid-turn compaction flattens tool-result parts into <conversation-checkpoint>", async () => {
    const fake = createFakeCtx()
    let sessionContextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(sessionContextMessages)

    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    let receivedMcpResult: any
    let compactStartedResolve!: () => void
    const compactStarted = new Promise<void>((r) => {
      compactStartedResolve = r
    })

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              compactStartedResolve()
              return { stopReason: "end_turn" }
            }
            await new Promise((r) => setTimeout(r, 5))
            receivedMcpResult = await (bridge as any).handleIncomingMcpCall(
              "ses-v2-midcompact",
              "subagent",
              { description: "Analyze thread" },
              new AbortController().signal,
            )
            await new Promise<void>((r) => {
              finishMainPrompt = r
            })
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Completed without duplicate spawn." },
            })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode("ses-v2-midcompact", true)
      bridge.updateContextSnapshot("ses-v2-midcompact", {
        systemText: "",
        agent: "build",
        tools: {
          subagent: { description: "Spawn subagent", input: { type: "object", properties: {} } },
        },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")

      // Step 1: emits relayed tool call
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Analyze exports" }] }],
        headers: { "x-opencode-session-id": "ses-v2-midcompact" },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")
      expect(tc1?.toolName).toBe("subagent")

      // OpenCode executes the tool and persists its completed state before running compaction
      sessionContextMessages = [
        {
          id: "msg_asst_1",
          type: "assistant",
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "subagent",
              state: {
                status: "completed",
                input: { description: "Analyze thread" },
                content: [{ type: "text", text: "Subagent launched: ses_child_123" }],
              },
            },
          ],
        },
      ]

      // OpenCode runs mid-turn compaction (e.g. due to a large custom buffer)
      const midCompact = await bridge.compactSession("ses-v2-midcompact", {
        modelID: "gemini-4-neon",
        fallbackSummary: "mid-turn checkpoint",
      })
      expect(midCompact.deferred).toBe(true)

      // OpenCode inserts the compaction boundary (hiding msg_asst_1 from later context)
      // and calls doStream with ONLY a `<conversation-checkpoint>` user message (no role:"tool"!)
      sessionContextMessages = []
      const checkpointPrompt = [
        {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: "<conversation-checkpoint>\n<summary>\nmid-turn checkpoint\n</summary>\n<recent-context>\n[User]: Analyze exports\n[Assistant tool call]: subagent\n[Tool result]: Subagent launched: ses_child_123\n</recent-context>\n</conversation-checkpoint>",
            },
          ],
        },
      ]
      expect(extractCompactionCheckpointFingerprints(checkpointPrompt).length).toBeGreaterThan(0)
      expect(isCompactionCheckpointOnlyPrompt(checkpointPrompt)).toBe(true)

      const { stream: s2 } = await model.doStream({
        prompt: checkpointPrompt,
        headers: { "x-opencode-session-id": "ses-v2-midcompact" },
      } as any)
      await new Promise((r) => setTimeout(r, 15))
      finishMainPrompt()
      const parts2 = await readAllParts(s2)

      // Existing turn continued seamlessly: tool result delivered, zero cancel, zero "Continue."!
      expect(receivedMcpResult).toEqual({
        content: [{ type: "text", text: "Subagent launched: ses_child_123" }],
        isError: false,
      })
      expect(harness.cancelled).toEqual([])
      expect(parts2.some((p) => p.type === "text-delta" && p.delta === "Completed without duplicate spawn.")).toBe(true)

      // Deferred native /compact now runs cleanly right after turn stop
      await compactStarted
      expect(harness.prompts.map((p) => p.text)).toEqual(["Analyze exports", "/compact"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("delivers recovered mid-turn compaction tool result cleanly before steering when a new user message follows the checkpoint", async () => {
    const fake = createFakeCtx()
    let sessionContextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(sessionContextMessages)

    let harness!: FakeProcHarness
    let receivedMcpResult: any
    let prompt1Cancelled = false
    let releasePrompt1: (() => void) | undefined

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              return { stopReason: "end_turn" }
            }
            if (text === "Switch focus to file B") {
              h.emitUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Switched to B." },
              })
              return { stopReason: "end_turn" }
            }
            await new Promise((r) => setTimeout(r, 5))
            receivedMcpResult = await (bridge as any).handleIncomingMcpCall(
              "ses-v2-midcompact-steer",
              "execute",
              { code: "return 42" },
              new AbortController().signal,
            )
            if (!prompt1Cancelled) {
              await new Promise<void>((r) => {
                releasePrompt1 = r
              })
            }
            return { stopReason: "cancelled" }
          },
        })
        const origCancel = harness.proc.cancel
        harness.proc.cancel = async (sid: string) => {
          const ok = await origCancel(sid)
          prompt1Cancelled = true
          releasePrompt1?.()
          return ok
        }
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode("ses-v2-midcompact-steer", true)
      bridge.updateContextSnapshot("ses-v2-midcompact-steer", {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")

      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Analyze file A" }] }],
        headers: { "x-opencode-session-id": "ses-v2-midcompact-steer" },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")

      sessionContextMessages = [
        {
          id: "msg_asst_1",
          type: "assistant",
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              state: {
                status: "completed",
                input: { code: "return 42" },
                content: [{ type: "text", text: "42" }],
              },
            },
          ],
        },
      ]

      await bridge.compactSession("ses-v2-midcompact-steer", {
        modelID: "gemini-4-neon",
        fallbackSummary: "mid-turn checkpoint",
      })
      sessionContextMessages = []

      const steerAfterCheckpointPrompt = [
        {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: "<conversation-checkpoint>\n<summary>\nmid-turn checkpoint\n</summary>\n</conversation-checkpoint>",
            },
          ],
        },
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: "Switch focus to file B" }],
        },
      ]
      expect(extractCompactionCheckpointFingerprints(steerAfterCheckpointPrompt).length).toBeGreaterThan(0)
      expect(isCompactionCheckpointOnlyPrompt(steerAfterCheckpointPrompt)).toBe(false)

      const { stream: s2 } = await model.doStream({
        prompt: steerAfterCheckpointPrompt,
        headers: { "x-opencode-session-id": "ses-v2-midcompact-steer" },
      } as any)
      const parts2 = await readAllParts(s2)

      // Recovered tool result was delivered cleanly (not failed with "Superseded by new prompt")
      expect(receivedMcpResult).toEqual({
        content: [{ type: "text", text: "42" }],
        isError: false,
      })
      expect(parts2.some((p) => p.type === "text-delta" && p.delta === "Switched to B.")).toBe(true)
      // Deferred /compact ran cleanly before the steered prompt, and only the steer text was sent
      expect(harness.prompts.map((p) => p.text)).toEqual([
        "Analyze file A",
        "/compact",
        "Switch focus to file B",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each(["active", "idle"])("adopts a cached %s summary at a later relay boundary without cancelling or replaying", async (mode) => {
    const { ctx } = createFakeCtx()
    // The cached checkpoint hides the whole tool batch; there is no second hook.
    ctx.session.context = () => Effect.succeed([])
    const sessionID = `ses-cached-${mode}`
    const headers = { "x-opencode-session-id": sessionID }
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
    const results: any[] = []
    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(ctx, "/tmp", undefined, {
      readPreamble: () => undefined,
      readLatestCheckpointSummary: () => "native summary",
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.28",
          onPrompt: async (_sid, blocks) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "dispatch" || (text === "prepare" && mode === "active")) {
              const calls = text === "dispatch" ? ["send", "read"] : ["prepare"]
              results.push(...await Promise.all(calls.map((code) =>
                bridge["handleIncomingMcpCall"](sessionID, "execute", { code }, new AbortController().signal),
              )))
            }
            return { stopReason: "end_turn", usage: { inputTokens: 490_000, outputTokens: 125 } }
          },
        })
        return harness.proc
      },
    })
    try {
      await bridge.setCodeMode(sessionID, true)
      bridge.updateContextSnapshot(sessionID, {
        systemText: "", agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const step = async (...prompt: any[]) => readAllParts((await model.doStream({ prompt, headers })).stream)
      const first = await step(user("prepare"))
      const cached = await bridge.compactSession(sessionID, { fallbackSummary: "local summary" })
      expect(cached.summary).toBe(mode === "active" ? "local summary" : "native summary")
      if (mode === "active") {
        const id = first.find((p) => p.type === "tool-call").toolCallId
        bridge.handleToolResult(sessionID, id, { content: [{ type: "text", text: "earlier" }] }, false)
        const prepared = await step(user("prepare"), { role: "tool", content: [
          { type: "tool-result", toolCallId: id, toolName: "execute", output: { type: "text", value: "direct" } },
        ] })
        expect(results[0].content[0].text).toBe("direct")
        expect(prepared.find((p) => p.type === "finish").usage.inputTokens.total).toBe(490_000)
        expect(harness.prompts.map((p) => p.text)).toEqual(["prepare"])
      }
      await step(user("intervening"))
      const batch = (await step(user("dispatch"))).filter((p) => p.type === "tool-call")
      expect(batch).toHaveLength(2)
      const [a, b] = batch.map((p) => p.toolCallId)
      bridge.handleToolResult("unrelated", a, { error: { message: "wrong session" } }, true)
      bridge.handleToolResult(sessionID, b, { error: { message: "read denied" } }, true)
      bridge.handleToolResult(sessionID, a, { content: [{ type: "text", text: "sent once" }] }, false)
      const cp = user(`<conversation-checkpoint><summary>${cached.summary}</summary>\n<recent-context>` +
        "[Assistant tool call]: execute\n[Tool result]: truncated\n</recent-context></conversation-checkpoint>")
      const done = await step(cp)
      expect(results.slice(-2)).toEqual([
        { content: [{ type: "text", text: "sent once" }], isError: false },
        { content: [{ type: "text", text: "read denied" }], isError: true },
      ])
      expect(done.find((p) => p.type === "finish").usage.inputTokens.total).toBe(0)
      await step(cp, user("next"))
      await step(cp, user("again"))
      expect(harness.cancelled).toEqual([])
      expect(harness.prompts.map((p) => p.text)).toEqual([
        "prepare", ...(mode === "idle" ? ["/compact"] : []), "intervening", "dispatch", "/compact", "next", "again",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("syncs native /compact once when OpenCode belatedly adopts a cached background compaction checkpoint after intervening prompts", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp/test-adopted-compact", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readUsageDbBaseline: () => undefined,
      readCheckpointStepBaseline: () => 10,
      readLatestCheckpointSummary: () => "Cached 21:10 summary",
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.25",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSessionId, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              h.emitUpdate(acpSessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted." } })
              return { stopReason: "end_turn" }
            }
            h.emitUpdate(acpSessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply:${text}` } })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "ses-adopted-bg-compact" }

      // Turn 1: normal prompt
      const t1 = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
        headers,
      } as any)
      await readAllParts(t1.stream)

      // OpenCode runs background pre-compaction while idle -> agy runs /compact #1,
      // but OpenCode only caches the summary and does NOT inject <conversation-checkpoint> yet.
      const bgCompact = await bridge.compactSession("ses-adopted-bg-compact", {
        modelID: "gemini-4-neon",
        fallbackSummary: "fallback",
      })
      expect(bgCompact.compactedNative).toBe(true)

      // Turn 2: intervening prompt WITHOUT <conversation-checkpoint> (context grows back up)
      const t2 = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "Reply:Turn 1" }], providerOptions: { "antigravity-acp": { acp: true } } },
          { role: "user", content: [{ type: "text", text: "Turn 2" }] },
        ],
        headers,
      } as any)
      await readAllParts(t2.stream)

      // Turn 3: OpenCode hits overflow later and belatedly adopts the cached 21:10 summary
      // WITHOUT calling compactSession again. Bridge must sync native /compact BEFORE Turn 3
      // so agy does not stay at high occupancy and trigger a second back-to-back compaction.
      const t3 = await model.doStream({
        prompt: [
          {
            role: "user",
            content: [{
              type: "text",
              text: "<conversation-checkpoint>\n<summary>\nCached 21:10 summary\n</summary>\n</conversation-checkpoint>",
            }],
          },
          { role: "user", content: [{ type: "text", text: "Turn 3" }] },
        ],
        headers,
      } as any)
      await readAllParts(t3.stream)

      // Turn 4: same compaction boundary (even with updated recent-context) must NOT re-compact
      const t4 = await model.doStream({
        prompt: [
          {
            role: "user",
            content: [{
              type: "text",
              text: "<conversation-checkpoint>\n<summary>\nCached 21:10 summary\n</summary>\n<recent-context>[User]: Turn 3</recent-context>\n</conversation-checkpoint>",
            }],
          },
          { role: "assistant", content: [{ type: "text", text: "Reply:Turn 3" }], providerOptions: { "antigravity-acp": { acp: true } } },
          { role: "user", content: [{ type: "text", text: "Turn 4" }] },
        ],
        headers,
      } as any)
      await readAllParts(t4.stream)

      expect(harness.prompts.map((p) => p.text)).toEqual([
        "Turn 1",
        "/compact",
        "Turn 2",
        "/compact",
        "Turn 3",
        "Turn 4",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("normal immediate post-compaction turn and resumed persisted session with prior checkpoint do NOT double-compact", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp/test-normal-compact", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readUsageDbBaseline: () => undefined,
      readCheckpointStepBaseline: () => 5,
      readLatestCheckpointSummary: () => "Fresh summary",
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.25",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSessionId, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            h.emitUpdate(acpSessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Ok:${text}` } })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "ses-normal-compact" }

      // Turn 1 -> idle compact -> immediate Turn 2 with checkpoint -> Turn 3 with same checkpoint
      await readAllParts((await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
        headers,
      } as any)).stream)

      await bridge.compactSession("ses-normal-compact", {
        modelID: "gemini-4-neon",
        fallbackSummary: "fallback",
      })

      await readAllParts((await model.doStream({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "<conversation-checkpoint><summary>Fresh summary</summary></conversation-checkpoint>" }],
          },
          { role: "user", content: [{ type: "text", text: "Turn 2" }] },
        ],
        headers,
      } as any)).stream)

      await readAllParts((await model.doStream({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "<conversation-checkpoint><summary>Fresh summary</summary></conversation-checkpoint>" }],
          },
          { role: "assistant", content: [{ type: "text", text: "Ok:Turn 2" }], providerOptions: { "antigravity-acp": { acp: true } } },
          { role: "user", content: [{ type: "text", text: "Turn 3" }] },
        ],
        headers,
      } as any)).stream)

      expect(harness.prompts.map((p) => p.text)).toEqual([
        "Turn 1",
        "/compact",
        "Turn 2",
        "Turn 3",
      ])
    } finally {
      await bridge.disposeAll()
    }

    // Resumed persisted session after restart whose history already has an older checkpoint
    // must NOT spuriously trigger /compact on its first turn.
    const resumeFake = createFakeCtx()
    resumeFake.store.set("antigravity-acp:session:ses-resumed-cp", "persisted-acp-1")
    let resumeHarness!: FakeProcHarness
    const resumeBridge = new SessionBridgeManager(resumeFake.ctx, "/tmp/test-resumed-compact", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readUsageDbBaseline: () => undefined,
      createProc: (opts) => {
        resumeHarness = createFakeProc(opts, {
          agentVersion: "1.5.25",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSessionId, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            h.emitUpdate(acpSessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Resumed:${text}` } })
            return { stopReason: "end_turn" }
          },
        })
        return resumeHarness.proc
      },
    })

    try {
      const model = resumeBridge.createLanguageModel("gemini-4-neon")
      await readAllParts((await model.doStream({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "<conversation-checkpoint><summary>Old persisted summary</summary></conversation-checkpoint>" }],
          },
          { role: "user", content: [{ type: "text", text: "After restart" }] },
        ],
        headers: { "x-opencode-session-id": "ses-resumed-cp" },
      } as any)).stream)

      expect(resumeHarness.prompts.map((p) => p.text)).toEqual(["After restart"])
    } finally {
      await resumeBridge.disposeAll()
    }
  })

  test("belatedly adopted compaction checkpoint on older agy (< 1.3.5) rotates cleanly via softResetForHandoff", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp/test-old-adopted", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readUsageDbBaseline: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.3.4",
          onPrompt: async (acpSessionId, blocks, h) => {
            h.emitUpdate(acpSessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Ok:${acpSessionId}` } })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "ses-old-adopted" }

      // Turn 1
      await readAllParts((await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
        headers,
      } as any)).stream)

      // Idle background compaction on older agy rotates to fresh session #2 and records summary fp
      const bg = await bridge.compactSession("ses-old-adopted", {
        modelID: "gemini-4-neon",
        fallbackSummary: "Adopted summary",
      })
      expect(bg.compactedNative).toBe(false)

      // Turn 2: intervening prompt WITHOUT the cached checkpoint yet
      await readAllParts((await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "Ok" }], providerOptions: { "antigravity-acp": { acp: true } } },
          { role: "user", content: [{ type: "text", text: "Turn 2" }] },
        ],
        headers,
      } as any)).stream)
      const secondAcpId = harness.prompts[1].sessionId

      // Turn 3: OpenCode belatedly adopts the cached summary -> rotates to fresh session #3
      await readAllParts((await model.doStream({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "<conversation-checkpoint><summary>Adopted summary</summary></conversation-checkpoint>" }],
          },
          { role: "user", content: [{ type: "text", text: "Turn 3" }] },
        ],
        headers,
      } as any)).stream)

      expect(harness.prompts.some((p) => p.text === "/compact")).toBe(false)
      expect(harness.prompts).toHaveLength(3)
      expect(harness.prompts[2].sessionId).not.toBe(secondAcpId)
      expect(harness.prompts[2].text).toContain("Adopted summary")
      expect(harness.prompts[2].text).toContain("Turn 3")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("mid-turn compaction with an externally supplied summary still defers native /compact on adoption", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.23",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") return { stopReason: "end_turn" }
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "working" },
            })
            await new Promise<void>((r) => {
              finishMainPrompt = r
            })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })
    try {
      const sid = "ses-mid-external-summary"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object" } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Do work" }] }],
        headers,
      } as any)
      const partsPromise = readAllParts(stream)
      for (let i = 0; i < 100 && harness.prompts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(harness.prompts.map((p) => p.text)).toEqual(["Do work"])
      const active = (bridge as any).sessions.get(sid).activeTurn
      active.dispatchedCallIds.add("call-1")

      const externalSummary = "external summary from another compaction hook"
      const mid = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback summary",
        adoptedSummary: externalSummary,
      })
      expect(mid).toEqual({
        summary: "local fallback summary",
        compactedNative: false,
        deferred: true,
      })
      bridge.handleCompactionEnded(sid, externalSummary)
      expect((bridge as any).sessions.get(sid).pendingNativeCompact).toBe(true)
      active.dispatchedCallIds.delete("call-1")

      finishMainPrompt()
      await partsPromise
      for (let i = 0; i < 100 && !harness.prompts.some((p) => p.text === "/compact"); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(harness.prompts.map((p) => p.text)).toEqual(["Do work", "/compact"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("switching back to ACP right after a non-ACP compaction rotates via handoff instead of resuming stale ACP session or stripping checkpoint", async () => {
    const fake = createFakeCtx()
    const sid = "ses-non-acp-compaction-switch"
    const staleAcpId = "acp-stale-morning"
    fake.store.set(`antigravity-acp:session:${sid}`, staleAcpId)

    let contextMessages: any[] = [
      {
        id: "msg-cmp-magpie",
        type: "compaction",
        status: "completed",
        reason: "manual",
        model: { providerID: "magpie", id: "group/gemini-4-neon", variant: "xhigh" },
        summary: "Magpie 5.5h work summary",
      },
      {
        id: "msg-sw",
        type: "model-switched",
        model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
        previous: { providerID: "magpie", id: "group/gemini-4-neon" },
      },
      { id: "msg-u1", type: "user", text: "tga-node-dev 环境不能测么" },
      // Real OpenCode writes an empty in-progress assistant placeholder on
      // `session.step.started` before `doStream` streams output; it must never
      // mask the preceding non-ACP compaction!
      {
        id: "msg-acp-pending-1",
        type: "assistant",
        model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
        content: [],
      },
    ]
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp/test-non-acp-compact-switch", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      pluginConfig: resolvePluginConfig({ contextLimit: "500k" }, {}),
      createProc: (opts) => {
        harness = createFakeProc(opts, { agentVersion: "1.5.31" })
        return harness.proc
      },
    })
    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }
      const checkpointText =
        "<conversation-checkpoint><summary>Magpie 5.5h work summary</summary><recent-context>[Assistant]: 来得及</recent-context></conversation-checkpoint>"

      // Turn 1 after switch: prompt has NO role:"assistant" (folded into checkpoint).
      // Must NOT resume `acp-stale-morning` and must NOT strip the magpie checkpoint.
      const { stream: s1 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: checkpointText }] },
          { role: "user", content: [{ type: "text", text: "tga-node-dev 环境不能测么" }] },
        ],
        headers,
      } as any)
      await readAllParts(s1)

      expect(harness.resumeCalls).toEqual([])
      expect(harness.newSessionCalls).toHaveLength(1)
      expect(harness.prompts).toHaveLength(1)
      expect(harness.prompts[0].sessionId).toBe("acp-sess-1")
      expect(harness.prompts[0].text).toContain("Magpie 5.5h work summary")
      expect(harness.prompts[0].text).toContain("tga-node-dev 环境不能测么")
      expect(fake.store.get(`antigravity-acp:session:${sid}`)).toBe("acp-sess-1")

      // Turn 2 on ACP: now an ACP assistant turn follows the magpie compaction,
      // so the session stays on `acp-1` cleanly without re-rotating.
      contextMessages = [
        ...contextMessages,
        {
          id: "msg-acp-1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          content: [{ type: "text", text: "能测" }],
          native: { acp: true },
        },
        { id: "msg-u2", type: "user", text: "那就在 dev 测" },
      ]
      const { stream: s2 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: checkpointText }] },
          { role: "user", content: [{ type: "text", text: "tga-node-dev 环境不能测么" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "能测" }],
            providerOptions: { "antigravity-acp": { acp: true } },
          },
          { role: "user", content: [{ type: "text", text: "那就在 dev 测" }] },
        ],
        headers,
      } as any)
      await readAllParts(s2)

      expect(harness.newSessionCalls).toHaveLength(1)
      expect(harness.prompts).toHaveLength(2)
      expect(harness.prompts[1].sessionId).toBe("acp-sess-1")
      expect(harness.prompts[1].text).toBe("那就在 dev 测")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("non-ACP compaction.ended event and ACP compactSession after non-ACP turns rotate cleanly instead of reusing stale ACP trajectory", async () => {
    const fake = createFakeCtx()
    const sidLive = "ses-non-acp-ended-event"
    const sidColdCompact = "ses-cold-compact-diverged"
    fake.store.set(`antigravity-acp:session:${sidColdCompact}`, "acp-cold-stale")
    fake.ctx.session.context = ({ sessionID }: any) =>
      Effect.succeed(
        sessionID === sidColdCompact
          ? [
              {
                id: "m-magpie",
                type: "assistant",
                model: { providerID: "magpie", id: "group/gemini-4-neon" },
                content: [{ type: "text", text: "Magpie reply" }],
              },
            ]
          : [],
      )

    let harness!: FakeProcHarness
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp/test-non-acp-ended", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, { agentVersion: "1.5.31" })
        return harness.proc
      },
    })
    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      // 1. Live ACP session receives a non-ACP compaction.ended event (without ctx.session.context)
      await readAllParts(
        (
          await model.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Morning ACP turn" }] }],
            headers: { "x-opencode-session-id": sidLive },
          } as any)
        ).stream,
      )
      expect(harness.newSessionCalls).toHaveLength(1)

      bridge.handleCompactionEnded(sidLive, "magpie summary", {
        providerID: "magpie",
        id: "group/gemini-4-neon",
      })
      await readAllParts(
        (
          await model.doStream({
            prompt: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "<conversation-checkpoint><summary>magpie summary</summary></conversation-checkpoint>",
                  },
                ],
              },
              { role: "user", content: [{ type: "text", text: "Back on ACP" }] },
            ],
            headers: { "x-opencode-session-id": sidLive },
          } as any)
        ).stream,
      )
      expect(harness.newSessionCalls).toHaveLength(2)
      expect(harness.prompts[1].sessionId).toBe("acp-sess-2")
      expect(harness.prompts[1].text).toContain("magpie summary")
      expect(harness.prompts[1].text).toContain("Back on ACP")

      // 2. Cold session diverged by non-ACP turns: calling compactSession on ACP
      // clears stored stale id instead of running `/compact` against it.
      const res = await bridge.compactSession(sidColdCompact, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local summary including magpie turn",
      })
      expect(res).toEqual({
        summary: "local summary including magpie turn",
        compactedNative: false,
      })
      expect(fake.store.has(`antigravity-acp:session:${sidColdCompact}`)).toBe(false)
      expect(harness.prompts.some((p) => p.text === "/compact")).toBe(false)

      // 3. Authoritative ACP-only ctx.session.context overrides heuristic
      // hasUnseenNonAcpHistory (e.g. compaction hook messages missing providerMetadata).
      fake.ctx.session.context = () =>
        Effect.succeed([
          { id: "m-u-live", type: "user", text: "Back on ACP" },
          {
            id: "m-a-live",
            type: "assistant",
            model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
            content: [{ type: "text", text: "done" }],
            finish: "stop",
          },
        ])
      const acpCompact = await bridge.compactSession(sidLive, {
        modelID: "gemini-4-neon",
        fallbackSummary: "acp fallback",
        hasUnseenNonAcpHistory: true,
      })
      expect(acpCompact.compactedNative).toBe(true)
      expect(harness.prompts.some((p) => p.text === "/compact")).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("handleCompactionEnded flushes native /compact when a deferred background compaction is adopted while idle or during a pure native-tool turn", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishTurn!: () => void

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp/test-idle-adopt-compact", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.31",
          onPrompt: async (_sid, blocks) => {
            if (blocks[0]?.text === "Work turn 1" || blocks[0]?.text === "Work turn 2") {
              await new Promise<void>((r) => {
                finishTurn = r
              })
            }
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })
    try {
      const sid = "ses-idle-adopt"
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }

      // Scenario A: deferred mid-turn compaction adopted AFTER turn settles (idle)
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Work turn 1" }] }],
        headers,
      } as any)
      const p1 = readAllParts(s1)
      for (let i = 0; i < 100 && harness.prompts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }

      const deferred1 = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "cached background summary #1",
      })
      expect(deferred1.deferred).toBe(true)

      // Turn finishes before compaction is adopted; no /compact yet
      finishTurn()
      await p1
      expect(harness.prompts.map((p) => p.text)).toEqual(["Work turn 1"])

      // User clicks manual compact while idle -> host adopts cached summary and emits ended
      bridge.handleCompactionEnded(sid, deferred1.summary, {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      for (let i = 0; i < 100 && !harness.prompts.some((p) => p.text === "/compact"); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(harness.prompts.map((p) => p.text)).toEqual(["Work turn 1", "/compact"])

      // Repeating handleCompactionEnded for an already-compacted idle compact must NOT double-compact
      const idleCompact = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "already compacted summary",
      })
      bridge.handleCompactionEnded(sid, idleCompact.summary, {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(harness.prompts.filter((p) => p.text === "/compact")).toHaveLength(1)

      // Scenario B: pure native-tool active turn (dispatchedCallIds is empty) adopts mid-turn
      const { stream: s2 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Work turn 2" }] }],
        headers,
      } as any)
      const p2 = readAllParts(s2)
      for (let i = 0; i < 100 && harness.prompts.length < 3; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      const deferred2 = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "cached background summary #2",
      })
      expect(deferred2.deferred).toBe(true)
      // dispatchedCallIds is empty (pure native turn) -> still defers & flushes at turn end
      bridge.handleCompactionEnded(sid, deferred2.summary, {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      expect((bridge as any).sessions.get(sid).pendingNativeCompact).toBe(true)
      finishTurn()
      await p2
      for (let i = 0; i < 100 && harness.prompts.filter((p) => p.text === "/compact").length < 2; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(harness.prompts.map((p) => p.text)).toEqual([
        "Work turn 1",
        "/compact",
        "Work turn 2",
        "/compact",
      ])

      // Scenario C: parked proc (acpSessionId/proc cleared while idle) still arms
      // pendingNativeCompact on idle adoption so the next resumed turn compacts.
      const sess = (bridge as any).sessions.get(sid)
      sess.unobservedCompactionSummaryFp = hashCompactionSummary("parked cached summary")
      sess.unobservedCompactionDeferred = true
      sess.proc = undefined
      sess.acpSessionId = undefined
      sess.acpSessionHasDispatchedPrompt = undefined
      bridge.handleCompactionEnded(sid, "parked cached summary", {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      expect(sess.pendingNativeCompact).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("P1-4: mid-turn AGY checkpoint clears suppressContextOverflowUsage and pendingNativeCompact, while initial undefined -> N preserves suppression", async () => {
    const fake = createFakeCtx()
    let harness!: FakeProcHarness
    let finishTurn!: () => void
    let liveCheckpointIdx: number | undefined = 5
    let dbStep = 0

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => liveCheckpointIdx,
      readUsageDbBaseline: () => 0,
      readUsageDbDeltaWithCursor: (_sid, cursor) => {
        if (dbStep <= (cursor ?? 0)) return undefined
        if (dbStep === 1) {
          return {
            maxIdx: 1,
            usage: { inputTokens: 480_000, cachedReadTokens: 20_000, outputTokens: 500, thoughtTokens: 0 },
          }
        }
        return {
          maxIdx: dbStep,
          usage: { inputTokens: 2_500, cachedReadTokens: 31_000, outputTokens: 400, thoughtTokens: 50 },
        }
      },
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.5.31",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") return { stopReason: "end_turn" }
            await new Promise<void>((r) => {
              finishTurn = r
            })
            h.emitUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok" },
            })
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      const model = bridge.createLanguageModel("gemini-4-neon")
      const sid = "ses-p1-4-checkpoint"
      const headers = { "x-opencode-session-id": sid }

      // Part (a): mid-turn AGY checkpoint advancement (5 -> 12) clears suppression & pendingNativeCompact
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
        headers,
      } as any)
      const parts1Promise = readAllParts(s1)
      for (let i = 0; i < 100 && harness.prompts.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }

      const deferred1 = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "mid-turn summary 1",
      })
      bridge.handleCompactionEnded(sid, deferred1.summary, {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      const sess = (bridge as any).sessions.get(sid)
      expect(sess.activeTurn.suppressContextOverflowUsage).toBe(true)
      expect(sess.pendingNativeCompact).toBe(true)
      expect(sess.lastCheckpointStepIdx).toBe(5)

      // Pre-compact intermediate relay step: checkpoint has NOT advanced (5 === 5), so input stays suppressed
      dbStep = 1
      const preCompactStep = consumeIntermediateStepUsage((bridge as any).usageHost, sess, sess.activeTurn)
      expect(preCompactStep.inputTokens).toEqual({ total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 })
      expect(preCompactStep.outputTokens.total).toBe(500)
      expect(sess.activeTurn.suppressContextOverflowUsage).toBe(true)
      expect(sess.pendingNativeCompact).toBe(true)

      // AGY internally auto-compacts mid-turn (step_type = 23 advances 5 -> 12):
      // intermediate step usage clears suppression & pendingNativeCompact and reports real post-compact occupancy
      liveCheckpointIdx = 12
      dbStep = 2
      const postCompactStep = consumeIntermediateStepUsage((bridge as any).usageHost, sess, sess.activeTurn)
      expect(postCompactStep.inputTokens.noCache).toBe(2_500)
      expect(postCompactStep.inputTokens.cacheRead).toBe(31_000)
      expect(sess.activeTurn.suppressContextOverflowUsage).toBe(false)
      expect(sess.pendingNativeCompact).toBe(false)
      expect(sess.lastCheckpointStepIdx).toBe(12)

      // Also verify resolveTurnUsage clears suppression & pendingNativeCompact when checkpoint advances before stop
      sess.activeTurn.suppressContextOverflowUsage = true
      sess.pendingNativeCompact = true
      liveCheckpointIdx = 15
      dbStep = 3
      finishTurn()
      const parts1 = await parts1Promise
      const fin1 = parts1.find((p) => p.type === "finish")
      expect(fin1.usage.inputTokens.noCache).toBe(2_500)
      expect(fin1.usage.inputTokens.cacheRead).toBe(31_000)
      expect(sess.pendingNativeCompact).toBe(false)
      expect(sess.lastCheckpointStepIdx).toBe(15)

      // No redundant post-turn /compact was dispatched!
      await new Promise((r) => setTimeout(r, 25))
      expect(harness.prompts.map((p) => p.text)).toEqual(["Turn 1"])

      // Part (b): initializing lastCheckpointStepIdx from undefined -> 12 must NOT prematurely clear suppression
      sess.lastCheckpointStepIdx = undefined
      dbStep = 1
      const { stream: s2 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 2" }] }],
        headers,
      } as any)
      const parts2Promise = readAllParts(s2)
      for (let i = 0; i < 100 && harness.prompts.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      // Reset back to undefined right before mid-turn deferral to isolate the undefined -> N path
      sess.lastCheckpointStepIdx = undefined
      const deferred2 = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "mid-turn summary 2",
      })
      bridge.handleCompactionEnded(sid, deferred2.summary, {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      expect(sess.activeTurn.suppressContextOverflowUsage).toBe(true)
      expect(sess.pendingNativeCompact).toBe(true)

      // Baseline is still 15 (initializing undefined -> 15, NOT an advancement)
      liveCheckpointIdx = 15
      dbStep = 4
      finishTurn()
      const parts2 = await parts2Promise
      const fin2 = parts2.find((p) => p.type === "finish")
      // Input/cache usage stays suppressed (0) and deferred /compact runs at turn end
      expect(fin2.usage.inputTokens).toEqual({
        total: 0,
        noCache: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })
      expect(fin2.usage.outputTokens.total).toBe(400)
      expect(sess.lastCheckpointStepIdx).toBe(15)
      for (let i = 0; i < 100 && !harness.prompts.some((p) => p.text === "/compact"); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(harness.prompts.map((p) => p.text)).toEqual(["Turn 1", "Turn 2", "/compact"])
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("Plan A + Plan B: background precompute anti-poisoning & foreground relay drain compaction", () => {
  const mkAssistant = (
    id: string,
    opts?: {
      readonly text?: string
      readonly reasoning?: string
      readonly toolStatus?: "completed" | "error" | "running"
      readonly executed?: boolean
      readonly tokens?: {
        readonly input?: number
        readonly output?: number
        readonly reasoning?: number
        readonly cache?: { readonly read?: number; readonly write?: number }
      }
      readonly error?: unknown
      readonly providerID?: string
      readonly localStatus?: boolean
    },
  ): any => ({
    id,
    type: "assistant",
    model: { providerID: opts?.providerID ?? "antigravity-acp", id: "gemini-4-neon" },
    ...(opts?.error ? { error: opts.error } : {}),
    ...(opts?.localStatus ? { native: { "antigravity-acp": { localStatus: true } } } : {}),
    tokens: {
      input: opts?.tokens?.input ?? 4_000,
      output: opts?.tokens?.output ?? 200,
      reasoning: opts?.tokens?.reasoning ?? 50,
      cache: {
        read: opts?.tokens?.cache?.read ?? 430_000,
        write: opts?.tokens?.cache?.write ?? 0,
      },
    },
    content: [
      ...(opts?.reasoning ? [{ type: "reasoning", text: opts.reasoning }] : []),
      ...(opts?.text ? [{ type: "text", text: opts.text }] : []),
      ...(opts?.toolStatus || opts?.executed
        ? [
            {
              type: "tool",
              id: `tc_${id}`,
              name: "execute",
              executed: opts?.executed ?? false,
              state: { status: opts?.toolStatus ?? "completed", input: {}, content: [{ type: "text", text: "ok" }] },
            },
          ]
        : []),
    ],
  })

  test("classifyCompactionInvocation distinguishes background precompute, single-assistant compaction #2, running race, foreground, and unknown", () => {
    // 1. Multi-assistant mid-turn background precompute (omits latest measured assistant)
    const ctxMulti = [
      { id: "msg_u1", type: "user" },
      mkAssistant("msg_a1", { text: "first" }),
      mkAssistant("msg_a2", { toolStatus: "completed" }),
    ] as any[]
    expect(
      classifyCompactionInvocation(ctxMulti, [
        { id: "msg_u1", role: "user", content: [] },
        { id: "msg_a1", role: "assistant", content: [] },
      ]),
    ).toBe("background")

    // 2. Compaction #2 single-assistant window: precompute slices before first assistant,
    //    leaving only a synthetic user checkpoint without id -> still "background"
    const ctxSecondCompact = [
      { id: "msg_old_asst", type: "assistant", model: { providerID: "antigravity-acp", id: "gemini-4-neon" }, content: [{ type: "text", text: "old" }], tokens: { input: 5000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } },
      { id: "msg_comp_1", type: "compaction", status: "completed" },
      { id: "msg_u2", type: "user" },
      mkAssistant("msg_a_after_c1", { toolStatus: "completed" }),
    ] as any[]
    expect(
      classifyCompactionInvocation(ctxSecondCompact, [
        { role: "user", content: [{ type: "text", text: "<conversation-checkpoint>...</conversation-checkpoint>" }] },
      ]),
    ).toBe("background")

    // 3. Race where foreground B() wrote status="running" while awaiting a stale forked precompute fiber
    const ctxRaceMulti = [
      ...ctxMulti,
      { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
    ] as any[]
    expect(
      classifyCompactionInvocation(ctxRaceMulti, [
        { id: "msg_u1", role: "user", content: [] },
        { id: "msg_a1", role: "assistant", content: [] },
      ]),
    ).toBe("background")

    const ctxRaceSingle = [
      ...ctxSecondCompact,
      { id: "msg_comp_run2", type: "compaction", status: "running", reason: "auto" },
    ] as any[]
    expect(
      classifyCompactionInvocation(ctxRaceSingle, [
        { role: "system", content: [] },
        { id: "msg_comp_1", role: "user", content: [] },
        { id: "msg_u2", role: "user", content: [] },
      ]),
    ).toBe("background")

    // 3b. Race with synthetic `<conversation-checkpoint>` user message lacking `id`
    expect(
      classifyCompactionInvocation(ctxRaceSingle, [
        { role: "user", content: [{ type: "text", text: "<conversation-checkpoint><summary>old</summary></conversation-checkpoint>" }] },
      ]),
    ).toBe("background")

    // 3c. Code Mode assistant with ONLY a `running` tool call (no text preamble) + `!hasRunningCompaction`:
    //     MUST classify as "background" so mid-tool `precompute` cannot poison cache O!
    const ctxMidRunningTool = [
      { id: "msg_u1", type: "user" },
      mkAssistant("msg_a_running_only", { toolStatus: "running" }),
    ] as any[]
    expect(
      classifyCompactionInvocation(ctxMidRunningTool, [
        { id: "msg_u1", role: "user", content: [] },
      ]),
    ).toBe("background")

    // 4. Foreground compaction with reasoning-only / localStatus / running-tool assistant after last visible assistant
    //    MUST classify as "foreground" (zero false-positive interrupt!)
    const ctxFgWithReasoning = [
      { id: "msg_u1", type: "user" },
      mkAssistant("msg_a1", { text: "visible", tokens: { input: 0, output: 150, reasoning: 0, cache: { read: 0, write: 0 } } }),
      mkAssistant("msg_a_reasoning_only", { reasoning: "internal thought only" }),
      mkAssistant("msg_a_running_tool", { toolStatus: "running" }),
      mkAssistant("msg_a_local", { text: "cooldown", localStatus: true }),
      { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
    ] as any[]
    expect(
      classifyCompactionInvocation(ctxFgWithReasoning, [
        { id: "msg_u1", role: "user", content: [] },
        { id: "msg_a1", role: "assistant", content: [] },
      ]),
    ).toBe("foreground")

    // 5. Fail-safe "unknown" cases: empty context, missing assistant ids, or no running marker + full messages
    expect(classifyCompactionInvocation(undefined, [])).toBe("unknown")
    expect(classifyCompactionInvocation([], [])).toBe("unknown")
    expect(
      classifyCompactionInvocation(ctxRaceMulti, [
        { role: "assistant", content: [] }, // omitted id -> fail-safe "unknown"
      ]),
    ).toBe("unknown")
    expect(
      classifyCompactionInvocation(ctxMulti, [
        { id: "msg_u1", role: "user", content: [] },
        { id: "msg_a1", role: "assistant", content: [] },
        { id: "msg_a2", role: "assistant", content: [] },
      ]),
    ).toBe("unknown")
  })

  test("extractToolResultsFromCompactionMessages decodes @opencode/ai ToolResultPart shapes", () => {
    const msgs = [
      {
        role: "tool",
        content: [
          { type: "tool-result", id: "c_text", name: "execute", result: { type: "text", value: "hello" } },
          { type: "tool-result", id: "c_json", name: "execute", result: { type: "json", value: { ok: true } } },
          {
            type: "tool-result",
            id: "c_err",
            name: "execute",
            result: { type: "error", value: { error: { message: "boom" }, content: [] } },
          },
          {
            type: "tool-result",
            id: "c_content",
            name: "execute",
            result: {
              type: "content",
              value: [
                { type: "text", text: "caption" },
                { type: "file", uri: "media:abc", mime: "image/png", name: "shot.png" },
              ],
            },
          },
        ],
      },
    ]
    const out = extractToolResultsFromCompactionMessages(
      msgs,
      new Set(["c_text", "c_json", "c_err", "c_content"]),
    )
    expect(out.get("c_text")).toEqual({ content: [{ type: "text", text: "hello" }], isError: false })
    expect(out.get("c_json")).toEqual({ content: [{ type: "text", text: '{"ok":true}' }], isError: false })
    expect(out.get("c_err")).toEqual({ content: [{ type: "text", text: "boom" }], isError: true })
    expect(out.get("c_content")).toEqual({
      content: [
        { type: "text", text: "caption" },
        { type: "text", text: "[Attached shot.png (image/png)]" },
      ],
      isError: false,
    })
  })

  test("Plan A: speculative background precompute while activeTurn or fresh doStream startup aborts without poisoning cache, while idle precompute runs native /compact", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    let harness!: FakeProcHarness
    let finishMainPrompt!: () => void
    let releaseStartEnsure: (() => void) | undefined
    const blockSecondStart = { active: false }

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => 10,
      readLatestCheckpointSummary: (_sid, minIdx) =>
        minIdx === 10 ? "## 1. Task Overview\nNative AGY summary" : undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (sid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") return { stopReason: "end_turn" }
            if (text === "Turn 1") {
              await new Promise((r) => setTimeout(r, 5))
              await (bridge as any).handleIncomingMcpCall(
                "ses-plan-a",
                "execute",
                { code: "1" },
                new AbortController().signal,
              )
              await new Promise<void>((r) => {
                finishMainPrompt = r
              })
              h.emitUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "done-1" },
              })
              return { stopReason: "end_turn" }
            }
            return { stopReason: "end_turn" }
          },
        })
        const origNewSession = harness.proc.newSession
        harness.proc.newSession = async (...args: any[]) => {
          if (blockSecondStart.active) {
            await new Promise<void>((r) => {
              releaseStartEnsure = r
            })
          }
          return origNewSession(...args)
        }
        const origResumeSession = harness.proc.resumeSession
        harness.proc.resumeSession = async (...args: any[]) => {
          if (blockSecondStart.active) {
            await new Promise<void>((r) => {
              releaseStartEnsure = r
            })
          }
          return origResumeSession(...args)
        }
        return harness.proc
      },
    })

    try {
      const sid = "ses-plan-a"
      await bridge.setCodeMode(sid, true)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }

      // Start Turn 1 -> pauses on relayed execute tool call
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
        headers,
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")
      expect(tc1?.toolName).toBe("execute")

      contextMessages = [
        { id: "msg_u1", type: "user" },
        mkAssistant("msg_a1", { toolStatus: "completed" }),
      ]

      // Speculative background precompute fires while activeTurn is live (omits msg_a1)
      const bgRes = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback should not be used",
        inputMessages: [{ id: "msg_u1", role: "user", content: [] }],
      })
      expect(bgRes.abortedBackground).toBe(true)
      expect(bgRes.compactedNative).toBe(false)
      expect(harness.prompts.map((p) => p.text)).toEqual(["Turn 1"])
      const sess = (bridge as any).sessions.get(sid)
      expect(sess.unobservedCompactionSummaryFp).toBeUndefined()
      expect(sess.activeTurn).toBeDefined()

      // If another plugin already provided adoptedSummary, do NOT abort — keep deferred observation
      const externalRes = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback",
        adoptedSummary: "External Lead summary",
        inputMessages: [{ id: "msg_u1", role: "user", content: [] }],
      })
      expect(externalRes.abortedBackground).toBeUndefined()
      expect(externalRes.deferred).toBe(true)
      expect(sess.unobservedCompactionSummaryFp).toBe(hashCompactionSummary("External Lead summary"))

      // Finish Turn 1 -> session becomes idle
      const { stream: s2 } = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Turn 1" }] },
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: tc1.toolCallId,
                toolName: "execute",
                input: {},
                providerOptions: { "antigravity-acp": { acp: true } },
              },
            ],
          },
          { role: "tool", content: [{ type: "tool-result", toolCallId: tc1.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
        ],
        headers,
      } as any)
      await new Promise((r) => setTimeout(r, 15))
      finishMainPrompt()
      await readAllParts(s2)
      expect(sess.activeTurn).toBeUndefined()
      expect(sess.foregroundTurnCount).toBe(0)

      // Now idle background precompute runs native /compact and returns AGY's real summary!
      const idleBgRes = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback",
        inputMessages: [{ id: "msg_u1", role: "user", content: [] }],
      })
      expect(idleBgRes.abortedBackground).toBeUndefined()
      expect(idleBgRes.compactedNative).toBe(true)
      expect(idleBgRes.summary).toBe("## 1. Task Overview\nNative AGY summary")
      expect(harness.prompts.map((p) => p.text)).toEqual(["Turn 1", "/compact"])

      // Fresh turn startup (foregroundTurnCount > 0 before activeTurn exists):
      // background precompute aborts cleanly instead of stalling doStream
      sess.hasPromptSinceLastCompact = true
      sess.acpSessionId = undefined
      blockSecondStart.active = true
      const turn2Promise = model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Turn 2" }] }],
        headers,
      } as any)
      for (let i = 0; i < 100 && !releaseStartEnsure; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(sess.activeTurn).toBeUndefined()
      expect(sess.foregroundTurnCount).toBe(1)
      const bgDuringStartup = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback",
        inputMessages: [{ id: "msg_u1", role: "user", content: [] }],
      })
      expect(bgDuringStartup.abortedBackground).toBe(true)

      // Unknown classification or empty-summary external result during fresh doStream
      // startup (`foregroundTurnCount > 0 && !activeTurn`) must defer instead of
      // falling into the idle `/compact` or `softResetForHandoff` path!
      const unknownDuringStartup = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "startup unknown fallback",
      })
      expect(unknownDuringStartup.deferred).toBe(true)
      expect(unknownDuringStartup.abortedBackground).toBeUndefined()
      expect(unknownDuringStartup.compactedNative).toBe(false)

      const emptyExtDuringStartup = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "startup ext fallback",
        adoptedSummary: "",
        hasExistingResult: true,
        inputMessages: [{ id: "msg_u1", role: "user", content: [] }],
      })
      expect(emptyExtDuringStartup.deferred).toBe(true)
      expect(emptyExtDuringStartup.abortedBackground).toBeUndefined()
      expect(harness.prompts.filter((p) => p.text === "/compact")).toHaveLength(1)

      releaseStartEnsure!()
      const { stream: s3 } = await turn2Promise
      await readAllParts(s3)
      expect(sess.foregroundTurnCount).toBe(0)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Plan B: foreground compaction at paused Code Mode relay delivers tool result, drains relayed tools (ignoring late noise), cancels prompt, runs native /compact synchronously, and next doStream sends Continue.", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    let harness!: FakeProcHarness
    let receivedMcpResult: any
    let releaseCancelledPrompt: (() => void) | undefined
    let deliveredApiVersionBeforeCompact = 0
    const sid = "ses-plan-b-happy"

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => 20,
      readLatestCheckpointSummary: (_sid, minIdx) =>
        minIdx === 20 ? "## 1. Task Overview\nFresh Plan B native summary" : undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") return { stopReason: "end_turn" }
            if (text === "Run big task") {
              await new Promise((r) => setTimeout(r, 5))
              h.emitUpdate(acpSid, {
                sessionUpdate: "tool_call",
                toolCallId: "acp_relay_1",
                name: "mcp_oc_execute",
                status: "in_progress",
                rawInput: { code: "return 42" },
              })
              receivedMcpResult = await (bridge as any).handleIncomingMcpCall(
                sid,
                "execute",
                { code: "return 42" },
                new AbortController().signal,
              )
              // Emit late noise + a new native tool while handingOffSteer is true:
              // must be ignored while relayedUpdateIds terminal status still drains!
              h.emitUpdate(acpSid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "late-noise-must-be-dropped" },
              })
              h.emitUpdate(acpSid, {
                sessionUpdate: "tool_call",
                toolCallId: "native_late_1",
                name: "run_command",
                status: "in_progress",
                rawInput: { CommandLine: "echo late" },
              })
              h.emitUpdate(acpSid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "acp_relay_1",
                status: "completed",
              })
              await new Promise<void>((r) => {
                releaseCancelledPrompt = r
              })
              return { stopReason: "cancelled" }
            }
            h.emitUpdate(acpSid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `resumed:${text}` },
            })
            return { stopReason: "end_turn" }
          },
        })
        const origCancel = harness.proc.cancel
        harness.proc.cancel = async (acpSid: string) => {
          const ok = await origCancel(acpSid)
          releaseCancelledPrompt?.()
          return ok
        }
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode(sid, true)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }

      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run big task" }] }],
        headers,
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")
      expect(tc1?.toolName).toBe("execute")

      const sess = (bridge as any).sessions.get(sid)
      deliveredApiVersionBeforeCompact = sess.apiInstructionsVersion

      // Authoritative context now has completed tool result + running foreground compaction
      contextMessages = [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 200, reasoning: 0, cache: { read: 468_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              executed: false,
              state: {
                status: "completed",
                input: { code: "return 42" },
                content: [{ type: "text", text: "result=42" }],
              },
            },
          ],
        },
        { id: "msg_comp_running", type: "compaction", status: "running", reason: "auto" },
      ]

      const res = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "local fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [{ type: "text", text: "Run big task" }] },
          { id: "msg_a1", role: "assistant", content: [] },
        ],
      })

      expect(res.compactedNative).toBe(true)
      expect(res.deferred).toBeUndefined()
      expect(res.abortedBackground).toBeUndefined()
      expect(res.summary).toBe("## 1. Task Overview\nFresh Plan B native summary")
      expect(receivedMcpResult).toEqual({
        content: [{ type: "text", text: "result=42" }],
        isError: false,
      })
      expect(harness.cancelled.length).toBe(1)
      expect(sess.activeTurn).toBeUndefined()
      expect(sess.hasPromptSinceLastCompact).toBe(false)
      expect(harness.prompts.map((p) => p.text)).toEqual(["Run big task", "/compact"])

      // OpenCode emits session.compaction.ended -> must NOT double-compact!
      const apiVerAfterCompact = sess.apiInstructionsVersion
      expect(apiVerAfterCompact).toBeGreaterThan(deliveredApiVersionBeforeCompact)
      bridge.handleCompactionEnded(sid, res.summary, {
        providerID: "antigravity-acp",
        id: "gemini-4-neon",
      })
      expect(sess.apiInstructionsVersion).toBe(apiVerAfterCompact + 1)
      await new Promise((r) => setTimeout(r, 20))
      expect(harness.prompts.map((p) => p.text)).toEqual(["Run big task", "/compact"])

      // Next doStream with retained [checkpoint, old user, assistant(tool-call), tool(tool-result)]
      // must send "Continue." (NOT replay "Run big task"!) and NOT double-compact.
      const { stream: s2 } = await model.doStream({
        prompt: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `<conversation-checkpoint>\n<summary>\n${res.summary}\n</summary>\n<recent-context>\n[User]: Run big task\n</recent-context>\n</conversation-checkpoint>`,
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "Run big task" }] },
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: tc1.toolCallId,
                toolName: "execute",
                input: {},
                providerOptions: { "antigravity-acp": { acp: true } },
              },
            ],
          },
          { role: "tool", content: [{ type: "tool-result", toolCallId: tc1.toolCallId, toolName: "execute", output: { type: "text", value: "result=42" } }] },
        ],
        headers,
      } as any)
      const parts2 = await readAllParts(s2)
      expect(parts2.some((p) => p.type === "text-delta" && p.delta === "resumed:Continue.")).toBe(true)
      expect(harness.prompts.map((p) => p.text)).toEqual(["Run big task", "/compact", "Continue."])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Plan B pre-flight guards fall back to deferred compaction without mutating activeTurn (userQuestion, native tools, permissions, forms, missing result, deferHandoffStorage, onAbort mismatch, < 1.3.5)", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    let harness!: FakeProcHarness
    const sid = "ses-plan-b-guards"
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async () => {
            await new Promise((r) => setTimeout(r, 5))
            await (bridge as any).handleIncomingMcpCall(
              sid,
              "execute",
              { code: "1" },
              new AbortController().signal,
            )
            return { stopReason: "end_turn" }
          },
        })
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode(sid, true)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Guard test" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")!
      const sess = (bridge as any).sessions.get(sid)
      const turn = sess.activeTurn
      const inputMessages = [
        { id: "msg_u1", role: "user", content: [] },
        { id: "msg_a1", role: "assistant", content: [] },
      ]
      const makeContext = (toolStatus: "completed" | "running") => [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 465_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              executed: false,
              state: { status: toolStatus, input: {}, content: [{ type: "text", text: "done" }] },
            },
          ],
        },
        { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
      ]

      const expectDeferred = async (label: string) => {
        const res = await bridge.compactSession(sid, {
          modelID: "gemini-4-neon",
          fallbackSummary: `fallback:${label}`,
          inputMessages,
        })
        expect(res.deferred).toBe(true)
        expect(res.compactedNative).toBe(false)
        expect(sess.activeTurn).toBe(turn)
        expect(harness.cancelled).toEqual([])
      }

      // 1. Missing completed tool result (still running)
      contextMessages = makeContext("running")
      await expectDeferred("missing-result")

      // Completed result for subsequent guard checks
      contextMessages = makeContext("completed")

      // 2. Open activeNativeTools
      turn.activeNativeTools.set("nt_1", "bash")
      await expectDeferred("native-tool")
      turn.activeNativeTools.clear()

      // 3. Open pendingPermissionCancels
      const cancelFn = () => {}
      turn.pendingPermissionCancels.add(cancelFn)
      await expectDeferred("permission")
      turn.pendingPermissionCancels.delete(cancelFn)

      // 4. Open pendingForms
      turn.pendingForms = new Map([["form_1", () => {}]])
      await expectDeferred("form")
      turn.pendingForms.clear()

      // 5. deferHandoffStorage === true
      sess.deferHandoffStorage = true
      await expectDeferred("defer-handoff")
      sess.deferHandoffStorage = false

      // 6. nativeCompactSupported === false (older agy)
      sess.nativeCompactSupported = false
      await expectDeferred("unsupported")
      sess.nativeCompactSupported = true

      // 7. userQuestion flag on pendingMcpCall
      const pendingCall = turn.pendingMcpCalls.get(tc1.toolCallId)
      pendingCall.userQuestion = true
      await expectDeferred("user-question")
      pendingCall.userQuestion = false

      // 8. pendingMcpCalls / dispatchedCallIds mismatch (e.g. onAbort removed call)
      turn.pendingMcpCalls.delete(tc1.toolCallId)
      await expectDeferred("aborted-mismatch")
      turn.pendingMcpCalls.set(tc1.toolCallId, pendingCall)

      // 9. pendingDesyncReset or sawTrajectoryDesyncError
      sess.pendingDesyncReset = true
      await expectDeferred("desync-session")
      sess.pendingDesyncReset = false
      turn.sawTrajectoryDesyncError = true
      await expectDeferred("desync-turn")
      turn.sawTrajectoryDesyncError = false
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Plan B handles handleInterrupt during /compact (stopReason=cancelled does not corrupt state) and concurrent doStream barrier", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    const sid = "ses-plan-b-races"
    let releaseCompactPrompt: ((stopReason: string) => void) | undefined
    let compactCancelCount = 0
    let drainStartedResolve: (() => void) | undefined
    const drainStarted = new Promise<void>((r) => {
      drainStartedResolve = r
    })
    let allowRelayDrain: (() => void) | undefined
    let harness!: FakeProcHarness

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => 30,
      readLatestCheckpointSummary: (_sid, minIdx) =>
        minIdx === 30 ? "## 1. Task Overview\nPost-drain summary" : undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSid, blocks, h) => {
            const text = blocks.map((b) => b.text).join("")
            if (text === "/compact") {
              const stopReason = await new Promise<string>((r) => {
                releaseCompactPrompt = r
              })
              return { stopReason }
            }
            if (text === "Race turn") {
              await new Promise((r) => setTimeout(r, 5))
              h.emitUpdate(acpSid, {
                sessionUpdate: "tool_call",
                toolCallId: "acp_race_1",
                name: "mcp_oc_execute",
                status: "in_progress",
                rawInput: { code: "1" },
              })
              await (bridge as any).handleIncomingMcpCall(
                sid,
                "execute",
                { code: "1" },
                new AbortController().signal,
              )
              drainStartedResolve?.()
              await new Promise<void>((r) => {
                allowRelayDrain = r
              })
              h.emitUpdate(acpSid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "acp_race_1",
                status: "completed",
              })
              return { stopReason: "cancelled" }
            }
            h.emitUpdate(acpSid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `after:${text}` },
            })
            return { stopReason: "end_turn" }
          },
        })
        const origCancel = harness.proc.cancel
        harness.proc.cancel = async (acpSid: string) => {
          const sess = (bridge as any).sessions.get(sid)
          if (sess?.compactingNative) {
            compactCancelCount++
            releaseCompactPrompt?.("cancelled")
          }
          return origCancel(acpSid)
        }
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode(sid, true)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }

      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Race turn" }] }],
        headers,
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")!

      const sess = (bridge as any).sessions.get(sid)
      const deliveredApiSentinel = new Map([["openchamber.checkout", "hash_live_v2"]])
      sess.baselineApiHashes = new Map([["openchamber.checkout", "hash_base_v1"]])
      sess.deliveredApiHashes = deliveredApiSentinel

      contextMessages = [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 465_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              executed: false,
              state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
            },
          ],
        },
        { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
      ]

      // Start Plan B foreground compaction; pause mid-drain so a concurrent doStream arrives
      const compactPromise = bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [] },
          { id: "msg_a1", role: "assistant", content: [] },
        ],
      })
      await drainStarted

      // Concurrent doStream arrives while Plan B holds compactingPromise & handingOffSteer=true:
      // must wait on barrier instead of calling handleInterrupt on the draining turn!
      const concurrentTurnPromise = model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Follow-up" }] }],
        headers,
      } as any)

      // Release drain -> enters /compact
      allowRelayDrain!()
      for (let i = 0; i < 100 && !releaseCompactPrompt; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(compactCancelCount).toBe(0)

      // User presses Stop/Esc (handleInterrupt) while /compact is executing -> cancels immediately!
      await bridge.handleInterrupt(sid, "User stopped")
      expect(compactCancelCount).toBe(1)

      const compactRes = await compactPromise
      // Cancelled /compact MUST NOT be treated as compacted or revert D_cur -> S0!
      expect(compactRes.compactedNative).toBe(false)
      expect(sess.hasPromptSinceLastCompact).toBe(true)
      expect(sess.deliveredApiHashes).toBe(deliveredApiSentinel)
      expect(sess.lastNativeCompactFailedAt).toBeUndefined()

      const { stream: s2 } = await concurrentTurnPromise
      const parts2 = await readAllParts(s2)
      expect(parts2.some((p) => p.type === "text-delta" && p.delta === "after:Follow-up")).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Plan B disposes wedged proc when cancelled prompt fails to settle within SETTLING_PROMPT_TIMEOUT_MS", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    const sid = "ses-plan-b-wedged"
    let createdProcs = 0
    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        createdProcs++
        const procNum = createdProcs
        return createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSid, blocks, h) => {
            if (procNum === 1) {
              await new Promise((r) => setTimeout(r, 5))
              await (bridge as any).handleIncomingMcpCall(
                sid,
                "execute",
                { code: "1" },
                new AbortController().signal,
              )
              // Intentionally never resolve (simulates wedged proc after cancel)
              return await new Promise<any>(() => {})
            }
            h.emitUpdate(acpSid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "fresh-after-wedge" },
            })
            return { stopReason: "end_turn" }
          },
        }).proc
      },
    })

    try {
      await bridge.setCodeMode(sid, true)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sid }

      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Wedge turn" }] }],
        headers,
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")!

      contextMessages = [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 465_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              executed: false,
              state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
            },
          ],
        },
        { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
      ]

      const res = await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "wedged fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [] },
          { id: "msg_a1", role: "assistant", content: [] },
        ],
      })
      expect(res.compactedNative).toBe(false)
      const sess = (bridge as any).sessions.get(sid)
      expect(sess.proc).toBeUndefined()
      expect(sess.pendingFreshHandoff).toBe(true)
      expect(sess.hasPromptSinceLastCompact).toBe(false)

      // Next doStream spawns a clean replacement proc instead of looping on the wedged proc
      const { stream: s2 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Continue cleanly" }] }],
        headers,
      } as any)
      const parts2 = await readAllParts(s2)
      expect(createdProcs).toBe(2)
      expect(parts2.some((p) => p.type === "text-delta" && p.delta === "fresh-after-wedge")).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Plan B cleans up without running /compact on stale generation if resetSession fires mid-drain", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    const sid = "ses-plan-b-reset-mid-drain"
    let drainStartedResolve: (() => void) | undefined
    const drainStarted = new Promise<void>((r) => {
      drainStartedResolve = r
    })
    let allowRelayDrain: (() => void) | undefined
    let harness!: FakeProcHarness

    const bridge = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harness = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSid, _blocks, h) => {
            await new Promise((r) => setTimeout(r, 5))
            h.emitUpdate(acpSid, {
              sessionUpdate: "tool_call",
              toolCallId: "acp_reset_1",
              name: "mcp_oc_execute",
              status: "in_progress",
              rawInput: { code: "1" },
            })
            await (bridge as any).handleIncomingMcpCall(
              sid,
              "execute",
              { code: "1" },
              new AbortController().signal,
            )
            drainStartedResolve?.()
            await new Promise<void>((r) => {
              allowRelayDrain = r
            })
            return { stopReason: "cancelled" }
          },
        })
        return harness.proc
      },
    })

    try {
      await bridge.setCodeMode(sid, true)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridge.createLanguageModel("gemini-4-neon")
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Reset race" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")!

      contextMessages = [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 465_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              executed: false,
              state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
            },
          ],
        },
        { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
      ]

      const compactPromise = bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "reset fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [] },
          { id: "msg_a1", role: "assistant", content: [] },
        ],
      })
      await drainStarted

      const resetPromise = bridge.resetSession(sid)
      allowRelayDrain!()
      const [compactRes] = await Promise.all([compactPromise, resetPromise])

      expect(compactRes.compactedNative).toBe(false)
      expect(harness.prompts.map((p) => p.text)).toEqual(["Reset race"])
      const sess = (bridge as any).sessions.get(sid)
      expect(sess.compactingPromise).toBeUndefined()
      expect(sess.foregroundCount).toBe(0)
      expect(sess.activeTurn).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Plan B preserves lossless inline base64 images from hostResult, handles parallel multi-call batches and drain timeout, and rotates without self-deadlock on outcome.unsupported", async () => {
    const fake = createFakeCtx()
    let contextMessages: any[] = []
    fake.ctx.session.context = () => Effect.succeed(contextMessages)

    // Subcase A: lossless image preservation + parallel 2-call batch + drain timeout
    const sidA = "ses-plan-b-image-batch"
    let receivedBatchResults: any[] = []
    let releasePromptA: (() => void) | undefined
    let harnessA!: FakeProcHarness

    const bridgeA = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      relayedToolDrainTimeoutMs: 40,
      readCheckpointStepBaseline: () => 40,
      readLatestCheckpointSummary: (_sid, minIdx) =>
        minIdx === 40 ? "## 1. Task Overview\nImage batch compacted" : undefined,
      createProc: (opts) => {
        harnessA = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSid, blocks, h) => {
            if (blocks[0]?.text === "/compact") return { stopReason: "end_turn" }
            await new Promise((r) => setTimeout(r, 5))
            // Emit relayed tool_call WITHOUT emitting terminal tool_call_update to exercise drain timeout
            h.emitUpdate(acpSid, {
              sessionUpdate: "tool_call",
              toolCallId: "acp_img_never_completes",
              name: "mcp_oc_execute",
              status: "in_progress",
              rawInput: { code: "img" },
            })
            receivedBatchResults = await Promise.all([
              (bridgeA as any).handleIncomingMcpCall(sidA, "execute", { code: "1" }, new AbortController().signal),
              (bridgeA as any).handleIncomingMcpCall(sidA, "execute", { code: "2" }, new AbortController().signal),
            ])
            await new Promise<void>((r) => {
              releasePromptA = r
            })
            return { stopReason: "cancelled" }
          },
        })
        const origCancel = harnessA.proc.cancel
        harnessA.proc.cancel = async (acpSid: string) => {
          const ok = await origCancel(acpSid)
          releasePromptA?.()
          return ok
        }
        return harnessA.proc
      },
    })

    try {
      await bridgeA.setCodeMode(sidA, true)
      bridgeA.updateContextSnapshot(sidA, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridgeA.createLanguageModel("gemini-4-neon")
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Parallel image batch" }] }],
        headers: { "x-opencode-session-id": sidA },
      } as any)
      const parts1 = await readAllParts(s1)
      const toolCalls = parts1.filter((p) => p.type === "tool-call")
      expect(toolCalls).toHaveLength(2)

      // Only 1 of 2 completed -> Plan B must defer without mutating activeTurn!
      contextMessages = [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 465_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: toolCalls[0].toolCallId,
              name: "execute",
              executed: false,
              state: {
                status: "completed",
                input: {},
                content: [
                  { type: "text", text: "screenshot" },
                  { type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw0KGgo=", name: "shot.png" },
                ],
              },
            },
            {
              type: "tool",
              id: toolCalls[1].toolCallId,
              name: "execute",
              executed: false,
              state: { status: "running", input: {} },
            },
          ],
        },
        { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
      ]
      const partialRes = await bridgeA.compactSession(sidA, {
        modelID: "gemini-4-neon",
        fallbackSummary: "partial fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [] },
          { id: "msg_a1", role: "assistant", content: [] },
        ],
      })
      expect(partialRes.deferred).toBe(true)
      expect(harnessA.cancelled).toEqual([])

      // Now BOTH completed; inputMessages also has degraded media:ref file entry for call #1 ->
      // Plan B MUST preserve the lossless base64 image from hostResult instead of downgrading it!
      contextMessages[1].content[1].state = {
        status: "completed",
        input: {},
        content: [{ type: "text", text: "second-ok" }],
      }
      const fullRes = await bridgeA.compactSession(sidA, {
        modelID: "gemini-4-neon",
        fallbackSummary: "batch fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [] },
          { id: "msg_a1", role: "assistant", content: [] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                id: toolCalls[0].toolCallId,
                name: "execute",
                result: {
                  type: "content",
                  value: [
                    { type: "text", text: "screenshot" },
                    { type: "file", uri: "media:deadbeef", mime: "image/png", name: "shot.png" },
                  ],
                },
              },
              {
                type: "tool-result",
                id: toolCalls[1].toolCallId,
                name: "execute",
                result: { type: "text", value: "second-ok" },
              },
            ],
          },
        ],
      })
      expect(fullRes.compactedNative).toBe(true)
      expect(fullRes.summary).toBe("## 1. Task Overview\nImage batch compacted")
      expect(receivedBatchResults[0]).toEqual({
        content: [
          { type: "text", text: "screenshot" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        isError: false,
      })
      expect(receivedBatchResults[1]).toEqual({
        content: [{ type: "text", text: "second-ok" }],
        isError: false,
      })
    } finally {
      await bridgeA.disposeAll()
    }

    // Subcase B: available_commands_update revokes `compact` mid-drain ->
    // softResetForHandoff runs AFTER releasing compactingPromise (fast, zero 2s self-deadlock!)
    const sidB = "ses-plan-b-unsupported-mid-drain"
    let releasePromptB: (() => void) | undefined
    let harnessB!: FakeProcHarness
    const bridgeB = new SessionBridgeManager(fake.ctx, "/tmp", undefined, {
      discoverModels: async () => [],
      readPreamble: () => undefined,
      createProc: (opts) => {
        harnessB = createFakeProc(opts, {
          agentVersion: "1.6.1",
          availableCommands: [{ name: "compact" }],
          onPrompt: async (acpSid, _blocks, h) => {
            await new Promise((r) => setTimeout(r, 5))
            h.emitUpdate(acpSid, {
              sessionUpdate: "tool_call",
              toolCallId: "acp_unsup_1",
              name: "mcp_oc_execute",
              status: "in_progress",
              rawInput: { code: "1" },
            })
            await (bridgeB as any).handleIncomingMcpCall(sidB, "execute", { code: "1" }, new AbortController().signal)
            // Revoke `compact` capability mid-drain!
            h.emitUpdate(acpSid, {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "usage" }],
            })
            h.emitUpdate(acpSid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "acp_unsup_1",
              status: "completed",
            })
            await new Promise<void>((r) => {
              releasePromptB = r
            })
            return { stopReason: "cancelled" }
          },
        })
        const origCancel = harnessB.proc.cancel
        harnessB.proc.cancel = async (acpSid: string) => {
          const ok = await origCancel(acpSid)
          releasePromptB?.()
          return ok
        }
        return harnessB.proc
      },
    })

    try {
      await bridgeB.setCodeMode(sidB, true)
      bridgeB.updateContextSnapshot(sidB, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run", input: { type: "object", properties: {} } } },
      })
      const model = bridgeB.createLanguageModel("gemini-4-neon")
      const { stream: s1 } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Mid-drain unsupported" }] }],
        headers: { "x-opencode-session-id": sidB },
      } as any)
      const parts1 = await readAllParts(s1)
      const tc1 = parts1.find((p) => p.type === "tool-call")!

      contextMessages = [
        { id: "msg_u1", type: "user" },
        {
          id: "msg_a1",
          type: "assistant",
          model: { providerID: "antigravity-acp", id: "gemini-4-neon" },
          tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 465_000, write: 0 } },
          content: [
            {
              type: "tool",
              id: tc1.toolCallId,
              name: "execute",
              executed: false,
              state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
            },
          ],
        },
        { id: "msg_comp_run", type: "compaction", status: "running", reason: "auto" },
      ]

      const t0 = Date.now()
      const resB = await bridgeB.compactSession(sidB, {
        modelID: "gemini-4-neon",
        fallbackSummary: "unsupported fallback",
        inputMessages: [
          { id: "msg_u1", role: "user", content: [] },
          { id: "msg_a1", role: "assistant", content: [] },
        ],
      })
      const elapsedMs = Date.now() - t0
      expect(resB.compactedNative).toBe(false)
      // Must finish well under SETTLING_PROMPT_TIMEOUT_MS (2000ms) — zero self-deadlock!
      expect(elapsedMs).toBeLessThan(1_000)
      const sessB = (bridgeB as any).sessions.get(sidB)
      expect(sessB.pendingFreshHandoff).toBe(true)
      expect(sessB.hasPromptSinceLastCompact).toBe(false)
      expect(sessB.compactingPromise).toBeUndefined()
      expect(sessB.foregroundCount).toBe(0)
    } finally {
      await bridgeB.disposeAll()
    }
  })
})
