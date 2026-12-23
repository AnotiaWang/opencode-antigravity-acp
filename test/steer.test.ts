import { describe, expect, spyOn, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Effect, Scope } from "effect"
import { AcpProcess } from "../src/acp-client.js"
import { deferred, waitUntil } from "./_helpers/async.js"
import { createDeferredProcFactory, type DeferredProcHandle } from "./_helpers/fake-proc.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"
import { readAllParts } from "./_helpers/stream.js"
import { resolvePluginConfig } from "../src/config.js"
import { ACP_PROVIDER_ID, TEXT_ONLY_HANDOFF_HEADER } from "../src/history-sanitizer.js"
import { resolvePromptInput } from "../src/prompt-input.js"
import pluginDef from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeMockCtx(extra: {
  readonly options?: Record<string, unknown>
  readonly permissionAssert?: (input: any) => Effect.Effect<void, unknown>
} = {}) {
  return createMockCtx({
    directory: "/tmp/acp-steer-test",
    enableEvents: true,
    options: extra.options,
    permissionAssert: extra.permissionAssert,
  })
}

type FakeProcHandle = DeferredProcHandle

function createFakeProcFactory(options: {
  readonly autoSettleOnCancel?: boolean
  readonly onAuthenticate?: () => Promise<void>
  readonly onCancel?: (handle: FakeProcHandle, sid: string) => void
  readonly onPromptStart?: (handle: FakeProcHandle, callIndex: number, sid: string, blocks: readonly any[]) => void
} = {}) {
  return createDeferredProcFactory({
    sessionIdPrefix: "acp-steer-sess-",
    initializeCapabilities: { loadSession: true },
    autoSettleOnCancel: options.autoSettleOnCancel !== false,
    onAuthenticate: options.onAuthenticate,
    onCancel: options.onCancel,
    onPrompt: options.onPromptStart
      ? (handle, callIndex, sid, blocks) => options.onPromptStart!(handle, callIndex, sid, blocks)
      : undefined,
  })
}

describe("Steer config & capability capture", () => {
  test("resolvePluginConfig enables steer by default and honors options.steer & ANTIGRAVITY_ACP_STEER", () => {
    expect(resolvePluginConfig(undefined, {}).steerEnabled).toBe(true)
    expect(resolvePluginConfig({ steer: false }, {}).steerEnabled).toBe(false)
    expect(resolvePluginConfig({ steer: true }, {}).steerEnabled).toBe(true)
    expect(resolvePluginConfig({ steer: true }, { ANTIGRAVITY_ACP_STEER: "off" }).steerEnabled).toBe(
      false,
    )
    expect(resolvePluginConfig({ steer: false }, { ANTIGRAVITY_ACP_STEER: "1" }).steerEnabled).toBe(
      true,
    )
  })

  test("AcpProcess.initialize() captures and exposes agentCapabilities", async () => {
    const proc = Object.create(AcpProcess.prototype) as AcpProcess
    expect(proc.agentCapabilities).toBeUndefined()
    ;(proc as any).request = async (method: string) => {
      expect(method).toBe("initialize")
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          _meta: { steering: { supported: true } },
        },
      }
    }
    const res = await proc.initialize()
    expect(res.protocolVersion).toBe(1)
    expect(proc.agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { image: true },
      _meta: { steering: { supported: true } },
    })
  })

  test("only new user input after a tool result or checkpoint can steer the active prompt", async () => {
    const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
    const tool: LanguageModelV3Prompt[number] = { role: "tool", content: [{
      type: "tool-result", toolCallId: "oc_relay_1", toolName: "execute", output: { type: "text", value: "ok" },
    }] }
    const checkpoint = user("<conversation-checkpoint><summary>History</summary></conversation-checkpoint>")
    for (const prefix of [[user("Initial ask"), tool], [checkpoint]]) {
      const inspect = (...tail: LanguageModelV3Prompt) => resolvePromptInput(
        { prompt: [...prefix, ...tail] }, "steer", async () => undefined,
      )
      expect((await inspect()).canSteer).toBe(false)
      expect((await inspect(user("  \n  "))).canSteer).toBe(false)
      expect((await inspect(user("<system-update>a</system-update>"))).canSteer).toBe(false)
      expect((await inspect(user("Change direction now"))).canSteer).toBe(true)
      expect((await inspect(user("<system-update>a</system-update>\nStop and check logs\n<system-update>b</system-update>"))).canSteer).toBe(true)
    }
  })
})

describe("SessionBridgeManager.handleSteer", () => {
  test("steer during authentication yields before dispatch and sends original input, attachment and correction once", async () => {
    const { ctx } = makeMockCtx()
    const authenticating = deferred()
    const resume = deferred()
    const { createProc, handles } = createFakeProcFactory({
      onAuthenticate: () => {
        authenticating.resolve()
        return resume.promise
      },
    })
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
      readPreamble: () => "preamble",
    })
    const lm = bridge.createLanguageModel("gemini-4-hydrogen")
    const sid = "sess-steer-startup"
    const headers = { "x-opencode-session-id": sid }
    const original: LanguageModelV3Prompt[number] = {
      role: "user",
      content: [
        { type: "text", text: "Check this report" },
        { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
      ],
    }
    try {
      const opening = lm.doStream({ headers, prompt: [original] })
      await authenticating.promise
      await bridge.handleSteer(sid, "withdrawn")
      await bridge.handleSteer(sid, "correction")
      bridge.clearStartupSteer(sid, "withdrawn")
      resume.resolve()

      const first = await opening
      const proc = handles[0]
      expect(proc.promptCalls).toHaveLength(0)
      expect(proc.cancelCalls).toHaveLength(0)
      const parts = await readAllParts(first.stream)
      expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"])
      expect(parts.at(-1).finishReason).toEqual({ unified: "tool-calls", raw: "steered" })

      // OpenCode omits the empty step when it rebuilds the prompt.
      const next = await lm.doStream({
        headers,
        prompt: [original, { role: "user", content: [{ type: "text", text: "Focus on prices" }] }],
      })
      expect(handles).toHaveLength(1)
      expect(proc.newSessionCalls).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.promptCalls[0].blocks).toEqual([
        { type: "text", text: "preamble\n\n" },
        { type: "text", text: "Check this report" },
        { type: "image", mimeType: "image/png", data: "AQID" },
        { type: "text", text: "Focus on prices" },
      ])
      proc.promptCalls[0].settle.resolve({ stopReason: "end_turn" })
      const nextParts = await readAllParts(next.stream)
      // Fresh session after startupSteers stays on thin prompt (not handoff) so forkCheckpoint is preserved.
      expect(typeof nextParts.at(-1)?.providerMetadata?.[ACP_PROVIDER_ID]?.forkCheckpoint).toBe("string")
    } finally {
      resume.resolve()
      await bridge.disposeAll()
    }
  })

  test("immediate steer when idle-thinking cancels cleanly, closes stream with stop/steered (no error), and continues on same live acpSessionId", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory({ autoSettleOnCancel: false })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const lm = bridge.createLanguageModel("gemini-3-flash")
    const sid = "sess-steer-idle"

    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Think about life" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]
    const acpSid = handle.promptCalls[0].sid

    // Stream open thought + partial text while no tools are running
    handle.emitUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking..." },
    })
    handle.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Partial reply" },
    })

    // Trigger steer immediately while idle-thinking
    await bridge.handleSteer(sid)
    // Second call after already steered is an idempotent no-op
    await bridge.handleSteer(sid)

    const parts1 = await parts1Promise
    expect(handle.cancelCalls).toEqual([acpSid])
    expect(handle.proc.disposed).toBe(false)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.some((p) => p.type === "reasoning-end")).toBe(true)
    expect(parts1.some((p) => p.type === "text-end")).toBe(true)
    const finishPart = parts1.find((p) => p.type === "finish")
    expect(finishPart?.finishReason).toEqual({ unified: "stop", raw: "steered" })
    expect(bridge.getState(sid).busy).toBe(false)

    // Turn 2 starts BEFORE Turn 1's cancelled session/prompt settles on agy:
    // it must wait on s.settlingPrompt and reuse the EXACT same live acpSessionId.
    const turn2Promise = lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Think about life" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Partial reply",
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Actually answer in one word" }] },
      ],
    } as any)

    // Give turn2 a tick to hit the settlingPrompt barrier; it must not send prompt #2 yet
    await new Promise((r) => setTimeout(r, 20))
    expect(handle.promptCalls.length).toBe(1)

    // Now agy settles Turn 1 as cancelled
    handle.promptCalls[0].settle.resolve({ stopReason: "cancelled" })

    const turn2 = await turn2Promise
    const parts2Promise = readAllParts(turn2.stream)
    await waitUntil(() => handle.promptCalls.length === 2)

    expect(handles.length).toBe(1)
    expect(handle.newSessionCalls.length).toBe(1)
    expect(handle.promptCalls[1].sid).toBe(acpSid)
    expect(handle.promptCalls[1].blocks).toEqual([
      { type: "text", text: "Actually answer in one word" },
    ])

    handle.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "42" },
    })
    handle.promptCalls[1].settle.resolve({ stopReason: "end_turn" })
    const parts2 = await parts2Promise
    expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "end_turn",
    })
    await bridge.disposeAll()
  })

  test("deferred steer waits for all in-flight native tools to complete before cancelling and preserves same acpSessionId", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const lm = bridge.createLanguageModel("gemini-3-flash")
    const sid = "sess-steer-deferred"

    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Read package.json and tsconfig.json" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]
    const acpSid = handle.promptCalls[0].sid

    // Two native tools start in flight
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "native-1",
      name: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { Path: "package.json" },
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "native-2",
      name: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { Path: "tsconfig.json" },
    })

    // The first steer lets active tools finish.
    await bridge.handleSteer(sid)
    expect(handle.cancelCalls).toEqual([])
    expect(bridge.getState(sid).busy).toBe(true)

    // First tool completes: second tool still open, so still NO cancel
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "native-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "{\"name\":\"pkg\"}" } }],
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(handle.cancelCalls).toEqual([])

    // Second tool completes: now both sets are empty -> deferred steer-cancel fires immediately!
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "native-2",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "{\"compilerOptions\":{}}" } }],
    })

    const parts1 = await parts1Promise
    expect(handle.cancelCalls).toEqual([acpSid])
    expect(handle.proc.disposed).toBe(false)

    // Both completed tool results were emitted BEFORE finish(stop/steered)
    const toolResults = parts1.filter((p) => p.type === "tool-result")
    expect(toolResults.map((r) => r.toolCallId)).toEqual(["native-1", "native-2"])
    expect(toolResults.every((r) => r.isError === false)).toBe(true)
    const finishPart = parts1.find((p) => p.type === "finish")
    expect(finishPart?.finishReason).toEqual({ unified: "stop", raw: "steered" })
    expect(parts1.some((p) => p.type === "error")).toBe(false)

    // Next turn continues on the same live acpSessionId
    const turn2 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Read package.json and tsconfig.json" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "read files",
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Just tell me the name" }] },
      ],
    } as any)
    const parts2Promise = readAllParts(turn2.stream)
    await waitUntil(() => handle.promptCalls.length === 2)
    expect(handle.promptCalls[1].sid).toBe(acpSid)
    handle.promptCalls[1].settle.resolve({ stopReason: "end_turn" })
    await parts2Promise
    await bridge.disposeAll()
  })

  test("a second steer cancels a stuck command and unblocks pending permission waiters", async () => {
    const permissionNeverResolves = deferred<void>()
    const { ctx } = makeMockCtx({
      permissionAssert: () => Effect.promise(() => permissionNeverResolves.promise),
    })
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig({ defaultMode: "default" }, {}),
    })
    const lm = bridge.createLanguageModel("gemini-3-flash")
    const sid = "sess-steer-hatch"

    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Run long command" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]
    const acpSid = handle.promptCalls[0].sid

    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "stuck-cmd-1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: "sleep 999" },
    })

    // Also start an open permission request that would otherwise block forever
    const permPromise = handle.requestPermission({
      toolCall: { name: "run_command", kind: "execute", title: "sleep 999" },
      options: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
    })

    // The first steer is deferred until tool completion.
    await bridge.handleSteer(sid)
    expect(handle.cancelCalls).toEqual([])

    // Second steer triggers immediate safety hatch cancel!
    await bridge.handleSteer(sid)

    const [parts1, permOutcome] = await Promise.all([parts1Promise, permPromise])
    expect(permOutcome).toEqual({ outcome: "cancelled" })
    expect(handle.cancelCalls).toEqual([acpSid])
    expect(handle.proc.disposed).toBe(false)
    expect(parts1.some((p) => p.type === "error")).toBe(false)

    const cancelledToolResult = parts1.find(
      (p) => p.type === "tool-result" && p.toolCallId === "stuck-cmd-1",
    )
    expect(cancelledToolResult?.isError).toBe(true)
    expect(cancelledToolResult?.result?.status).toBe("cancelled")
    expect(parts1.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "steered",
    })
    await bridge.disposeAll()
  })

  test("config toggle steer: false makes handleSteer a no-op", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig({ steer: false }, {}),
    })
    expect(bridge.isSteerEnabled()).toBe(false)

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const sid = "sess-steer-disabled"
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]

    await bridge.handleSteer(sid)
    expect(handle.cancelCalls).toEqual([])
    expect(bridge.getState(sid).busy).toBe(true)

    handle.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Still running" },
    })
    handle.promptCalls[0].settle.resolve({ stopReason: "end_turn" })
    const parts1 = await parts1Promise
    expect(parts1.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "end_turn",
    })
    await bridge.disposeAll()
  })

  test("first steer while only passive background wait tool (acp_schedule / acp_swarm_wait) is open immediately cancels and emits cancelled tool-result", async () => {
    for (const [nativeName, expectedToolName] of [
      ["schedule", "acp_schedule"],
      ["swarm_wait", "acp_swarm_wait"],
    ] as const) {
      const { ctx } = makeMockCtx()
      const { createProc, handles } = createFakeProcFactory()
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
        createProc,
        pluginConfig: resolvePluginConfig(undefined, {}),
      })
      const lm = bridge.createLanguageModel("gemini-3-flash")
      const sid = `sess-steer-passive-${nativeName}`

      const turn1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "Wait in background" }] }],
      } as any)
      const parts1Promise = readAllParts(turn1.stream)

      await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
      const handle = handles[0]
      const acpSid = handle.promptCalls[0].sid

      handle.emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: `passive-${nativeName}-1`,
        name: nativeName,
        status: "in_progress",
        rawInput:
          nativeName === "schedule"
            ? { DurationSeconds: 900, Prompt: "wake up" }
            : { since: 10 },
      })

      // Single (first) steer must immediately trigger executeSteerCancel — NOT defer!
      await bridge.handleSteer(sid)

      const parts1 = await parts1Promise
      expect(handle.cancelCalls).toEqual([acpSid])
      expect(handle.proc.disposed).toBe(false)
      expect(parts1.some((p) => p.type === "error")).toBe(false)

      const cancelledResult = parts1.find(
        (p) => p.type === "tool-result" && p.toolCallId === `passive-${nativeName}-1`,
      )
      expect(cancelledResult).toBeDefined()
      expect(cancelledResult?.toolName).toBe(expectedToolName)
      expect(cancelledResult?.isError).toBe(true)
      expect(cancelledResult?.result?.status).toBe("cancelled")
      expect(parts1.find((p) => p.type === "finish")?.finishReason).toEqual({
        unified: "stop",
        raw: "steered",
      })
      expect(bridge.getState(sid).busy).toBe(false)
      await bridge.disposeAll()
    }
  })

  test("first steer while both acp_schedule and foreground bash are open defers until bash finishes, then cancels immediately with acp_schedule still open", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const lm = bridge.createLanguageModel("gemini-3-flash")
    const sid = "sess-steer-schedule-plus-bash"

    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Schedule and run command" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]
    const acpSid = handle.promptCalls[0].sid

    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "sched-bg-1",
      name: "schedule",
      status: "in_progress",
      rawInput: { DurationSeconds: 900, Prompt: "check later" },
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "bash-fg-1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: "echo hi" },
    })

    // First steer arrives while bash is running alongside acp_schedule: must defer for bash
    await bridge.handleSteer(sid)
    await new Promise((r) => setTimeout(r, 15))
    expect(handle.cancelCalls).toEqual([])
    expect(bridge.getState(sid).busy).toBe(true)

    // Foreground bash completes while acp_schedule remains open -> deferred steer fires immediately!
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "bash-fg-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "hi" } }],
    })

    const parts1 = await parts1Promise
    expect(handle.cancelCalls).toEqual([acpSid])
    expect(handle.proc.disposed).toBe(false)
    expect(parts1.some((p) => p.type === "error")).toBe(false)

    const bashResult = parts1.find((p) => p.type === "tool-result" && p.toolCallId === "bash-fg-1")
    expect(bashResult?.toolName).toBe("bash")
    expect(bashResult?.isError).toBe(false)

    const schedResult = parts1.find(
      (p) => p.type === "tool-result" && p.toolCallId === "sched-bg-1",
    )
    expect(schedResult?.toolName).toBe("acp_schedule")
    expect(schedResult?.isError).toBe(true)
    expect(schedResult?.result?.status).toBe("cancelled")

    expect(parts1.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "steered",
    })
    await bridge.disposeAll()
  })

  test("relayed mcp_oc_* tool call flushes cleanly via tryFlushToolCalls while acp_schedule is open in the background", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      readToolStep: (_id, call) => call === "acp-mcp-while-sched" ? {
        background: false,
        generation: { idx: 7, usage: { inputTokens: 700, cachedReadTokens: 400_000, outputTokens: 35, thoughtTokens: 15 } },
      } : undefined,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-flush-with-schedule"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        execute: {
          description: "Run JS code",
          input: { type: "object", properties: { code: { type: "string" } } },
        },
      },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Schedule then run execute" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]

    // Background acp_schedule stays open (in_progress)
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "sched-bg-flush",
      name: "schedule",
      status: "in_progress",
      rawInput: { DurationSeconds: 900, Prompt: "timer" },
    })

    // agy invokes relayed mcp_oc_execute while acp_schedule is still open
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "acp-mcp-while-sched",
      name: "mcp_oc_execute",
      status: "in_progress",
    })
    const mcpCallPromise = (bridge as any).handleIncomingMcpCall(
      sid,
      "execute",
      { code: "return 42" },
      new AbortController().signal,
    )

    // tryFlushToolCalls must NOT be blocked by acp_schedule: turn1 closes promptly with tool-calls
    const parts1 = await parts1Promise
    expect(parts1.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "tool-calls",
      raw: "tool_calls",
    })
    const schedCallIndex = parts1.findIndex(
      (p) => p.type === "tool-call" && p.toolCallId === "sched-bg-flush",
    )
    const schedResultIndex = parts1.findIndex(
      (p) => p.type === "tool-result" && p.toolCallId === "sched-bg-flush",
    )
    const finish1Index = parts1.findIndex((p) => p.type === "finish")
    expect(schedCallIndex).toBeGreaterThanOrEqual(0)
    expect(schedResultIndex).toBeGreaterThan(schedCallIndex)
    expect(schedResultIndex).toBeLessThan(finish1Index)
    expect(parts1[schedResultIndex]).toMatchObject({
      type: "tool-result",
      toolCallId: "sched-bg-flush",
      toolName: "acp_schedule",
      isError: false,
      result: { status: "running_in_background" },
    })
    const toolCallPart = parts1.find((p) => p.type === "tool-call" && p.toolName === "execute")
    expect(toolCallPart).toBeDefined()
    expect(toolCallPart.providerMetadata[ACP_PROVIDER_ID].contextUsage).toMatchObject({
      generationIndex: 7, used: 400_700,
    })

    // Continuation delivers the tool result and resolves cleanly on the same prompt
    const turn2 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Schedule then run execute" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCallPart.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "42" },
            },
          ],
        },
      ],
    } as any)
    const parts2Promise = readAllParts(turn2.stream)

    expect(await mcpCallPromise).toEqual({
      content: [{ type: "text", text: "42" }],
      isError: false,
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "acp-mcp-while-sched",
      status: "completed",
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "sched-bg-flush",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "timer fired" } }],
    })
    handle.promptCalls[0].settle.resolve({ stopReason: "end_turn" })

    const parts2 = await parts2Promise
    expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "end_turn",
    })
    // OpenCode throws "Tool result before call" if a continuation step emits a
    // tool-result for a toolCallId whose tool-call was emitted in an earlier step.
    expect(parts2.filter((p) => p.type === "tool-result")).toEqual([])
    await bridge.disposeAll()
  })

  test.each(["permission", "quota", "unsupported", "fallback"])(
    "queued input requires a confirmed switch from Gemini to Claude: %s", async scenario => {
      const { ctx } = makeMockCtx({ options: { steer: false } })
      const { createProc, handles } = createFakeProcFactory({
        onPromptStart: (h, i) => { if (i) h.promptCalls[i].settle.resolve({ stopReason: "end_turn" }) },
      })
      const bridge = new SessionBridgeManager(ctx, process.cwd(), undefined, { createProc })
      const sid = `queued-model-${scenario}`
      const headers = { "x-opencode-session-id": sid }
      try {
        const first = await bridge.createLanguageModel("gemini-4-neon").doStream({ headers,
          prompt: [{ role: "user", content: [{ type: "text", text: "run" }] }] })
        const session = bridge["sessions"].get(sid)!
        const original = session.lastModelId
        const reply = bridge["handleIncomingMcpCall"](sid, "execute", {}, new AbortController().signal)
        bridge["tryFlushToolCalls"](session, session.activeTurn!)
        const call = (await readAllParts(first.stream)).find(p => p.type === "tool-call")!
        const h = handles[0]
        const denied = new Error("PERMISSION_DENIED (code 403)")
        const unsupported = new Error("Unsupported model ID")
        const set = spyOn(h.proc, "setModel").mockRejectedValue(scenario === "permission" ? denied : unsupported)
        const config = spyOn(h.proc, "setConfigOption")
        if (scenario === "permission") config.mockRejectedValue(denied)
        if (scenario === "quota") config.mockRejectedValue(new Error("RESOURCE_EXHAUSTED (code 429)"))
        if (scenario === "unsupported") config.mockRejectedValue(unsupported)
        const next = await bridge.createLanguageModel("claude-sonnet-5-5").doStream({
          headers: { ...headers, "x-opencode-variant": "low" }, prompt: [
            { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
            { role: "user", content: [{ type: "text", text: "Claude only" }] },
          ],
        })
        expect((await reply).isError).toBe(false)
        bridge["tripCircuitBreaker"]("RESOURCE_EXHAUSTED", "gemini")
        h.promptCalls[0].settle.resolve({ stopReason: "end_turn" })
        const parts = await readAllParts(next.stream)
        const success = scenario === "fallback"
        expect(h.promptCalls).toHaveLength(success ? 2 : 1)
        expect(session.lastModelId).toBe(success ? "claude-sonnet-5-5-low" : original)
        expect(set).toHaveBeenCalledTimes(1)
        const settings = config.mock.calls.map(([, key]) => key)
        expect(settings).toEqual(scenario === "permission" ? [] : success ? ["model", "thought_level"] : ["model"])
        expect(bridge["cooldownsByBucket"].has("global")).toBe(scenario === "permission")
        expect(bridge["cooldownsByBucket"].has("claude-gpt")).toBe(scenario === "quota")
        if (success) expect(h.promptCalls[1].blocks).toEqual([{ type: "text", text: "Claude only" }])
        else {
          const notice = parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")
          expect(notice).toMatch(/not sent|could not be delivered/)
          if (scenario === "permission") expect(notice).toContain("denied")
        }
      } finally { await bridge.disposeAll() }
    },
  )

  test("a queued relay waits for actual command detachment, then closes the bash card exactly once", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    let detached = false
    let lookups = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      readToolStep: (_sid, id) => {
        if (id !== "long-command") return undefined
        lookups++
        return { background: detached }
      },
    })
    const sid = "sess-command-async"
    const headers = { "x-opencode-session-id": sid }
    const model = bridge.createLanguageModel("gemini-3-flash")
    try {
      const first = await model.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "run" }] }] })
      const parts = readAllParts(first.stream)
      await waitUntil(() => !!handles[0]?.promptCalls.length)
      const handle = handles[0]
      handle.emitUpdate({
        sessionUpdate: "tool_call", toolCallId: "long-command", name: "run_command",
        status: "in_progress", rawInput: { CommandLine: "slow", WaitMsBeforeAsync: 1 },
      })
      const result = bridge["handleIncomingMcpCall"](sid, "execute", {}, new AbortController().signal)
      await waitUntil(() => lookups >= 2)
      expect(bridge["sessions"].get(sid)?.activeTurn?.dispatchedCallIds.size).toBe(0)
      // No further ACP updates. Only the persisted task record changes.
      detached = true
      const firstParts = await parts
      const tool = firstParts.find((p) => p.type === "tool-call" && p.toolName === "execute")
      expect(firstParts.filter((p) => p.type === "tool-result")).toMatchObject([{
        toolCallId: "long-command", toolName: "bash", isError: false, result: { status: "running_in_background" },
      }])
      expect(firstParts.at(-1).finishReason.raw).toBe("tool_calls")
      const next = await model.doStream({ headers, prompt: [{ role: "tool", content: [
        { type: "tool-result", toolCallId: tool.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } },
      ] }] })
      expect(await result).toEqual({ content: [{ type: "text", text: "ok" }], isError: false })
      handle.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "long-command", status: "completed" })
      handle.promptCalls[0].settle.resolve({ stopReason: "end_turn" })
      expect((await readAllParts(next.stream)).filter((p) => p.type === "tool-result")).toEqual([])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("steer during continuation step after acp_schedule crossed tryFlushToolCalls emits no orphan cancelled tool-result", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-steer-after-schedule-flush"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        execute: {
          description: "Run JS code",
          input: { type: "object", properties: { code: { type: "string" } } },
        },
      },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Schedule and report" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]

    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "sched-steer-cross-step",
      name: "schedule",
      status: "in_progress",
      rawInput: { DurationSeconds: 90, Prompt: "check CI" },
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "acp-mcp-report",
      name: "mcp_oc_execute",
      status: "in_progress",
    })
    const mcpCallPromise = (bridge as any).handleIncomingMcpCall(
      sid,
      "execute",
      { code: "return 'ok'" },
      new AbortController().signal,
    )

    const parts1 = await parts1Promise
    const toolCallPart = parts1.find((p) => p.type === "tool-call" && p.toolName === "execute")
    expect(toolCallPart).toBeDefined()
    expect(
      parts1.find((p) => p.type === "tool-result" && p.toolCallId === "sched-steer-cross-step"),
    ).toMatchObject({
      isError: false,
      result: { status: "running_in_background" },
    })

    const turn2 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Schedule and report" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCallPart.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "ok" },
            },
          ],
        },
      ],
    } as any)
    const parts2Promise = readAllParts(turn2.stream)

    expect(await mcpCallPromise).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "acp-mcp-report",
      status: "completed",
    })

    // User steers while agy is still sleeping on the 90s schedule timer in step 2.
    await bridge.handleSteer(sid)
    await waitUntil(() => handle.cancelCalls.length === 1)
    handle.promptCalls[0].settle.resolve({ stopReason: "cancelled" })

    const parts2 = await parts2Promise
    expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "tool-calls",
      raw: "steered",
    })
    // Must not emit an orphan cancelled tool-result for Step 1's sched-steer-cross-step
    expect(parts2.filter((p) => p.type === "tool-result")).toEqual([])
    await bridge.disposeAll()
  })

  test("bypassNativeTools question flush drops open native tool from Step 2 updates without fabricating Step 1 result", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-bypass-question-cross-step"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        question: {
          description: "Ask the user",
          input: { type: "object", properties: { questions: { type: "array" } } },
        },
      },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Run command and ask" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]

    // Unrelated blocking native tool is open when ask_question elicitation arrives first.
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "bg-bash-bypass",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "echo hi" },
    })

    const elicitationPromise = handle.requestElicitation({
      mode: "form",
      message: "Proceed?",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Proceed?",
            oneOf: [
              { const: "yes", title: "Yes" },
              { const: "no", title: "No" },
            ],
          },
        },
        required: ["q0"],
      },
    })

    const parts1 = await parts1Promise
    const questionCall = parts1.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionCall).toBeDefined()
    // Must NOT fabricate a result for the unrelated blocking native tool in Step 1.
    expect(
      parts1.find((p) => p.type === "tool-result" && p.toolCallId === "bg-bash-bypass"),
    ).toBeUndefined()

    const turn2 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Run command and ask" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: questionCall.toolCallId,
              toolName: "question",
              output: {
                type: "text",
                value:
                  'User has answered your questions: "Proceed?"="Yes". You can now continue with the user\'s answers in mind.',
              },
            },
          ],
        },
      ],
    } as any)
    const parts2Promise = readAllParts(turn2.stream)

    expect(await elicitationPromise).toEqual({ action: "accept", content: { q0: "yes" } })
    // Late terminal update for Step 1's unrelated tool arrives in Step 2: must be ignored.
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "bg-bash-bypass",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "hi" } }],
    })
    handle.promptCalls[0].settle.resolve({ stopReason: "end_turn" })

    const parts2 = await parts2Promise
    expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "end_turn",
    })
    expect(parts2.filter((p) => p.type === "tool-result")).toEqual([])
    await bridge.disposeAll()
  })
})

describe("Code Mode & ask_question trailing steer fix", () => {
  test("Code Mode trailing user steer resolves MCP with unmodified tool output, waits for tool_call_update(completed), cancels, and sends steer on same live acpSessionId", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-codemode-steer"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        execute: {
          description: "Run JS code",
          input: { type: "object", properties: { code: { type: "string" } } },
        },
      },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Call execute to fetch secret" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]
    const acpSid = handle.promptCalls[0].sid

    // agy announces mcp_oc_execute and calls the HTTP MCP relay
    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "acp-mcp-1",
      name: "mcp_oc_execute",
      status: "in_progress",
    })
    const mcpCallPromise = (bridge as any).handleIncomingMcpCall(
      sid,
      "execute",
      { code: "return secret()" },
      new AbortController().signal,
    )

    // Turn 1 closes cleanly with finishReason: "tool-calls"
    const parts1 = await parts1Promise
    expect(parts1.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "tool-calls",
      raw: "tool_calls",
    })
    const toolCallPart = parts1.find((p) => p.type === "tool-call")
    expect(toolCallPart).toBeDefined()

    // OpenCode executes the tool and delivers BOTH the tool-result AND a trailing user steer message!
    const exactSecret = '{"token":"SECRET_TOKEN_94821"}'
    const turn2Promise = lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Call execute to fetch secret" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: toolCallPart.toolCallId,
              toolName: "execute",
              input: { code: "return secret()" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCallPart.toolCallId,
              toolName: "execute",
              output: { type: "text", value: exactSecret },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "text", text: "Do not call any more tools; just repeat the secret" }],
        },
      ],
    } as any)

    // 1. MCP call must resolve with the EXACT unmodified tool output (zero mutation!)
    const mcpResult = await mcpCallPromise
    expect(mcpResult).toEqual({
      content: [{ type: "text", text: exactSecret }],
      isError: false,
    })

    // 2. Bridge must WAIT for tool_call_update(completed) BEFORE sending session/cancel
    await new Promise((r) => setTimeout(r, 20))
    expect(handle.cancelCalls).toEqual([])
    expect(handle.promptCalls.length).toBe(1)

    // 3. agy emits tool_call_update(completed) (~2ms empirically)
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "acp-mcp-1",
      status: "completed",
    })

    // 4. Bridge cancels Turn 1, awaits settlement, and sends trailing user steer on SAME live acpSessionId!
    const turn2 = await turn2Promise
    const parts2Promise = readAllParts(turn2.stream)
    await waitUntil(() => handle.promptCalls.length === 2)

    expect(handle.cancelCalls).toEqual([acpSid])
    expect(handles.length).toBe(1)
    expect(handle.newSessionCalls.length).toBe(1)
    expect(handle.proc.disposed).toBe(false)
    expect(handle.promptCalls[1].sid).toBe(acpSid)
    expect(handle.promptCalls[1].blocks).toEqual([
      { type: "text", text: "Do not call any more tools; just repeat the secret" },
    ])

    handle.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "SECRET_TOKEN_94821" },
    })
    handle.promptCalls[1].settle.resolve({ stopReason: "end_turn" })
    const parts2 = await parts2Promise
    expect(parts2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe(
      "SECRET_TOKEN_94821",
    )
    expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "end_turn",
    })
    await bridge.disposeAll()
  })

  test("Code Mode continuation without trailing user message keeps fast path untouched (no cancel, no second session/prompt)", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-codemode-fastpath"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        execute: { description: "Run JS code", input: { type: "object" } },
      },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Run execute" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)

    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]

    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "acp-mcp-fast",
      name: "mcp_oc_execute",
      status: "in_progress",
    })
    const mcpCallPromise = (bridge as any).handleIncomingMcpCall(
      sid,
      "execute",
      {},
      new AbortController().signal,
    )

    const parts1 = await parts1Promise
    const toolCallPart = parts1.find((p) => p.type === "tool-call")

    const turn2 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Run execute" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCallPart.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "plain-result" },
            },
          ],
        },
      ],
    } as any)
    const parts2Promise = readAllParts(turn2.stream)

    expect(await mcpCallPromise).toEqual({
      content: [{ type: "text", text: "plain-result" }],
      isError: false,
    })
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "acp-mcp-fast",
      status: "completed",
    })
    handle.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done on same prompt!" },
    })
    handle.promptCalls[0].settle.resolve({ stopReason: "end_turn" })

    const parts2 = await parts2Promise
    expect(handle.cancelCalls).toEqual([])
    expect(handle.promptCalls.length).toBe(1)
    expect(parts2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe(
      "Done on same prompt!",
    )
    await bridge.disposeAll()
  })

  test("Code Mode trailing steer falls back cleanly after bounded timeout if terminal tool_call_update never arrives", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
      relayedToolDrainTimeoutMs: 30,
    })
    const sid = "sess-codemode-timeout"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: { execute: { description: "Run JS", input: { type: "object" } } },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Start" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)
    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]

    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "acp-mcp-stuck",
      name: "mcp_oc_execute",
      status: "in_progress",
    })
    const mcpCallPromise = (bridge as any).handleIncomingMcpCall(
      sid,
      "execute",
      {},
      new AbortController().signal,
    )
    const parts1 = await parts1Promise
    const toolCallPart = parts1.find((p) => p.type === "tool-call")

    // Do NOT emit tool_call_update(completed) — fallback timeout must trigger cancel + turn2
    const turn2 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Start" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCallPart.toolCallId,
              toolName: "execute",
              output: { type: "text", value: "ok" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Proceed anyway" }] },
      ],
    } as any)
    expect(await mcpCallPromise).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })

    const parts2Promise = readAllParts(turn2.stream)
    await waitUntil(() => handle.promptCalls.length === 2)
    expect(handle.cancelCalls).toEqual([handle.promptCalls[0].sid])
    expect(handle.promptCalls[1].sid).toBe(handle.promptCalls[0].sid)
    expect(handle.promptCalls[1].blocks).toEqual([{ type: "text", text: "Proceed anyway" }])
    handle.promptCalls[1].settle.resolve({ stopReason: "end_turn" })
    await parts2Promise
    await bridge.disposeAll()
  })

  test("ask_question elicitation trailing user steer resolves answers cleanly, cancels, and sends steer on same acpSessionId", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
      relayedToolDrainTimeoutMs: 50,
    })
    const sid = "sess-question-steer"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        question: { description: "Ask user", input: { type: "object" } },
      },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [{ role: "user", content: [{ type: "text", text: "Ask me a choice" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)
    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const handle = handles[0]
    const acpSid = handle.promptCalls[0].sid

    handle.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "native-ask-1",
      name: "ask_question",
      status: "in_progress",
      rawInput: { question: "Pick color?" },
    })
    const elicitationPromise = handle.requestElicitation({
      mode: "form",
      toolCallId: "native-ask-1",
      message: "Pick color?",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Pick color?",
            oneOf: [
              { const: "blue", title: "Blue" },
              { const: "green", title: "Green" },
            ],
          },
        },
        required: ["q0"],
      },
    })

    const parts1 = await parts1Promise
    const questionPart = parts1.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionPart).toBeDefined()

    const turn2Promise = lm.doStream({
      headers: { "x-opencode-session-id": sid },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Ask me a choice" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: questionPart.toolCallId,
              toolName: "question",
              output: {
                type: "text",
                value:
                  'User has answered your questions: "Pick color?"="Blue". You can now continue with the user\'s answers in mind.',
              },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Also make it dark blue" }] },
      ],
    } as any)

    // Elicitation resolves cleanly with unmodified answer
    const elicitResp = await elicitationPromise
    expect(elicitResp).toEqual({ action: "accept", content: { q0: "blue" } })

    // Emit terminal update for ask_question
    handle.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "native-ask-1",
      status: "completed",
    })

    const turn2 = await turn2Promise
    const parts2Promise = readAllParts(turn2.stream)
    await waitUntil(() => handle.promptCalls.length === 2)
    expect(handle.cancelCalls).toEqual([acpSid])
    expect(handle.promptCalls[1].sid).toBe(acpSid)
    expect(handle.promptCalls[1].blocks).toEqual([
      { type: "text", text: "Also make it dark blue" },
    ])
    handle.promptCalls[1].settle.resolve({ stopReason: "end_turn" })
    await parts2Promise
    await bridge.disposeAll()
  })

  test("first steer while ask_question is open defers so answer is preserved; second steer cancels immediately", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
      relayedToolDrainTimeoutMs: 50,
    })

    // Part A: 1st steer while question UI is open defers -> user submits answer + steer -> answer preserved
    const sid1 = "sess-question-steer-defer"
    bridge.updateContextSnapshot(sid1, {
      systemText: "",
      agent: "build",
      tools: { question: { description: "Ask user", input: { type: "object" } } },
    })

    const lm = bridge.createLanguageModel("gemini-3-flash")
    const turn1 = await lm.doStream({
      headers: { "x-opencode-session-id": sid1 },
      prompt: [{ role: "user", content: [{ type: "text", text: "Ask me a choice" }] }],
    } as any)
    const parts1Promise = readAllParts(turn1.stream)
    await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
    const h1 = handles[0]
    const acpSid1 = h1.promptCalls[0].sid

    h1.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "native-ask-defer",
      name: "ask_question",
      status: "in_progress",
      rawInput: { question: "Pick color?" },
    })
    const elicit1Promise = h1.requestElicitation({
      mode: "form",
      toolCallId: "native-ask-defer",
      message: "Pick color?",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Pick color?",
            oneOf: [
              { const: "blue", title: "Blue" },
              { const: "green", title: "Green" },
            ],
          },
        },
        required: ["q0"],
      },
    })

    const parts1 = await parts1Promise
    const q1 = parts1.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(q1).toBeDefined()

    // User sends steer while question UI is still open -> must NOT cancel prematurely!
    let elicit1Resolved = false
    void elicit1Promise.then(() => {
      elicit1Resolved = true
    })
    await bridge.handleSteer(sid1)
    await new Promise((r) => setTimeout(r, 20))
    expect(h1.cancelCalls).toEqual([])
    expect(elicit1Resolved).toBe(false)

    // User submits answer + trailing steer in OpenCode -> answer delivered unmodified + steer sent on same acpSid
    const turn2Promise = lm.doStream({
      headers: { "x-opencode-session-id": sid1 },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Ask me a choice" }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: q1.toolCallId,
              toolName: "question",
              output: {
                type: "text",
                value:
                  'User has answered your questions: "Pick color?"="Blue". You can now continue with the user\'s answers in mind.',
              },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Make it navy blue" }] },
      ],
    } as any)

    expect(await elicit1Promise).toEqual({ action: "accept", content: { q0: "blue" } })
    h1.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "native-ask-defer",
      status: "completed",
    })

    const turn2 = await turn2Promise
    const parts2Promise = readAllParts(turn2.stream)
    await waitUntil(() => h1.promptCalls.length === 2)
    expect(h1.cancelCalls).toEqual([acpSid1])
    expect(h1.promptCalls[1].sid).toBe(acpSid1)
    expect(h1.promptCalls[1].blocks).toEqual([{ type: "text", text: "Make it navy blue" }])
    h1.promptCalls[1].settle.resolve({ stopReason: "end_turn" })
    await parts2Promise

    // Part B: 2nd steer while question UI is open immediately cancels as safety hatch
    const sid2 = "sess-question-steer-force"
    bridge.updateContextSnapshot(sid2, {
      systemText: "",
      agent: "build",
      tools: { question: { description: "Ask user", input: { type: "object" } } },
    })
    const t2a = await lm.doStream({
      headers: { "x-opencode-session-id": sid2 },
      prompt: [{ role: "user", content: [{ type: "text", text: "Ask another" }] }],
    } as any)
    const p2aPromise = readAllParts(t2a.stream)
    await waitUntil(() => handles.length === 2 && handles[1].promptCalls.length === 1)
    const h2 = handles[1]
    const acpSid2 = h2.promptCalls[0].sid

    h2.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "native-ask-force",
      name: "ask_question",
      status: "in_progress",
      rawInput: { question: "Pick size?" },
    })
    const elicit2Promise = h2.requestElicitation({
      mode: "form",
      toolCallId: "native-ask-force",
      message: "Pick size?",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Pick size?",
            oneOf: [
              { const: "small", title: "Small" },
              { const: "large", title: "Large" },
            ],
          },
        },
        required: ["q0"],
      },
    })
    await p2aPromise

    await bridge.handleSteer(sid2)
    expect(h2.cancelCalls).toEqual([])
    await bridge.handleSteer(sid2)
    expect(await elicit2Promise).toEqual({ action: "cancel" })
    expect(h2.cancelCalls).toEqual([acpSid2])

    await bridge.disposeAll()
  })
})

describe("index.ts inbox steer event subscription", () => {
  async function subscribedBridge(
    mock: ReturnType<typeof makeMockCtx>, scope: Scope.Scope, createProc: ReturnType<typeof createFakeProcFactory>["createProc"],
  ) {
    let bridge!: SessionBridgeManager
    const load = spyOn(SessionBridgeManager.prototype, "loadCachedModels").mockImplementation(async function (this: SessionBridgeManager) {
      bridge = this
      return { stale: false, changed: false }
    })
    try {
      await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Effect.provideService(Scope.Scope, scope)))
      bridge["createProcFn"] = createProc
      return bridge
    } finally { load.mockRestore() }
  }

  test.each(["withdrawn", "queued", "other session"])("a slow context read cannot cancel the active request: %s", async (scenario: string) => {
    const mock = makeMockCtx()
    const scope = Effect.runSync(Scope.make())
    const { createProc, handles } = createFakeProcFactory()
    const reading = deferred()
    const context = deferred<never[]>()
    const marker = deferred()
    try {
      const bridge = await subscribedBridge(mock, scope, createProc)
      const sessionID = "sess-steer-active"
      const lm = bridge.createLanguageModel("gemini-4-hydrogen")
      const start = (text: string, abortSignal?: AbortSignal) => lm.doStream({
        headers: { "x-opencode-session-id": sessionID }, abortSignal,
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
      })
      const emit = (type: string, data: object) => mock.emitEvent({ type, data: { sessionID, ...data } })
      const abort = new AbortController()
      let { stream } = await start("Original", abort.signal)
      const proc = handles[0]
      mock.ctx.session.context = () => Effect.promise(() => {
        mock.ctx.session.context = () => Effect.succeed([])
        reading.resolve()
        return context.promise
      })
      if (scenario === "other session") {
        bridge.updateContextSnapshot("other", { systemText: "", agent: "build", tools: {} })
        emit("session.compaction.ended", { sessionID: "other", text: "summary" })
        await reading.promise
        abort.abort()
        await readAllParts(stream)
        emit("session.execution.interrupted", { reason: "user" })
        await new Promise<void>(resolve => setImmediate(resolve))
        stream = (await start("Replacement")).stream
      } else {
        proc.emitUpdate({ sessionUpdate: "tool_call", toolCallId: "native", name: "read_file", status: "in_progress" })
        const inboxID = "correction"
        emit("session.inbox.enqueued", { inboxID, item: { type: "user", delivery: "steer" } })
        await reading.promise
        if (scenario === "withdrawn") emit("session.inbox.cancelled", { inboxID })
        else emit("session.inbox.delivery.changed", { inboxID, delivery: "queue" })
        await new Promise<void>(resolve => setImmediate(resolve))
        proc.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "completed" })
      }
      // Wait for the subscription to consume the earlier events before ending the live prompt.
      bridge.handleToolResult = () => marker.resolve()
      emit("session.tool.success", { id: "marker" })
      context.resolve([])
      await marker.promise
      proc.promptCalls.at(-1)!.settle.resolve({ stopReason: "end_turn" })
      const last = (await readAllParts(stream)).at(-1)
      expect(last?.type === "finish" ? last.finishReason.raw : last).toBe("end_turn")
    } finally {
      context.resolve([])
      handles[0]?.promptCalls.at(-1)?.settle.resolve({ stopReason: "end_turn" })
      await Effect.runPromise(Scope.close(scope, undefined as any))
    }
  })

  test.each(["promoted", "withdrawn", "interrupted"])("startup steer via inbox events: %s", async (scenario) => {
    const mock = makeMockCtx()
    const scope = Effect.runSync(Scope.make())
    const authenticating = deferred()
    const resume = deferred()
    const { createProc, handles } = createFakeProcFactory({
      onAuthenticate: () => {
        authenticating.resolve()
        return resume.promise
      },
    })
    try {
      const bridge = await subscribedBridge(mock, scope, createProc)
      const sessionID = `sess-steer-${scenario}`
      const lm = bridge.createLanguageModel("gemini-4-hydrogen")
      const headers = { "x-opencode-session-id": sessionID }
      const abort = new AbortController()
      const opening = lm.doStream({
        headers,
        abortSignal: abort.signal,
        prompt: [{ role: "user", content: [{ type: "text", text: "Original" }] }],
      })
      await authenticating.promise
      const inbox = (event: string, inboxID: string, data = {}) =>
        mock.emitEvent({ type: `session.inbox.${event}`, data: { sessionID, inboxID, ...data } })
      inbox("enqueued", "correction", { item: { type: "user", delivery: "queue" } })
      inbox("delivery.changed", "correction", { delivery: "steer" })
      inbox("enqueued", "cancel", { item: { type: "user", delivery: "steer" } })
      inbox("enqueued", "delivered", { item: { type: "user", delivery: "steer" } })
      inbox("cancelled", "cancel")
      inbox("delivered", "delivered")
      if (scenario === "withdrawn") inbox("delivery.changed", "correction", { delivery: "queue" })
      if (scenario === "interrupted") {
        abort.abort(new Error("stopped during startup"))
        mock.emitEvent({ type: "session.execution.interrupted", data: { sessionID } })
      }
      // This marker passes through the same serial subscription after the inbox events.
      bridge.handleToolResult = () => resume.resolve()
      mock.emitEvent({ type: "session.tool.success", data: { sessionID, id: "marker" } })
      const proc = handles[0]
      if (scenario === "interrupted") {
        await expect(opening).rejects.toThrow("stopped during startup")
        expect(proc.promptCalls).toHaveLength(0)
      }
      const { stream } = scenario === "interrupted"
        ? await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "New request" }] }] })
        : await opening
      expect(proc.promptCalls).toHaveLength(scenario === "promoted" ? 0 : 1)
      expect(proc.cancelCalls).toHaveLength(0)
      proc.promptCalls[0]?.settle.resolve({ stopReason: "end_turn" })
      expect((await readAllParts(stream)).at(-1).finishReason).toEqual(
        scenario === "promoted"
          ? { unified: "tool-calls", raw: "steered" }
          : { unified: "stop", raw: "end_turn" },
      )
    } finally {
      resume.resolve()
      await Effect.runPromise(Scope.close(scope, undefined as any))
    }
  })

  test("subscribes to session.inbox.enqueued & session.inbox.delivery.changed, filters by user + steer + steerEnabled", async () => {
    const steerCalls: string[] = []
    const origHandleSteer = SessionBridgeManager.prototype.handleSteer
    const origHasSession = SessionBridgeManager.prototype.hasSession

    SessionBridgeManager.prototype.handleSteer = async function (sid: string) {
      steerCalls.push(sid)
    }
    SessionBridgeManager.prototype.hasSession = function (sid: string) {
      return sid === "acp-session"
    }

    try {
      // 1. Default enabled (`steerEnabled: true`)
      const mock1 = makeMockCtx()
      const scope1 = Effect.runSync(Scope.make())
      await Effect.runPromise(
        (pluginDef as any).effect(mock1.ctx).pipe(Effect.provideService(Scope.Scope, scope1)),
      )

      const sub = mock1.eventSubscribers[0]
      expect(sub).toBeDefined()
      expect(sub.types).toContain("session.inbox.enqueued")
      expect(sub.types).toContain("session.inbox.delivery.changed")

      // Ignored: delivery === "queue"
      mock1.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-queued-user",
          item: { type: "user", delivery: "queue", payload: { text: "later" } },
        },
      })
      // Ignored: non-user item with delivery === "steer"
      mock1.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-synthetic",
          item: { type: "synthetic", delivery: "steer", payload: { text: "note" } },
        },
      })
      // Ignored: non-user item promoted via delivery.changed
      mock1.emitEvent({
        type: "session.inbox.delivery.changed",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-synthetic",
          delivery: "steer",
        },
      })
      // Ignored: delivery.changed back to "queue"
      mock1.emitEvent({
        type: "session.inbox.delivery.changed",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-queued-user",
          delivery: "queue",
        },
      })
      // Ignored: unknown (non-ACP) session
      mock1.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "other-provider-session",
          inboxID: "msg-other",
          item: { type: "user", delivery: "steer", payload: { text: "steer other" } },
        },
      })

      await new Promise((r) => setTimeout(r, 30))
      expect(steerCalls).toEqual([])

      // Triggered: user + steer on enqueued
      mock1.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-steer-1",
          item: { type: "user", delivery: "steer", payload: { text: "steer now" } },
        },
      })
      // Triggered: previously queued user item promoted to steer via delivery.changed
      mock1.emitEvent({
        type: "session.inbox.delivery.changed",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-queued-user",
          delivery: "steer",
        },
      })

      await waitUntil(() => steerCalls.length === 2)
      expect(steerCalls).toEqual(["acp-session", "acp-session"])
      await Effect.runPromise(Scope.close(scope1, undefined as any))

      // 2. Disabled via options.steer: false
      steerCalls.length = 0
      const mock2 = makeMockCtx({ options: { steer: false } })
      const scope2 = Effect.runSync(Scope.make())
      await Effect.runPromise(
        (pluginDef as any).effect(mock2.ctx).pipe(Effect.provideService(Scope.Scope, scope2)),
      )

      mock2.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-steer-off",
          item: { type: "user", delivery: "steer", payload: { text: "ignored" } },
        },
      })
      mock2.emitEvent({
        type: "session.inbox.delivery.changed",
        data: {
          sessionID: "acp-session",
          inboxID: "msg-steer-off-2",
          delivery: "steer",
        },
      })
      await new Promise((r) => setTimeout(r, 30))
      expect(steerCalls).toEqual([])
      await Effect.runPromise(Scope.close(scope2, undefined as any))
    } finally {
      SessionBridgeManager.prototype.handleSteer = origHandleSteer
      SessionBridgeManager.prototype.hasSession = origHasSession
    }
  })

  test("P0-1: drops out-of-order enqueued/delivery.changed for already-settled inboxIDs (even before hasSession)", async () => {
    const steerCalls: Array<{ sid: string; inboxID: string }> = []
    const origHandleSteer = SessionBridgeManager.prototype.handleSteer
    const origHasSession = SessionBridgeManager.prototype.hasSession
    let sessionKnown = false

    SessionBridgeManager.prototype.handleSteer = async function (sid: string, inboxID = "") {
      steerCalls.push({ sid, inboxID })
    }
    SessionBridgeManager.prototype.hasSession = function (sid: string) {
      return sessionKnown && sid === "ses-race"
    }

    const mock = makeMockCtx()
    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(
        (pluginDef as any).effect(mock.ctx).pipe(Effect.provideService(Scope.Scope, scope)),
      )

      // delivered/cancelled arrive BEFORE bridge.hasSession("ses-race") becomes true
      mock.emitEvent({
        type: "session.inbox.delivered",
        data: { sessionID: "ses-race", inboxID: "msg-delivered-early" },
      })
      mock.emitEvent({
        type: "session.inbox.cancelled",
        data: { sessionID: "ses-race", inboxID: "msg-cancelled-early" },
      })
      await new Promise((r) => setTimeout(r, 15))
      sessionKnown = true

      // Lagging enqueued & delivery.changed for already-settled inboxIDs must be dropped synchronously
      mock.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "ses-race",
          inboxID: "msg-delivered-early",
          item: { type: "user", delivery: "steer", payload: { text: "self" } },
        },
      })
      mock.emitEvent({
        type: "session.inbox.delivery.changed",
        data: {
          sessionID: "ses-race",
          inboxID: "msg-delivered-early",
          delivery: "steer",
        },
      })
      mock.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "ses-race",
          inboxID: "msg-cancelled-early",
          item: { type: "user", delivery: "steer", payload: { text: "cancelled" } },
        },
      })
      // Genuine fresh steer still fires
      mock.emitEvent({
        type: "session.inbox.enqueued",
        data: {
          sessionID: "ses-race",
          inboxID: "msg-genuine-steer",
          item: { type: "user", delivery: "steer", payload: { text: "real steer" } },
        },
      })

      await waitUntil(() => steerCalls.length === 1)
      await new Promise((r) => setTimeout(r, 20))
      expect(steerCalls).toEqual([{ sid: "ses-race", inboxID: "msg-genuine-steer" }])
    } finally {
      await Effect.runPromise(Scope.close(scope, undefined as any))
      SessionBridgeManager.prototype.handleSteer = origHandleSteer
      SessionBridgeManager.prototype.hasSession = origHasSession
    }
  })

  test("P0-1: handleSteer ignores inboxID already present in session.context without prior delivered event, while genuine mid-turn steer cancels", async () => {
    const contextMessages: Array<{ id: string; type: string }> = [
      { id: "msg-already-in-ctx", type: "user" },
    ]
    const { ctx } = makeMockCtx()
    ;(ctx.session as any).context = () => Effect.succeed(contextMessages)

    const authenticating = deferred()
    const resumeAuth = deferred()
    const { createProc, handles } = createFakeProcFactory({
      onAuthenticate: () => {
        authenticating.resolve()
        return resumeAuth.promise
      },
    })
    const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
      readPreamble: () => undefined,
    })
    const lm = bridge.createLanguageModel("gemini-4-hydrogen")
    const sid = "ses-self-steer-ctx"
    const headers = { "x-opencode-session-id": sid }

    try {
      // 1. During startup window: stale inboxID already in context must NOT arm startupSteers
      const opening = lm.doStream({
        headers,
        prompt: [{ role: "user", content: [{ type: "text", text: "Initial task" }] }],
      })
      await authenticating.promise
      await bridge.handleSteer(sid, "msg-already-in-ctx")
      resumeAuth.resolve()

      const res = await opening
      const reader = readAllParts(res.stream)
      await waitUntil(() => handles[0]?.promptCalls.length === 1)
      const h = handles[0]
      const acpSid = h.promptCalls[0].sid

      // 2. During active turn: stale inboxID already in context must NOT cancel the turn
      await bridge.handleSteer(sid, "msg-already-in-ctx")
      expect(h.cancelCalls).toEqual([])

      // 3. Genuine mid-turn steer (inboxID NOT yet in session.context) cancels cleanly
      h.promptCalls[0].settle.resolve({ stopReason: "cancelled" })
      const steerPromise = bridge.handleSteer(sid, "msg-genuine-mid-turn")
      // Re-test on a live unsettled turn to verify cancel fires
      await steerPromise
      const parts1 = await reader
      expect(parts1.at(-1)?.finishReason?.raw).toBe("cancelled")

      // Start turn 2 and verify genuine mid-turn steer cancels an unsettled prompt
      const res2 = await lm.doStream({
        headers,
        prompt: [{ role: "user", content: [{ type: "text", text: "Second task" }] }],
      })
      const reader2 = readAllParts(res2.stream)
      await waitUntil(() => h.promptCalls.length === 2)
      await bridge.handleSteer(sid, "msg-already-in-ctx")
      expect(h.cancelCalls).toEqual([])

      const steer2 = bridge.handleSteer(sid, "msg-real-mid-turn-2")
      await waitUntil(() => h.cancelCalls.length === 1)
      expect(h.cancelCalls).toEqual([acpSid])
      h.promptCalls[1].settle.resolve({ stopReason: "cancelled" })
      await steer2
      const parts2 = await reader2
      expect(parts2.at(-1)?.finishReason).toEqual({ unified: "tool-calls", raw: "steered" })
    } finally {
      resumeAuth.resolve()
      await bridge.disposeAll()
    }
  })

  test("steer before visible output (reasoning-only or whitespace-only) closes with tool-calls/steered to avoid OpenCode EmptyResponse loop", async () => {
    for (const kind of ["reasoning-only", "whitespace-only", "visible-after-whitespace"] as const) {
      const { ctx } = makeMockCtx()
      const { createProc, handles } = createFakeProcFactory()
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
        createProc,
        pluginConfig: resolvePluginConfig(undefined, {}),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const sid = `sess-steer-empty-${kind}`
      try {
        const turn1 = await lm.doStream({
          headers: { "x-opencode-session-id": sid },
          prompt: [{ role: "user", content: [{ type: "text", text: "Analyze data" }] }],
        } as any)
        const partsPromise = readAllParts(turn1.stream)
        await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
        const handle = handles[0]

        if (kind === "reasoning-only") {
          handle.emitUpdate({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Deep thinking without visible text..." },
          })
        } else if (kind === "whitespace-only") {
          handle.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "   \n\t  " },
          })
        } else {
          handle.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "   " },
          })
          handle.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Actual answer" },
          })
        }

        await bridge.handleSteer(sid)
        const parts = await partsPromise
        expect(parts.find((p) => p.type === "finish")?.finishReason).toEqual({
          unified: kind === "visible-after-whitespace" ? "stop" : "tool-calls",
          raw: "steered",
        })
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("Step 2 buffered visible text restores stepHasVisibleOutput so steer closes with stop/steered", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-steer-step2-buffered-visible"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        execute: {
          description: "Run JS code",
          input: { type: "object", properties: { code: { type: "string" } } },
        },
      },
    })
    const lm = bridge.createLanguageModel("gemini-3-flash")
    try {
      const turn1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "Run code" }] }],
      } as any)
      const parts1Promise = readAllParts(turn1.stream)
      await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
      const handle = handles[0]

      handle.emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "acp-mcp-buf",
        name: "mcp_oc_execute",
        status: "in_progress",
      })
      const mcpCallPromise = (bridge as any).handleIncomingMcpCall(
        sid,
        "execute",
        { code: "return 1" },
        new AbortController().signal,
      )
      const parts1 = await parts1Promise
      const toolCallPart = parts1.find((p) => p.type === "tool-call" && p.toolName === "execute")
      expect(toolCallPart).toBeDefined()

      // Visible text arrives while Step 1 controller is detached -> goes into bufferedParts.
      handle.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Buffered visible reply" },
      })

      const turn2 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [
          { role: "user", content: [{ type: "text", text: "Run code" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: toolCallPart.toolCallId,
                toolName: "execute",
                output: { type: "text", value: "1" },
              },
            ],
          },
        ],
      } as any)
      const parts2Promise = readAllParts(turn2.stream)
      await mcpCallPromise
      handle.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "acp-mcp-buf",
        status: "completed",
      })

      await bridge.handleSteer(sid)
      const parts2 = await parts2Promise
      expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
        unified: "stop",
        raw: "steered",
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("P0: deferred steer while pendingMcpCalls is open avoids EmptyResponse on both prompt settle and MCP abort", async () => {
    for (const outcome of ["prompt-settle", "mcp-abort"] as const) {
      const { ctx } = makeMockCtx()
      const { createProc, handles } = createFakeProcFactory()
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
        createProc,
        pluginConfig: resolvePluginConfig(undefined, {}),
      })
      const sid = `sess-steer-pending-mcp-${outcome}`
      const lm = bridge.createLanguageModel("gemini-4-neon")
      try {
        const turn1 = await lm.doStream({
          headers: { "x-opencode-session-id": sid },
          prompt: [{ role: "user", content: [{ type: "text", text: "Run tool" }] }],
        } as any)
        const partsPromise = readAllParts(turn1.stream)
        await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
        const handle = handles[0]

        const mcpAbort = new AbortController()
        const mcpPromise = (bridge as any).handleIncomingMcpCall(
          sid,
          "execute",
          { code: "return 1" },
          mcpAbort.signal,
        )

        // The first steer is deferred before the scheduled tool flush.
        await bridge.handleSteer(sid)
        expect(handle.cancelCalls).toEqual([])

        if (outcome === "prompt-settle") {
          handle.promptCalls[0].settle.resolve({ stopReason: "end_turn" })
        } else {
          mcpAbort.abort()
        }

        const [parts, mcpRes] = await Promise.all([partsPromise, mcpPromise])
        expect(mcpRes.isError).toBe(true)
        if (outcome === "mcp-abort") {
          expect(handle.cancelCalls).toEqual([handle.promptCalls[0].sid])
        }
        const finish = parts.find((p) => p.type === "finish")
        expect(finish?.finishReason).toEqual({ unified: "tool-calls", raw: "steered" })
        expect(finish?.providerMetadata?.[ACP_PROVIDER_ID]?.forkCheckpoint).toBeUndefined()
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("deferred steer triggers after the final tool result and a pre-aborted MCP signal does not leak", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
    })
    const sid = "sess-steer-step2-deferred"
    bridge.updateContextSnapshot(sid, {
      systemText: "",
      agent: "build",
      tools: {
        execute: {
          description: "Run JS code",
          input: { type: "object", properties: { code: { type: "string" } } },
        },
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const turn1 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "Run execute" }] }],
      } as any)
      const parts1Promise = readAllParts(turn1.stream)
      await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
      const handle = handles[0]

      // Pre-aborted signal returns immediately without registering in pendingMcpCalls.
      const aborted = new AbortController()
      aborted.abort()
      const abortedRes = await (bridge as any).handleIncomingMcpCall(
        sid,
        "execute",
        { code: "return 0" },
        aborted.signal,
      )
      expect(abortedRes.isError).toBe(true)

      // Live MCP call (without activeRelayedTools entry) flushes Step 1 -> dispatchedCallIds.
      const mcpPromise = (bridge as any).handleIncomingMcpCall(
        sid,
        "execute",
        { code: "return 1" },
        new AbortController().signal,
      )
      const parts1 = await parts1Promise
      const toolCallPart = parts1.find((p) => p.type === "tool-call" && p.toolName === "execute")
      expect(toolCallPart).toBeDefined()

      // Steer arrives while OpenCode is executing the tool.
      await bridge.handleSteer(sid)
      expect(handle.cancelCalls).toEqual([])

      // Step 2 returns the result before triggering the deferred steer.
      const turn2 = await lm.doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [
          { role: "user", content: [{ type: "text", text: "Run execute" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: toolCallPart.toolCallId,
                toolName: "execute",
                output: { type: "text", value: "1" },
              },
            ],
          },
        ],
      } as any)
      const [parts2, mcpRes] = await Promise.all([readAllParts(turn2.stream), mcpPromise])
      expect(mcpRes).toEqual({ content: [{ type: "text", text: "1" }], isError: false })
      expect(handle.cancelCalls).toEqual([handle.promptCalls[0].sid])
      expect(parts2.find((p) => p.type === "finish")?.finishReason).toEqual({
        unified: "tool-calls",
        raw: "steered",
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("startup corrections are new input; prior replies and tool calls belong to history", async () => {
    const first = { role: "user", content: [{ type: "text", text: "First" }] } as const
    const reply = { role: "assistant", content: [{ type: "text", text: "Reply" }] } as const
    const user = { role: "user", content: [{ type: "text", text: "Follow-up" }] } as const
    const tool = { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "execute",
      output: { type: "text", value: "ok" } }] } as const
    for (const prompt of [[first], [first, user], [first, reply], [first, reply, tool], [first, reply, user]]) {
      const input = await resolvePromptInput({ prompt: prompt as LanguageModelV3Prompt }, "history", async () => undefined)
      expect(input.hasHistory).toBe(prompt.some(m => m.role === "assistant"))
    }
  })

  test("empty steered ACP steps cannot mask prior non-ACP history", async () => {
    for (const steeredContent of [
      [],
      [{ type: "reasoning", text: "Thinking only..." }],
      [{ type: "text", text: "  \n\t " }],
    ]) {
      const { ctx } = makeMockCtx()
      ;(ctx.session as any).context = () =>
        Effect.succeed([
          {
            id: "msg-foreign",
            type: "assistant",
            model: { providerID: "openai", id: "gpt-5" },
            content: [{ type: "text", text: "Foreign answer" }],
            finish: "stop",
            time: { created: 1, completed: 2 },
          },
          {
            id: "msg-steered-empty",
            type: "assistant",
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
            content: steeredContent,
            finish: "tool-calls",
            rawFinish: "steered",
            native: { acp: true },
            time: { created: 3, completed: 4 },
          },
          {
            id: "msg-user-steer",
            type: "user",
            text: "Steer correction",
            time: { created: 5 },
          },
        ])
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
      })
      try {
        const messages = await bridge["readSessionContext"]("ses-empty-steered-ctx")
        expect(bridge["hasUnseenNonAcpInContextMessages"](messages!)).toBe(true)
      } finally {
        await bridge.disposeAll()
      }
    }

  })

  test("a fresh ACP session receives the checkpoint as bounded history before new input", async () => {
    const { ctx } = makeMockCtx()
    const { createProc, handles } = createFakeProcFactory()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-steer-test", undefined, {
      createProc,
      pluginConfig: resolvePluginConfig(undefined, {}),
      readPreamble: () => undefined,
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const res = await lm.doStream({
        headers: { "x-opencode-session-id": "ses-fresh-compaction-cp" },
        prompt: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "<conversation-checkpoint>\n<summary>Earlier work</summary>\n</conversation-checkpoint>",
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "Continue task" }] },
        ],
      } as any)
      await waitUntil(() => handles.length === 1 && handles[0].promptCalls.length === 1)
      expect(handles[0].promptCalls[0].blocks).toEqual([
        {
          type: "text",
          text: expect.stringContaining(`${TEXT_ONLY_HANDOFF_HEADER}\n[Historical user]: <conversation-checkpoint>\n<summary>Earlier work</summary>\n</conversation-checkpoint>`),
        },
        { type: "text", text: "Continue task" },
      ])
      handles[0].promptCalls[0].settle.resolve({ stopReason: "end_turn" })
      await readAllParts(res.stream)
    } finally {
      await bridge.disposeAll()
    }
  })
})
