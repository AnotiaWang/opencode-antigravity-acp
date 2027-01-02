import { expect, spyOn, test } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import * as Form from "@opencode/schema/form"
import { Effect, Schema } from "effect"
import {
  extractAcpAutoReview,
  formatAcpAutoReviewNote,
  type AcpElicitationRequestParams,
  type AcpPermissionOption,
  type AcpPermissionRequestParams,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import { resolvePluginConfig } from "../src/config.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { capturePromptOrigins } from "../src/prompt-input.js"
import { elicitationToForm, elicitationToQuestions } from "../src/question-bridge.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { deferred, waitUntil } from "./_helpers/async.js"
import { createFakeProc } from "./_helpers/fake-proc.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"
import { readAllParts as readParts } from "./_helpers/stream.js"

async function startTurn(options: {
  readonly userID?: string
  readonly mode?: "auto" | "turbo"
  readonly pure?: boolean
  readonly warm?: boolean
  readonly steer?: boolean
  readonly agentVersion?: string
  readonly liveEntries?: () => Promise<[]>
  readonly permissionAssert?: () => Effect.Effect<void, unknown>
  readonly nativeForms?: boolean
  readonly createForm?: (input: any) => Effect.Effect<unknown, unknown>
  readonly backgroundTextIdleFlushMs?: number
  readonly backgroundCommandPollMs?: number
  readonly steerRelayAckTimeoutMs?: number
  readonly nativeSwarm?: boolean
  readonly readToolStep?: (acpSessionId: string, toolCallId: string) => any
  readonly initialPrompt?: LanguageModelV3Prompt
  readonly initialOrigins?: Parameters<typeof capturePromptOrigins>[0]
} = {}) {
  const cwd = process.cwd()
  const sessionID = `turn-permission-${crypto.randomUUID()}`
  const acpSessionID = `${sessionID}-acp`
  const approvals: string[] = []
  const approvalInputs: Array<Record<string, any>> = []
  const cancelledForms: string[] = []
  const prompt = deferred<AcpPromptResult>()
  const cancelEntered = deferred<void>()
  let onCancelHook: (() => void) | undefined
  let callbacks!: AcpProcessOptions
  const proc = createFakeProc({
    sessionId: acpSessionID,
    agentVersion: options.agentVersion,
    supportsAppend: options.liveEntries ? true : undefined,
    onPrompt: () => prompt.promise,
    onCancel: () => {
      cancelEntered.resolve()
      onCancelHook?.()
    },
  })
  const { ctx, storage } = createMockCtx({
    directory: cwd,
    liveEntries: options.liveEntries,
    sessionForm: options.createForm && {
      create: options.createForm,
      cancel: ({ formID }: { formID: string }) => Effect.sync(() => { cancelledForms.push(formID) }),
    },
    permissionAssert: (input: { metadata: { tool: string } }) => {
      approvals.push(input.metadata.tool)
      approvalInputs.push(input)
      return options.permissionAssert?.() ?? Effect.void
    },
  })
  const bridge = new SessionBridgeManager(ctx, cwd, undefined, {
    pluginConfig: resolvePluginConfig({
      defaultMode: options.mode ?? "ask", steer: options.steer, nativeForms: options.nativeForms,
      eagerMcpServers: options.warm ? ["oc"] : [],
    }, {}),
    createProc: (opts) => {
      callbacks = opts
      return proc
    },
    discoverAgyMcps: () => [],
    readPreamble: () => undefined,
    readUsageDbBaseline: () => undefined,
    ...(options.readToolStep ? { readToolStep: options.readToolStep } : {}),
    ...(options.backgroundTextIdleFlushMs !== undefined
      ? { backgroundTextIdleFlushMs: options.backgroundTextIdleFlushMs }
      : {}),
    ...(options.backgroundCommandPollMs !== undefined
      ? { backgroundCommandPollMs: options.backgroundCommandPollMs }
      : {}),
    ...(options.steerRelayAckTimeoutMs !== undefined
      ? { steerRelayAckTimeoutMs: options.steerRelayAckTimeoutMs }
      : {}),
  })
  async function cleanup() {
    prompt.resolve({ stopReason: "end_turn" })
    await bridge.disposeAll()
  }
  try {
    if (options.pure) await bridge.setCodeMode(sessionID, false)
    if (options.warm) await bridge["ensureAcpSession"](bridge["getOrCreateSession"](sessionID))
    bridge.updateContextSnapshot(sessionID, {
      systemText: "",
      agent: "build",
      tools: options.pure ? {} : {
        execute: { description: "Run code", input: { type: "object" } },
        question: { description: "Ask a question", input: { type: "object" } },
        openchamber_render: { description: "Render inline HTML page", input: { type: "object" } },
      },
    })
    const model = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": sessionID }
    const user: LanguageModelV3Prompt[number] = { role: "user", content: [{ type: "text", text: "Use a tool" }] }
    const initialPrompt = options.initialPrompt ?? [user]
    const originMessages = options.initialOrigins ?? (options.userID
      ? initialPrompt.map((m, i) => i === initialPrompt.length - 1 ? { ...m, id: options.userID } : m)
      : undefined)
    const { stream } = await model.doStream({ headers, prompt: initialPrompt, providerOptions: originMessages ? {
      [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(originMessages as any, sessionID) },
    } : undefined })
    const session = bridge["sessions"].get(sessionID)!
    if (options.nativeSwarm) {
      session.nativeSwarm = {
        acpSessionId: acpSessionID,
        workers: new Set(["worker-1"]),
        unknownWorkersActive: false,
      }
    }
    return {
      bridge, sessionID, session, turn: session.activeTurn!, proc, ctx, storage, approvals, approvalInputs, cancelledForms,
      stream, model, headers, user, prompt, cancelEntered, cleanup,
      setOnCancel: (fn?: () => void) => { onCancelHook = fn },
      emit: (update: AcpSessionUpdate) => callbacks.onUpdate!(acpSessionID, update),
      permission: (
        name: string,
        options?: readonly AcpPermissionOption[],
        extra?: Partial<AcpPermissionRequestParams>,
      ) => callbacks.onPermissionRequest!({
        sessionId: acpSessionID,
        ...extra,
        toolCall: { name, ...(extra?.toolCall ?? {}) },
        options: options ?? [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
      }),
      elicit: (toolCallId?: string) => callbacks.onElicitation!({
        sessionId: acpSessionID, toolCallId, mode: "form", message: "Pick a color",
        requestedSchema: {
          type: "object",
          properties: {
            q0: {
              type: "string",
              title: "Pick a color",
              oneOf: [{ const: "blue", title: "Blue" }, { const: "green", title: "Green" }],
            },
          },
          required: ["q0"],
        },
      }),
      elicitRaw: (params: Omit<AcpElicitationRequestParams, "sessionId">) =>
        callbacks.onElicitation!({ sessionId: acpSessionID, ...params }),
      relay: (signal = new AbortController().signal, toolName = "execute", args: unknown = {}) =>
        bridge["handleIncomingMcpCall"](sessionID, toolName, args, signal),
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

test("Ask and auto approvals prefer allow_once regardless of wire order", async () => {
  const once = { kind: "allow_once", optionId: "once" }
  const always = { kind: "allow_always", optionId: "always" }
  const reject = { kind: "reject_once", optionId: "reject" }
  for (const mode of ["ask", "auto"] as const) {
    const turn = await startTurn(mode === "ask" ? {} : { mode })
    try {
      expect(await turn.permission("local-tool", [always, reject, once])).toEqual({ outcome: "selected", optionId: "once" })
      expect(await turn.permission("local-tool", [reject, always])).toEqual({ outcome: "selected", optionId: "always" })
      expect(await turn.permission("local-tool", [reject])).toEqual({ outcome: "cancelled" })
    } finally {
      await turn.cleanup()
    }
  }
})

test("ask mode approves native oc_* tools through OpenCode and emits only their ACP tool cards", async () => {
  const run = await startTurn()
  try {
    expect(await run.permission("mcp_oc_db_drop")).toEqual({ outcome: "selected", optionId: "allow" })
    expect(await run.permission("mcp_oc_execute")).toEqual({ outcome: "selected", optionId: "allow" })
    expect(run.approvals).toEqual(["mcp_oc_db_drop"])

    run.emit({ sessionUpdate: "tool_call", toolCallId: "native", name: "mcp_oc_db_drop", status: "in_progress" })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "relay", name: "mcp_oc_execute", status: "in_progress" })
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" })
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "completed" })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(run.stream)
    expect(parts.filter((part) => part.type === "tool-call")).toEqual([
      expect.objectContaining({ toolCallId: "native", providerExecuted: true }),
    ])
    expect(parts.filter((part) => part.type === "tool-result").map((part) => part.toolCallId)).toEqual(["native"])
  } finally {
    await run.cleanup()
  }
})

test("Pure ACP without a relay respects a denied permission for mcp_oc_execute", async () => {
  const run = await startTurn({ pure: true, permissionAssert: () => Effect.fail("denied") })
  try {
    expect(await run.permission("mcp_oc_execute")).toEqual({ outcome: "selected", optionId: "deny" })
    expect(run.approvals).toEqual(["mcp_oc_execute"])
  } finally {
    await run.cleanup()
  }
})

test("interrupt errors and closes the old stream without clearing a replacement turn", async () => {
  const run = await startTurn()
  try {
    const replacement = {
      ...run.turn,
      bufferedParts: [] as LanguageModelV3StreamPart[],
      controller: undefined,
      controllerCleanup: undefined,
    }
    run.setOnCancel(() => {
      run.session.activeTurn = replacement
    })
    await run.bridge.handleInterrupt(run.sessionID, "Cancelled for replacement")
    await run.cancelEntered.promise

    expect(await readParts(run.stream)).toContainEqual({
      type: "error", error: new Error("Cancelled for replacement"),
    })
    expect(run.session.activeTurn).toBe(replacement)
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new turn" } })
    expect(replacement.bufferedParts).toContainEqual(expect.objectContaining({ type: "text-delta", delta: "new turn" }))
  } finally {
    await run.cleanup()
  }
})

test.each(["interrupt", "steer"] as const)("%s rejects late MCP and elicitation before registering them", async (stop) => {
  const run = await startTurn({ mode: stop === "interrupt" ? "auto" : "turbo" })
  try {
    let relay!: ReturnType<typeof run.relay>
    let elicitation!: ReturnType<typeof run.elicit>
    let permExecute!: ReturnType<typeof run.permission>
    let permDrop!: ReturnType<typeof run.permission>
    run.setOnCancel(() => {
      relay = run.relay()
      elicitation = run.elicit()
      permExecute = run.permission("mcp_oc_execute")
      permDrop = run.permission("mcp_oc_db_drop")
      expect(run.turn.pendingMcpCalls.size).toBe(0)
      expect(run.turn.flushTimer).toBeUndefined()
    })
    const stopping = stop === "interrupt"
      ? run.bridge.handleInterrupt(run.sessionID)
      : run.bridge.handleSteer(run.sessionID)
    await run.cancelEntered.promise
    if (stop === "steer") run.prompt.resolve({ stopReason: "cancelled" })

    expect(await relay).toMatchObject({ isError: true })
    expect(await elicitation).toEqual({ action: "cancel" })
    expect(await permExecute).toEqual({ outcome: "cancelled" })
    expect(await permDrop).toEqual({ outcome: "cancelled" })
    expect(run.approvals).toEqual([])

    await stopping
    expect((await readParts(run.stream)).filter((part) => part.type.startsWith("tool-"))).toEqual([])
  } finally {
    await run.cleanup()
  }
})

test("a terminal flush rejects only unsent relay calls even with no controller", async () => {
  const run = await startTurn()
  try {
    const dispatched = run.relay()
    run.bridge["tryFlushToolCalls"](run.session, run.turn)
    expect(run.turn.controller).toBeUndefined()
    const signal = new AbortController().signal
    const removeAbortListener = spyOn(signal, "removeEventListener")
    const unsent = run.relay(signal)
    run.turn.finished = true
    run.bridge["tryFlushToolCalls"](run.session, run.turn)
    expect(run.turn.pendingMcpCalls.size).toBe(1)
    expect(run.turn.dispatchedCallIds.size).toBe(1)
    expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))
    expect(await unsent).toEqual({
      content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
      isError: true,
    })
    await run.bridge.handleInterrupt(run.sessionID)
    expect(await dispatched).toMatchObject({ isError: true })
  } finally {
    await run.cleanup()
  }
})

async function relayStep(run: Awaited<ReturnType<typeof startTurn>>, count = 1, toolName = "execute") {
  const replies = Array.from({ length: count }, () => run.relay(undefined, toolName))
  run.bridge["tryFlushToolCalls"](run.session, run.turn)
  const ids = (await readParts(run.stream)).filter(p => p.type === "tool-call" && !p.providerExecuted).map(p => p.toolCallId)
  expect(ids).toHaveLength(count)
  const resume = (text?: string, options: {
    model?: typeof run.model
    hook?: Parameters<typeof capturePromptOrigins>[0]
    resultText?: string
  } = {}) => (options.model ?? run.model).doStream({
    headers: run.headers,
    providerOptions: options.hook && {
      [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(options.hook, run.sessionID) },
    },
    prompt: [run.user, { role: "tool", content: [{
      type: "tool-result", toolCallId: ids[0], toolName, output: { type: "text", value: options.resultText ?? "final text" },
    }] }, ...(text ? [{ role: "user" as const, content: [{ type: "text" as const, text }] }] : [])],
  })
  return { ids, replies, resume }
}

test.each(["eager", "lazy"])("%s relay after warm refresh never waits on its own ACP tool", async kind => {
  const run = await startTurn({ warm: true, permissionAssert: () => Effect.fail("denied") })
  try {
    const [warm, live] = run.proc.newSessionCalls
    const initial = warm.mcpServers![0].name
    const requested = live.mcpServers![0].name
    // agy 1.6.2 disambiguates the same server name on a new URL, even after close.
    const server = requested === initial ? `${initial}_7bcf1fae` : requested
    const name = kind === "eager" ? `mcp_${server}_execute` : "call_mcp_tool"
    const rawInput = kind === "eager" ? {} : { ServerName: server, ToolName: "execute", Arguments: {} }
    run.emit({ sessionUpdate: "tool_call", toolCallId: "relay", name, rawInput, status: "in_progress" })
    expect(run.turn.activeNativeTools.size).toBe(0)
    expect(run.turn.activeRelayedTools.has("relay")).toBe(true)
    expect(live.eagerMcpServers).toEqual([server])
    expect(await run.permission(name, undefined, { toolCall: { rawInput } })).toEqual({ outcome: "selected", optionId: "allow" })
    for (const other of [initial, "oc_deadbeef"]) {
      const denied = { outcome: "selected", optionId: "deny" }
      expect(await run.permission(`mcp_${other}_execute`)).toEqual(denied)
      expect(await run.permission("call_mcp_tool", undefined, { toolCall: {
        rawInput: { ServerName: other, ToolName: "execute" },
      } })).toEqual(denied)
    }
    const { replies, resume } = await relayStep(run)
    const { stream } = await resume()
    expect((await replies[0]).content).toEqual([{ type: "text", text: "final text" }])
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" })
    run.prompt.resolve({ stopReason: "end_turn" })
    expect((await readParts(stream)).some(p => p.type === "tool-result")).toBe(false)
    expect(run.proc.cancelCalls).toEqual([])
  } finally { await run.cleanup() }
})

test("a missing parallel result settles safely once the native prompt has ended", async () => {
  const run = await startTurn()
  try {
    const { replies, resume } = await relayStep(run, 2)
    const { stream } = await resume()
    expect(await replies[0]).toMatchObject({ isError: false })
    run.prompt.resolve({ stopReason: "end_turn" })
    const [missing] = await Effect.runPromise(
      Effect.promise(() => Promise.all([replies[1], readParts(stream)])).pipe(Effect.timeout("2 seconds")),
    )
    expect(missing.isError).toBe(true)
    expect(run.proc.promptCalls).toHaveLength(1)
  } finally { await run.cleanup() }
})

test.each(["context", "late event"])("a result removed by a later hook stays hidden from %s", async (source: string) => {
  const run = await startTurn()
  try {
    const { ids: [visible, hidden], replies, resume } = await relayStep(run, 2)
    const content = [
      { type: "text" as const, text: "private marker" },
      ...(source === "context" ? [{ type: "file" as const, mime: "image/png", uri: "data:image/png;base64,aQ==" }] : []),
    ]
    if (source === "context") run.ctx.session.context = () => Effect.succeed([{ type: "assistant", content: [
      { type: "tool", id: hidden, state: { status: "completed", content } },
    ] }])
    // Both results reached the context hook. Only the first survived in the final SDK request.
    const { stream } = await resume(undefined, { hook: [{ role: "tool", content: [
      { type: "tool-result", name: "execute", id: visible, result: { type: "text", value: "final text" } },
      { type: "tool-result", name: "execute", id: hidden, result: { type: "content", value: content } },
    ] }] })
    if (source === "late event") run.bridge.handleToolResult(run.sessionID, hidden, { content }, false)
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
    expect((await replies[0]).content).toEqual([{ type: "text", text: "final text" }])
    expect(JSON.stringify(await replies[1])).not.toMatch(/private marker|aQ==/)
  } finally { await run.cleanup() }
})

test("an earlier hook can hide entire parallel calls while a visible unfinished call still receives its result", async () => {
  const run = await startTurn()
  try {
    const { ids: [visible, pending, cached, stored, late], replies } = await relayStep(run, 5)
    const content = [{ type: "text", text: "private marker" }, { type: "file", mime: "image/png", uri: "data:image/png;base64,aQ==" }]
    run.bridge.handleToolResult(run.sessionID, cached, { content }, false)
    run.ctx.session.context = () => Effect.succeed([{ type: "assistant", content: [
      { type: "tool", id: stored, state: { status: "completed", content } },
    ] }])
    const calls = [visible, pending]
    const result = { type: "text" as const, value: "public" }
    const origins = capturePromptOrigins([
      { role: "assistant", content: calls.map(id => ({ type: "tool-call" as const, id, name: "execute", input: {} })) },
      { role: "tool", content: [{ type: "tool-result", id: visible, name: "execute", result }] },
    ], run.sessionID)
    const { stream } = await run.model.doStream({ headers: run.headers,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: origins } },
      prompt: [run.user,
        { role: "assistant", content: calls.map(toolCallId => ({ type: "tool-call" as const, toolCallId, toolName: "execute", input: {} })) },
        { role: "tool", content: [{ type: "tool-result", toolCallId: visible, toolName: "execute", output: result }] },
      ],
    })
    run.bridge.handleToolResult(run.sessionID, late, { content }, false)
    expect(run.turn.pendingMcpCalls.has(pending)).toBe(true)
    run.bridge.handleToolResult(run.sessionID, pending, { error: { message: "denied" } }, true)
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
    const [first, second, ...hidden] = await Promise.all(replies)
    const payload = JSON.stringify(hidden)
    expect(payload).not.toContain("private marker")
    expect(payload).not.toContain("aQ==")
    expect(hidden.every(reply => reply.isError)).toBe(true)
    expect(first.content).toEqual([{ type: "text", text: "public" }])
    expect(second).toEqual({ isError: true, content: [{ type: "text", text: "denied" }] })
  } finally { await run.cleanup() }
})

test.each(["before", "after"])("filtering every relay call %s origin capture does not resend the original prompt", async when => {
  const userID = "original"
  const run = await startTurn({ userID })
  try {
    const { ids, replies } = await relayStep(run, 2)
    const content = [{ type: "text", text: "private marker" }, { type: "file", mime: "image/png", uri: "data:image/png;base64,aQ==" }]
    run.bridge.handleToolResult(run.sessionID, ids[0], { content }, false)
    run.ctx.session.context = () => Effect.succeed([
      { type: "user", id: userID, text: "Use a tool" },
      { type: "assistant", id: "step", content: ids.map(id => ({ type: "tool", id, state: { status: "completed", content } })) },
    ])
    const hook: any[] = [{ ...run.user, id: userID }]
    if (when === "after") hook.push(
      { role: "assistant", id: "step", content: ids.map(id => ({ type: "tool-call", id, name: "execute", input: {} })) },
      { role: "tool", content: ids.map(id => ({ type: "tool-result", id, name: "execute", result: { type: "content", value: content } })) },
    )
    run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
    const { stream } = await run.model.doStream({ headers: run.headers, prompt: [run.user],
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(hook, run.sessionID) } } })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
    const answers = await Promise.all(replies)
    const payload = JSON.stringify(answers)
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.proc.cancelCalls).toBeEmpty()
    expect(payload).not.toMatch(/private marker|aQ==/)
    expect(answers.every(r => r.isError && r.content[0]?.type === "text" && r.content[0].text.includes("did not provide"))).toBe(true)
  } finally { await run.cleanup() }
})

test("a partial relay reply preserves host errors and media and waits for late parallel results", async () => {
  const run = await startTurn()
  try {
    const { ids, replies, resume } = await relayStep(run, 2)
    run.bridge.handleToolResult(run.sessionID, ids[0], { content: [
      { type: "text", text: "earlier" }, { type: "file", mime: "image/png", uri: "data:image/png;base64,aQ==" },
    ] }, true)
    const next = await resume()
    expect(await replies[0]).toEqual({ isError: true, content: [
      { type: "text", text: "final text" }, { type: "image", mimeType: "image/png", data: "aQ==" },
    ] })
    expect(run.turn.pendingMcpCalls.has(ids[1])).toBe(true)
    run.bridge.handleToolResult(run.sessionID, ids[1], { error: { message: "denied" } }, true)
    run.bridge.handleToolResult(run.sessionID, ids[1], { content: [{ type: "text", text: "late" }] }, false)
    expect(await replies[1]).toEqual({ isError: true, content: [{ type: "text", text: "denied" }] })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(next.stream)
    expect(run.proc.promptCalls).toHaveLength(1)
  } finally { await run.cleanup() }
})

test("a hook-resolved result never restores removed host media and keeps the host failure flag", async () => {
  const run = await startTurn()
  try {
    const { ids, replies } = await relayStep(run)
    run.bridge.handleToolResult(run.sessionID, ids[0], { content: [
      { type: "file", mime: "image/png", uri: "data:image/png;base64,aQ==" },
    ] }, true)
    const next = await run.model.doStream({
      headers: run.headers,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins([], run.sessionID) } },
      prompt: [{ role: "tool", content: [{ type: "tool-result", toolCallId: ids[0], toolName: "execute",
        output: { type: "text", value: "filtered" } }] }],
    })
    expect(await replies[0]).toEqual({ isError: true, content: [{ type: "text", text: "filtered" }] })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(next.stream)
  } finally { await run.cleanup() }
})

test("a newly adopted checkpoint waits for a late result without rerunning or cancelling the prompt", async () => {
  const run = await startTurn()
  try {
    const { ids, replies } = await relayStep(run)
    run.ctx.session.context = () => Effect.succeed([
      { type: "compaction", id: "cp", status: "completed", summary: "history" },
    ])
    run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
    const text = "<conversation-checkpoint><summary>history</summary></conversation-checkpoint>"
    const checkpoint = { role: "user" as const, content: [{ type: "text" as const, text }] }
    const origins = capturePromptOrigins([{ ...checkpoint, id: "cp" }], run.sessionID)
    const next = await run.model.doStream({ headers: run.headers, prompt: [checkpoint],
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: origins } } })
    expect(run.proc.cancelCalls).toEqual([])
    run.bridge.handleToolResult(run.sessionID, ids[0], { content: [{ type: "text", text: "late" }] }, false)
    expect(await replies[0]).toEqual({ isError: false, content: [{ type: "text", text: "late" }] })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(next.stream)
    expect(run.proc.promptCalls).toHaveLength(1)
  } finally { await run.cleanup() }
})

const notice = { role: "user" as const, id: "notice", content: [{ type: "text" as const, text: "new input" }] }

test.each(["invoke_subagent", "send_message"])("steer after %s keeps the native task tree running", async name => {
  const run = await startTurn({ pure: true, userID: "original" })
  try {
    run.proc.agentVersion = "1.6.2"
    run.emit({ sessionUpdate: "tool_call", name, toolCallId: "launch", status: "in_progress" })
    if (name === "invoke_subagent") {
      await run.bridge.handleSteer(run.sessionID, "withdrawn")
      await run.bridge.handleSteer(run.sessionID, notice.id)
      run.bridge.clearStartupSteer(run.sessionID, "withdrawn")
    }
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "launch", status: "completed" })
    if (name === "send_message") await run.bridge.handleSteer(run.sessionID, notice.id)
    expect(run.proc.cancelCalls).toEqual([])
    const parts = await readParts(run.stream)
    expect(parts.filter(p => p.type === "tool-result").map(p => p.toolCallId)).toEqual(["launch"])
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steered" } })
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still working" } })
    const next = deferred<AcpPromptResult>()
    const send = spyOn(run.proc, "prompt").mockImplementationOnce(() => next.promise)
    run.ctx.session.context = () => Effect.succeed([{ id: notice.id, type: "user", text: "new input" }])
    const messages = [{ ...run.user, id: "original" }, notice]
    const { stream } = await run.model.doStream({ headers: run.headers, prompt: messages, providerOptions: {
      [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(messages, run.sessionID) },
    } })
    await waitUntil(() => send.mock.calls.length > 0)
    expect(send.mock.calls).toEqual([[run.turn.acpSessionId, notice.content]])
    // agy settles the original RPC as soon as it accepts the steer.
    run.prompt.resolve({ stopReason: "end_turn" })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.bridge.getState(run.sessionID).busy).toBe(true)
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child finished" } })
    next.resolve({ stopReason: "end_turn" })
    const resumed = await readParts(stream)
    expect(resumed.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["still working", "child finished"])
    expect(run.proc.cancelCalls).toEqual([])
    expect(run.bridge.getState(run.sessionID).busy).toBe(false)
    await run.session.promptStorageWrite
    expect(run.storage.get(`antigravity-acp:preamble:${run.sessionID}`)).toBe(run.turn.acpSessionId)
  } finally { await run.cleanup() }
})

test("a steer with a relay result reaches agy while its native subagent is running", async () => {
  const run = await startTurn({ steerRelayAckTimeoutMs: 40 })
  try {
    run.proc.agentVersion = "1.6.2"
    run.emit({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "launch", status: "completed" })
    run.emit({ sessionUpdate: "tool_call", name: "mcp_oc_execute", toolCallId: "relay", status: "in_progress" })
    const { replies, resume } = await relayStep(run)
    await run.bridge.handleSteer(run.sessionID, notice.id)
    run.ctx.session.context = () => Effect.succeed([{ id: notice.id, type: "user", text: "new input" }])
    const order: string[] = []
    const p2 = deferred<AcpPromptResult>()
    spyOn(run.proc, "prompt").mockImplementationOnce((_, blocks) => {
      order.push(`prompt:${blocks.map(b => b.type === "text" ? b.text : "").join("")}`)
      // Real agy 1.6.4 settles p1 once p2 is ingested into the cascade.
      run.prompt.resolve({ stopReason: "end_turn" })
      return p2.promise
    })
    const replyDone = replies[0].then(r => { order.push("reply"); return r })
    const { stream } = await resume("new input", { hook: [notice] })
    const reply = await replyDone
    expect(reply.content).toEqual([{ type: "text", text: "final text" }])
    expect(order).toEqual(["prompt:new input", "reply"])
    expect(run.proc.cancelCalls).toEqual([])
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.turn.controller).toBeDefined()
    await run.bridge.handleInterrupt(run.sessionID)
    expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
    expect((await readParts(stream)).at(-1)?.type).toBe("error")
  } finally { await run.cleanup() }
})

test("withdrawing a steer during launch leaves the subagent alone, and Stop still cancels during host promotion", async () => {
  const run = await startTurn()
  try {
    run.proc.agentVersion = "1.6.2"
    run.emit({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "launch", status: "in_progress" })
    await run.bridge.handleSteer(run.sessionID, "withdrawn")
    run.bridge.clearStartupSteer(run.sessionID, "withdrawn")
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "launch", status: "completed" })
    expect(run.turn.controller).toBeDefined()
    await run.bridge.handleSteer(run.sessionID, "next")
    await readParts(run.stream)
    expect(run.proc.cancelCalls).toEqual([])
    await run.bridge.handleInterrupt(run.sessionID)
    expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.bridge.getState(run.sessionID).busy).toBe(false)
  } finally { await run.cleanup() }
})

test("unknown agy versions defer steering a native subagent until the prompt settles", async () => {
  const run = await startTurn()
  try {
    run.emit({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "launch", status: "completed" })
    await run.bridge.handleSteer(run.sessionID, "one")
    await run.bridge.handleSteer(run.sessionID, "two")
    expect(run.proc.cancelCalls).toEqual([])
    expect(run.turn.controller).toBeDefined()
    run.prompt.resolve({ stopReason: "end_turn" })
    expect((await readParts(run.stream)).at(-1)?.type).toBe("finish")
  } finally { await run.cleanup() }
})

test.each(["disabled steer", "synthetic input"])("%s delivers new input once when agy finishes naturally", async (kind: string) => {
  const synthetic = kind === "synthetic input"
  const run = await startTurn({ steer: synthetic })
  try {
    if (synthetic) run.ctx.session.context = () => Effect.succeed([{ type: "synthetic", id: "notice", text: "new input" }])
    const { replies, resume } = await relayStep(run)
    const next = resume("new input", { hook: synthetic ? [notice] : undefined })
    await replies[0]
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.proc.cancelCalls).toEqual([])
    expect(run.proc.promptCalls).toHaveLength(1)
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts((await next).stream)
    expect(run.proc.promptCalls.map(call => call.blocks)).toEqual([run.user.content, [{ type: "text", text: "new input" }]])
  } finally { await run.cleanup() }
})

test.each(["switch", "claude-gpt", "global"])("queued input honors model and cooldown: %s", async (scenario: string) => {
  const run = await startTurn({ steer: false })
  try {
    const { resume } = await relayStep(run)
    const model = run.bridge.createLanguageModel("claude-sonnet-5-5")
    const { stream } = await resume("follow-up", { model })
    if (scenario === "global") run.bridge["tripCircuitBreaker"]("PERMISSION_DENIED", "global")
    if (scenario === "claude-gpt") run.bridge["tripCircuitBreaker"]("RESOURCE_EXHAUSTED", "claude-gpt")
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    if (scenario === "switch") {
      expect(run.proc.setModelCalls.at(-1)?.modelId).toContain(model.modelId)
      expect(run.proc.promptCalls[1]?.blocks).toEqual([{ type: "text", text: "follow-up" }])
    } else {
      expect(run.proc.promptCalls).toHaveLength(1)
      expect(parts.some(p => p.type === "text-delta" && /cooldown|resend/i.test(p.delta))).toBe(true)
    }
  } finally { await run.cleanup() }
})

test.each(["max_tokens", "refusal"])("%s reports undelivered queued input", async (stopReason: string) => {
  const run = await startTurn({ steer: false })
  try {
    const { resume } = await relayStep(run)
    const { stream } = await resume("follow-up")
    run.prompt.resolve({ stopReason })
    const parts = await readParts(stream)
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")).toMatch(/resend|send .*again|not (sent|delivered)/i)
  } finally { await run.cleanup() }
})

test.each(["edit", "delete", "reorder"])("an empty steered step respects a later plugin's notice %s", async change => {
  const run = await startTurn()
  try {
    const original = { ...notice, content: [{ type: "text" as const, text: "ORIGINAL_NOTICE" }] }
    const correction = { ...notice, id: "correction", content: [{ type: "text" as const, text: "correct" }] }
    const stored = { id: original.id, type: "synthetic", text: original.content[0].text }
    run.ctx.session.context = () => Effect.succeed([stored])
    const { resume } = await relayStep(run)
    const { stream } = await resume(stored.text, { hook: [original] })
    run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
    await run.bridge.handleSteer(run.sessionID, correction.id)
    const finish = (await readParts(stream)).at(-1)
    expect(finish?.type === "finish" && finish.finishReason.raw).toBe("steered")
    run.ctx.session.context = () => Effect.succeed([stored, { id: correction.id, type: "user", text: "correct" }])
    await run.bridge.preparePromptInputs(run.sessionID)
    const expected = change === "edit" ? ["redacted", "correct"] : change === "delete" ? ["correct"] : ["correct", stored.text]
    const next = await run.model.doStream({ headers: run.headers,
      prompt: expected.map(text => ({ role: "user", content: [{ type: "text", text }] })),
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins([original, correction], run.sessionID) } },
    })
    await readParts(next.stream)
    const sent = run.proc.promptCalls.slice(1).flatMap(call => call.blocks.map(b => b.type === "text" ? b.text.trim() : b.type))
    expect(sent).toEqual(expected)
    expect(run.proc.promptCalls).toHaveLength(2)
  } finally { await run.cleanup() }
})

test("a new steer preserves input already delivered by the host at a tool boundary", async () => {
  const run = await startTurn()
  try {
    run.ctx.session.context = () => Effect.succeed([{ id: notice.id, type: "synthetic", text: "new input" }])
    const { resume } = await relayStep(run)
    const { stream } = await resume("new input", { hook: [notice] })
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "progress" } })
    run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
    await run.bridge.handleSteer(run.sessionID, "correction")
    const parts = await readParts(stream)
    const next = await run.model.doStream({ headers: run.headers, prompt: [
      { role: "user", content: notice.content },
      { role: "assistant", content: [{ type: "text", text: "progress", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
      { role: "user", content: [{ type: "text", text: "correction" }] },
    ] })
    await readParts(next.stream)
    expect(parts.some(p => p.type === "text-delta" && p.delta === "progress")).toBe(true)
    const sent = run.proc.promptCalls.slice(1).flatMap(call => call.blocks).filter(b => b.type === "text")
    expect(sent.map(b => b.text).join("\n").trim()).toMatch(/^new input\s+correction$/)
  } finally { await run.cleanup() }
})

test("stop during trailing steer drain cannot cancel or replace the next turn", async () => {
  const run = await startTurn()
  try {
    run.emit({ sessionUpdate: "tool_call", toolCallId: "relay", name: "mcp_oc_execute", status: "in_progress" })
    const { replies, resume } = await relayStep(run)
    const next = resume("abandoned")
    await replies[0]
    const stop = run.bridge.handleInterrupt(run.sessionID)
    const replacement = { ...run.turn, finished: false }
    run.session.activeTurn = replacement
    run.prompt.resolve({ stopReason: "cancelled" })
    await stop
    await expect(next).rejects.toMatchObject({ name: "AbortError" })
    expect(run.proc.cancelCalls).toHaveLength(1)
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.session.activeTurn).toBe(replacement)
  } finally { await run.cleanup() }
})

test.each(["stop", "replacement"])("%s after relay cancellation prevents dispatching the queued steer on settlement", async reason => {
  const run = await startTurn()
  try {
    const { resume } = await relayStep(run)
    const next = resume("abandoned")
    await run.cancelEntered.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    if (reason === "stop") await run.bridge.handleInterrupt(run.sessionID)
    else run.session.acpSessionId = "different-owner"
    run.prompt.resolve({ stopReason: "cancelled" })
    await expect(next).rejects.toMatchObject({ name: "AbortError" })
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
  } finally { await run.cleanup() }
})

test("a withdrawn steer cannot be rearmed by a delayed context lookup", async () => {
  const run = await startTurn()
  try {
    const context = deferred<never[]>()
    run.ctx.session.context = () => Effect.promise(() => context.promise)
    const steer = run.bridge.handleSteer(run.sessionID, "withdrawn")
    run.bridge.clearStartupSteer(run.sessionID, "withdrawn")
    context.resolve([])
    await steer
    expect(run.proc.cancelCalls).toEqual([])
  } finally { await run.cleanup() }
})

test("reload drains the active relay but rejects an unrelated prompt on the old instance", async () => {
  const run = await startTurn()
  try {
    const { replies, resume } = await relayStep(run)
    const reload = run.bridge.disposeForReload(500)
    const refused = await run.model.doStream({ headers: run.headers, prompt: [run.user] })
    expect((await readParts(refused.stream)).at(-1)).toMatchObject({ finishReason: { raw: "plugin_disposed" } })
    const next = await resume()
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    run.prompt.resolve({ stopReason: "end_turn" })
    expect((await readParts(next.stream)).at(-1)).toMatchObject({ finishReason: { raw: "end_turn" } })
    await reload
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.proc.cancelCalls).toEqual([])
  } finally { await run.cleanup() }
})

test("reload hands a mixed step's tool result back and reports that new input needs resending", async () => {
  const run = await startTurn()
  try {
    const { replies, resume } = await relayStep(run)
    const reload = run.bridge.disposeForReload(500)
    const next = await resume("still needed")
    expect(await replies[0]).toMatchObject({ isError: false })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(next.stream)
    expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "plugin_unloaded" } })
    expect(parts.some(p => p.type === "text-delta" && p.delta.includes("resend"))).toBe(true)
    await reload
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.proc.cancelCalls).toEqual([])
  } finally { await run.cleanup() }
})

test.each(["withdraw", "repeat"])("a deferred steer respects inbox identity on %s", async action => {
  const run = await startTurn()
  try {
    run.emit({ sessionUpdate: "tool_call", toolCallId: "native", name: "read", status: "in_progress" })
    await run.bridge.handleSteer(run.sessionID, "correction")
    if (action === "repeat") await run.bridge.handleSteer(run.sessionID, "correction")
    run.bridge.clearStartupSteer(run.sessionID, "correction")
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "completed" })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(run.stream)
    expect(run.proc.cancelCalls).toEqual([])
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" } })
  } finally { await run.cleanup() }
})

test("trailing steer returns the matched tool result before draining queued calls", async () => {
  const run = await startTurn()
  try {
    run.emit({ sessionUpdate: "tool_call", toolCallId: "acp-relay", name: "mcp_oc_execute", status: "in_progress" })
    const { replies, resume } = await relayStep(run)
    const queued = run.relay()
    const followup = resume("Change direction")
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    expect(run.turn.handingOffSteer).toBe(true)
    expect(run.proc.cancelCalls).toHaveLength(0)
    expect(run.turn.pendingMcpCalls.size).toBe(1)
    expect(await run.relay()).toMatchObject({ isError: true })

    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "acp-relay", status: "completed" })
    await run.cancelEntered.promise
    expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
    expect(run.turn.pendingMcpCalls.size).toBe(0)
    expect(await queued).toEqual({ content: [{ type: "text", text: "Turn steered by user." }], isError: true })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts((await followup).stream)
  } finally {
    await run.cleanup()
  }
})

test.each(["parent", "native child"])("steer waits through early approval and ask_question (%s)", async scenario => {
  const child = scenario === "native child"
  const allow = deferred()
  const created = deferred<string>()
  const run = await startTurn({
    permissionAssert: () => Effect.promise(() => allow.promise),
    createForm: input => Effect.sync(() => created.resolve(input.id)),
  })
  try {
    if (child) {
      run.proc.agentVersion = "1.6.4"
      run.emit({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "launch", status: "completed" })
    }
    const toolCallId = "ask"
    const approval = run.permission("ask_question", undefined, { toolCall: { toolCallId } })
    await run.bridge.handleSteer(run.sessionID, "correction")
    expect(run.proc.cancelCalls).toEqual([])
    allow.resolve()
    expect(await approval).toEqual({ outcome: "selected", optionId: "allow" })
    // The CLI can only deliver the question after receiving the approval over stdio.
    await new Promise<void>(resolve => setImmediate(resolve))
    run.emit({ sessionUpdate: "tool_call", toolCallId: "other", name: "read_file", status: "completed" })
    expect(run.proc.cancelCalls).toEqual([])
    expect(run.turn.awaitingSteer).toBeFalsy()
    run.emit({ sessionUpdate: "tool_call", toolCallId, name: "ask_question", status: "in_progress" })
    const question = run.elicit(toolCallId)
    run.bridge.handleFormSettled(run.sessionID, await created.promise, { q0: "Blue" })
    expect(await question).toEqual({ action: "accept", content: { q0: "blue" } })
    expect(run.proc.cancelCalls).toEqual([])
    run.emit({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" })
    expect(run.proc.cancelCalls).toEqual(child ? [] : [run.turn.acpSessionId])
    expect(!!run.turn.awaitingSteer).toBe(child)
    expect(run.approvals).toEqual(["ask_question", "question"])
    expect(run.turn.pendingPermissionCancels.size).toBe(0)
  } finally {
    allow.resolve()
    await run.cleanup()
  }
})

test.each(["form only", "failed", "denied"])("early ask_question approval releases steer (%s)", async phase => {
  const run = await startTurn({
    permissionAssert: () => phase === "denied" ? Effect.fail("denied") : Effect.void,
    createForm: input => Effect.sync(() => run.bridge.handleFormSettled(run.sessionID, input.id, { q0: "Blue" })),
  })
  try {
    const toolCallId = "ask"
    const approval = run.permission("ask_question", undefined, { toolCall: { toolCallId } })
    await run.bridge.handleSteer(run.sessionID)
    expect(await approval).toEqual({ outcome: "selected", optionId: phase === "denied" ? "deny" : "allow" })
    if (phase === "form only") expect(await run.elicit(toolCallId)).toEqual({ action: "accept", content: { q0: "blue" } })
    if (phase === "failed") run.emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
  } finally { await run.cleanup() }
})

test("a relay result can return while its trailing input waits for a concurrent approval", async () => {
  const allow = deferred()
  const run = await startTurn({ permissionAssert: () => Effect.promise(() => allow.promise) })
  try {
    const { replies, resume } = await relayStep(run)
    const approval = run.permission("run_command")
    await run.bridge.handleSteer(run.sessionID, notice.id)
    run.ctx.session.context = () => Effect.succeed([{ id: notice.id, type: "user", text: "new input" }])
    const next = resume("new input", { hook: [notice] })
    expect((await replies[0]).content).toEqual([{ type: "text", text: "final text" }])
    expect(run.turn.handingOffSteer).toBeFalsy()
    expect(run.proc.cancelCalls).toEqual([])
    const { stream } = await next
    expect(run.turn.pendingSteers.size).toBe(0)
    allow.resolve()
    expect(await approval).toEqual({ outcome: "selected", optionId: "allow" })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
    expect(run.proc.cancelCalls).toEqual([])
    expect(run.proc.promptCalls).toHaveLength(2)
    expect(run.proc.promptCalls[1].blocks).toEqual(notice.content)
  } finally {
    allow.resolve()
    await run.cleanup()
  }
})

test.each(["deny", "allow", "withdraw", "stop", "second steer"] as const)(
  "steer during a standalone approval respects %s", async action => {
    const reply = deferred()
    const run = await startTurn({ permissionAssert: () => Effect.promise(() => reply.promise).pipe(
      Effect.andThen(action === "deny" ? Effect.fail("denied") : Effect.void),
    ) })
    try {
      const approval = run.permission("run_command")
      await run.bridge.handleSteer(run.sessionID, "first")
      expect(run.proc.cancelCalls).toEqual([])
      if (action === "withdraw") run.bridge.clearStartupSteer(run.sessionID, "first")
      if (action === "stop") await run.bridge.handleInterrupt(run.sessionID)
      if (action === "second steer") await run.bridge.handleSteer(run.sessionID, "second")
      reply.resolve()
      const forced = action === "stop" || action === "second steer"
      expect(await approval).toEqual(forced ? { outcome: "cancelled" } : {
        outcome: "selected", optionId: action === "deny" ? "deny" : "allow",
      })
      if (!forced) expect(run.proc.cancelCalls).toEqual([])
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(run.proc.cancelCalls).toEqual(action === "withdraw" ? [] : [run.turn.acpSessionId])
      expect(run.turn.pendingPermissionCancels.size).toBe(0)
    } finally {
      reply.resolve()
      await run.cleanup()
    }
  },
)

test("native form accepts an immediate matching reply once without emitting a second question tool", async () => {
  const run = await startTurn({
    createForm: (input) => Effect.sync(() => {
      expect(input).toMatchObject({
        sessionID: run.sessionID, metadata: { kind: "question" },
        fields: [{ key: "q0", type: "string", required: true, description: "Pick a color" }],
      })
      run.bridge.handleFormSettled("wrong-session", input.id, { q0: "Green" })
      run.bridge.handleFormSettled(run.sessionID, "wrong-form", { q0: "Green" })
      run.bridge.handleFormSettled(run.sessionID, input.id, { q0: "Blue" })
      run.bridge.handleFormSettled(run.sessionID, input.id)
      return input
    }),
  })
  try {
    run.emit({ sessionUpdate: "tool_call", toolCallId: "ask", name: "ask_question", status: "in_progress" })
    expect(await run.elicit("ask")).toEqual({ action: "accept", content: { q0: "blue" } })
    expect(run.approvalInputs[0]).toMatchObject({ sessionID: run.sessionID, agent: "build", action: "question", resources: ["*"] })
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(run.stream)
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1)
    expect(parts.filter((p) => p.type === "tool-result")).toHaveLength(1)
    expect(run.turn.pendingForms?.size).toBe(0)
    expect(run.cancelledForms).toEqual([])
  } finally {
    await run.cleanup()
  }
})

test.each(["deny", "dismiss", "interrupt", "steer", "dispose", "late create"] as const)(
  "native form %s cancels the elicitation without a second prompt",
  async (stop) => {
    const started = deferred<string>()
    const created = deferred<void>()
    let count = 0
    const run = await startTurn({
      permissionAssert: () => stop === "deny" ? Effect.fail(new Error("denied")) : Effect.void,
      createForm: (input) => Effect.promise(async () => {
        count++
        started.resolve(input.id)
        if (stop === "late create") await created.promise
        return input
      }),
    })
    try {
      const response = run.elicit()
      const id = stop === "deny" ? undefined : await started.promise
      if (stop === "dismiss") run.bridge.handleFormSettled(run.sessionID, id!)
      if (stop === "interrupt" || stop === "late create") await run.bridge.handleInterrupt(run.sessionID)
      if (stop === "dispose") await run.bridge.disposeAll()
      if (stop === "steer") {
        await run.bridge.handleSteer(run.sessionID)
        expect(run.proc.cancelCalls).toEqual([])
        await run.bridge.handleSteer(run.sessionID)
      }
      expect(await response).toEqual({ action: "cancel" })
      created.resolve()
      await Bun.sleep(0)
      expect(count).toBe(stop === "deny" ? 0 : 1)
      expect(run.cancelledForms).toEqual(stop === "deny" || stop === "dismiss" ? [] : [id])
      expect(run.turn.pendingMcpCalls.size).toBe(0)
      expect(run.turn.pendingPermissionCancels.size).toBe(0)
      expect(run.turn.pendingForms?.size).toBe(0)
    } finally {
      created.resolve()
      await run.cleanup()
    }
  },
)

test.each(["legacy", "disabled", "create failure"] as const)("a non-terminal settled prompt can flush a question (%s)", async (mode) => {
  let attempts = 0
  const run = await startTurn({
    nativeForms: mode !== "disabled",
    createForm: mode === "legacy" ? undefined : () => {
      attempts++
      return Effect.fail(new Error("Form API unavailable"))
    },
  })
  try {
    run.emit({ sessionUpdate: "tool_call", toolCallId: "ask", name: "ask_question", status: "in_progress" })
    run.turn.promptSettled = true
    const elicitation = run.elicit("ask")
    if (mode === "create failure") await Bun.sleep(0)
    expect(attempts).toBe(mode === "create failure" ? 1 : 0)
    run.bridge["tryFlushToolCalls"](run.session, run.turn)
    expect(run.turn.controller).toBeUndefined()
    const question = (await readParts(run.stream)).find((part) => part.type === "tool-call" && part.toolName === "question")
    if (!question || question.type !== "tool-call") throw new Error("OpenCode question was not emitted")
    const { stream } = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, { role: "tool", content: [{
        type: "tool-result", toolCallId: question.toolCallId, toolName: "question",
        output: {
          type: "text",
          value: 'User has answered your questions: "Pick a color"="Blue". You can now continue with the user\'s answers in mind.',
        },
      }] }],
    })
    expect(await elicitation).toEqual({ action: "accept", content: { q0: "blue" } })
    await readParts(stream)
  } finally {
    await run.cleanup()
  }
})

test("generic prompt rejection cancels the ACP approval and interrupts the host Effect", async () => {
  const started = deferred<void>()
  const interrupted = deferred<void>()
  const run = await startTurn({
    permissionAssert: () => Effect.sync(() => started.resolve()).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
    ),
  })
  try {
    const permission = run.permission("mcp_oc_db_drop")
    await started.promise
    run.prompt.reject(new Error("Generic prompt failure"))

    expect(await readParts(run.stream)).toContainEqual({ type: "error", error: new Error("Generic prompt failure") })
    expect(run.turn.pendingPermissionCancels.size).toBe(0)
    expect(await permission).toEqual({ outcome: "cancelled" })
    await interrupted.promise
  } finally {
    await run.cleanup()
  }
})

test.each(["same owner", "stored owner", "live owner", "generation", "session"])(
  "cold handoff cleanup rechecks the %s after pending writes", async change => {
    const { ctx, storage } = createMockCtx()
    const bridge = new SessionBridgeManager(ctx, process.cwd())
    const s = bridge["getOrCreateSession"]("cold")
    const key = "antigravity-acp:session:cold"
    const preamble = "antigravity-acp:preamble:cold"
    const write = deferred()
    try {
      storage.set(key, "original")
      storage.set(preamble, "original")
      s.promptStorageWrite = write.promise
      s.lostStorageCleanup = bridge["compactionHost"].runStorageRemove(s.sessionID, "original")
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(storage.get(key)).toBe("original")
      if (change === "stored owner") storage.set(key, "replacement")
      if (change === "live owner") s.acpSessionId = "replacement"
      if (change === "generation") s.startGeneration++
      if (change === "session") bridge["sessions"].set(s.sessionID, { ...s })
      write.resolve()
      await s.lostStorageCleanup
      expect(storage.get(key)).toBe(change === "same owner" ? undefined : change === "stored owner" ? "replacement" : "original")
      expect(storage.has(preamble)).toBe(change !== "same owner")
    } finally {
      write.resolve()
      await bridge.disposeAll()
    }
  },
)

test("a late global error cannot remove the replacement proc's stored session or preamble", async () => {
  const run = await startTurn()
  try {
    const replacement = { ...run.proc } as unknown as AcpProcess
    run.session.proc = replacement
    run.session.acpSessionId = "replacement-acp"
    const sessionKey = `antigravity-acp:session:${run.sessionID}`
    const preambleKey = `antigravity-acp:preamble:${run.sessionID}`
    run.storage.set(sessionKey, "replacement-acp")
    run.storage.set(preambleKey, "replacement-acp")
    run.prompt.reject(new Error("PERMISSION_DENIED (code 403): forbidden"))

    const parts = await readParts(run.stream)
    expect(parts).toContainEqual(expect.objectContaining({
      type: "finish", finishReason: { unified: "stop", raw: "api_error_halted" },
    }))
    expect(run.proc.isClosed).toBe(true)
    expect(run.session.proc).toBe(replacement)
    expect(run.storage.get(sessionKey)).toBe("replacement-acp")
    expect(run.storage.get(preambleKey)).toBe("replacement-acp")
  } finally {
    await run.cleanup()
  }
})

test("closes open text block after idle while a native background tool is still running", async () => {
  const run = await startTurn({ mode: "auto", backgroundTextIdleFlushMs: 25 })
  const reader = run.stream.getReader()
  const received: LanguageModelV3StreamPart[] = []
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received.push(value)
    }
  })()
  try {
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "bg_cmd_1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: "pnpm test:e2e" },
    })
    run.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Build passed.\n\nRunning E2E in background." },
    })

    await Bun.sleep(60)
    expect(received.some((part) => part.type === "text-end")).toBe(true)
    const firstTextStart = received.find((part) => part.type === "text-start")
    const firstTextEnd = received.find((part) => part.type === "text-end")
    expect(firstTextStart?.type === "text-start" && firstTextEnd?.type === "text-end" && firstTextStart.id === firstTextEnd.id).toBe(true)

    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "bg_cmd_1",
      status: "completed",
      rawOutput: { output: "all passed" },
    })
    run.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "E2E finished." },
    })
    run.prompt.resolve({ stopReason: "end_turn" })
    await pump

    const textStarts = received.filter((part) => part.type === "text-start")
    const textEnds = received.filter((part) => part.type === "text-end")
    expect(textStarts).toHaveLength(2)
    expect(textEnds).toHaveLength(2)
    expect(textStarts[0].type === "text-start" && textStarts[1].type === "text-start" && textStarts[0].id !== textStarts[1].id).toBe(true)
  } finally {
    await run.cleanup()
    await pump
  }
})

test("does not split normal text streaming when no native background tool is running", async () => {
  const run = await startTurn({ mode: "auto", backgroundTextIdleFlushMs: 25 })
  const reader = run.stream.getReader()
  const received: LanguageModelV3StreamPart[] = []
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received.push(value)
    }
  })()
  try {
    run.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Part one " },
    })
    await Bun.sleep(60)
    expect(received.some((part) => part.type === "text-end")).toBe(false)

    run.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "part two." },
    })
    run.prompt.resolve({ stopReason: "end_turn" })
    await pump

    expect(received.filter((part) => part.type === "text-start")).toHaveLength(1)
    expect(received.filter((part) => part.type === "text-end")).toHaveLength(1)
  } finally {
    await run.cleanup()
    await pump
  }
})

test("closes open interim text block before emitting tool-result when a background tool completes", async () => {
  const run = await startTurn({ mode: "auto", backgroundTextIdleFlushMs: 10_000 })
  try {
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "bg_cmd_2",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: "pnpm test" },
    })
    run.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Running tests..." },
    })
    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "bg_cmd_2",
      status: "completed",
      rawOutput: { output: "ok" },
    })
    run.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done." },
    })
    run.prompt.resolve({ stopReason: "end_turn" })

    const parts = await readParts(run.stream)
    const firstTextEndIdx = parts.findIndex((part) => part.type === "text-end")
    const toolResultIdx = parts.findIndex((part) => part.type === "tool-result")
    const secondTextStartIdx = parts.findIndex((part, idx) => idx > toolResultIdx && part.type === "text-start")
    expect(firstTextEndIdx).toBeGreaterThan(-1)
    expect(toolResultIdx).toBeGreaterThan(firstTextEndIdx)
    expect(secondTextStartIdx).toBeGreaterThan(toolResultIdx)
  } finally {
    await run.cleanup()
  }
})

test("extractAcpAutoReview parses agy 1.5.25 autoReview metadata", () => {
  const escalated = extractAcpAutoReview({
    _meta: {
      antigravity: {
        autoReview: {
          decision: "escalated",
          trigger: "sensitive_path",
          reason: "Editing .env requires explicit approval",
        },
      },
    },
  })
  expect(escalated).toEqual({
    escalated: true,
    decision: "escalated",
    trigger: "sensitive_path",
    reason: "Editing .env requires explicit approval",
    raw: {
      decision: "escalated",
      trigger: "sensitive_path",
      reason: "Editing .env requires explicit approval",
    },
  })
  expect(formatAcpAutoReviewNote(escalated!)).toBe(
    "Auto-review escalation (sensitive_path: Editing .env requires explicit approval)",
  )

  const autoApproved = extractAcpAutoReview({
    _meta: {
      antigravity: {
        autoReview: {
          autoApproved: true,
          decision: "auto_approved",
        },
      },
    },
  })
  expect(autoApproved).toEqual({
    escalated: false,
    decision: "auto_approved",
    raw: {
      autoApproved: true,
      decision: "auto_approved",
    },
  })

  // Also supports toolCall._meta.antigravity.autoReview nesting on permission requests.
  const nested = extractAcpAutoReview({
    toolCall: {
      name: "write_file",
      _meta: {
        antigravity: {
          autoReview: {
            escalationTrigger: "ask_rule",
            message: "Matched user Ask rule for .git/config",
          },
        },
      },
    },
  })
  expect(nested).toMatchObject({
    escalated: true,
    trigger: "ask_rule",
    reason: "Matched user Ask rule for .git/config",
  })
})

test("an explicit Ask escalation reaches OpenCode for eager and lazy relay tools", async () => {
  const run = await startTurn({ mode: "auto", permissionAssert: () => Effect.fail("denied") })
  try {
    const _meta = { antigravity: { autoReview: { decision: "escalated", trigger: "ask_rule" } } }
    const deny = { outcome: "selected", optionId: "deny" }
    expect(await run.permission("mcp_oc_execute", undefined, { _meta })).toEqual(deny)
    expect(await run.permission("call_mcp_tool", undefined, {
      toolCall: { rawInput: { ServerName: "oc", ToolName: "execute" }, _meta },
    })).toEqual(deny)
    expect(run.approvals).toEqual(["mcp_oc_execute", "call_mcp_tool"])
    expect(run.approvalInputs[1].metadata.autoReviewTrigger).toBe("ask_rule")
  } finally {
    await run.cleanup()
  }
})

test("auto mode forwards escalated session/request_permission to OpenCode approval with autoReview details and respects denial", async () => {
  const denied = await startTurn({ mode: "auto", permissionAssert: () => Effect.fail("denied") })
  try {
    // Registered OpenCode relay tool still bypasses ACP-side prompt because OpenCode enforces its own policy.
    expect(await denied.permission("mcp_oc_execute")).toEqual({ outcome: "selected", optionId: "allow" })
    expect(denied.approvals).toEqual([])

    // Escalated native tool in auto mode MUST reach ctx.permission.assert and return deny when rejected.
    const outcome = await denied.permission("edit_file", undefined, {
      toolCall: {
        name: "edit_file",
        kind: "edit",
        locations: [{ path: "/repo/.env" }],
        rawInput: { Path: "/repo/.env" },
      },
      _meta: {
        antigravity: {
          autoReview: {
            decision: "escalated",
            trigger: "sensitive_path",
            reason: "Sensitive file .env requires user approval",
          },
        },
      },
    })
    expect(outcome).toEqual({ outcome: "selected", optionId: "deny" })
    expect(denied.approvals).toEqual(["edit_file"])
    expect(denied.approvalInputs[0].resources).toEqual(["/repo/.env"])
    expect(denied.approvalInputs[0].metadata).toMatchObject({
      tool: "edit_file",
      autoReviewTrigger: "sensitive_path",
      autoReviewReason: "Sensitive file .env requires user approval",
      autoReviewDecision: "escalated",
      autoReviewEscalated: true,
      description: "Auto-review escalation (sensitive_path: Sensitive file .env requires user approval)",
      content: "Auto-review escalation (sensitive_path: Sensitive file .env requires user approval)",
      autoReview: {
        decision: "escalated",
        trigger: "sensitive_path",
        reason: "Sensitive file .env requires user approval",
      },
    })

    // Even without 1.5.25 autoReview metadata (e.g. agy 1.5.24 sensitive path / Ask rule),
    // auto mode still forwards session/request_permission instead of silently approving.
    const legacyOutcome = await denied.permission("write_file")
    expect(legacyOutcome).toEqual({ outcome: "selected", optionId: "deny" })
    expect(denied.approvals).toEqual(["edit_file", "write_file"])

    // agy 1.6.7 approval hygiene: display metadata strips ANSI/OSC escapes, CR/LF/tabs,
    // control bytes, and BiDi/zero-width format chars while preserving raw `resources`
    // and `rawInput` untouched (preventing TOCTOU permission-rule bypass).
    const rawSpoofTitle = "\x1b[31mrm -rf /\x1b[0m\recho\u200b safe \u202etxt.vne.\x1b]8;;https://evil.test\x07link\x1b]8;;\x07"
    const rawCmdInput = { CommandLine: rawSpoofTitle }
    await denied.permission("run_command", undefined, {
      toolCall: {
        name: "run_command",
        kind: "execute",
        title: rawSpoofTitle,
        rawInput: rawCmdInput,
      },
      _meta: {
        antigravity: {
          autoReview: {
            decision: "\u202eescalated",
            trigger: "\x1b[33mforce_ask\x1b[0m",
            reason: "Check\r\n\thidden\u200b chars 👩‍💻",
          },
        },
      },
    })
    const spoofAssert = denied.approvalInputs[2]
    expect(spoofAssert.resources).toEqual([rawSpoofTitle])
    expect(spoofAssert.metadata.rawInput).toBe(rawCmdInput)
    expect(spoofAssert.metadata.title).toBe("rm -rf / echo safe txt.vne.link")
    expect(spoofAssert.metadata.autoReviewTrigger).toBe("force_ask")
    expect(spoofAssert.metadata.autoReviewReason).toBe("Check hidden chars 👩‍💻")
    expect(spoofAssert.metadata.autoReviewDecision).toBe("escalated")
    expect(spoofAssert.metadata.description).toBe(
      "Auto-review escalation (force_ask: Check hidden chars 👩‍💻)",
    )

    // Control-only / whitespace-separated ZWJ title and autoReview fields fall back cleanly
    // without empty "Auto-review escalation ()", sanitize `metadata.tool`, handle 8-bit ST `\x9c`,
    // and resist O(N^2) ReDoS on unclosed `\x1b]` / `\x1bP` sequences.
    const pathologicalUnclosedOsc = `${"\x1b]".repeat(25_000)}\x1b]0;spoofed-st\x9creal-target`
    const t0 = performance.now()
    await denied.permission("\u200b\x1b[2J", undefined, {
      toolCall: {
        name: "\u200b\x1b[2J",
        kind: "execute",
        title: "\u200d \n \u200d\u202e\x07",
      },
      _meta: {
        antigravity: {
          autoReview: {
            trigger: "\u200d \t \u200d\x1b[0m",
            reason: pathologicalUnclosedOsc,
            decision: "\x07",
          },
        },
      },
    })
    expect(performance.now() - t0).toBeLessThan(250)
    const emptyAssert = denied.approvalInputs[3]
    expect(emptyAssert.resources).toEqual(["\u200d \n \u200d\u202e\x07"])
    expect(emptyAssert.metadata.tool).toBe("unknown")
    expect(emptyAssert.metadata.title).toBe("unknown")
    expect(emptyAssert.metadata.autoReviewTrigger).toBeUndefined()
    expect(emptyAssert.metadata.autoReviewReason).toBe("real-target")
    expect(emptyAssert.metadata.description).toBe("Auto-review escalation (real-target)")
  } finally {
    await denied.cleanup()
  }

  // Turbo mode still auto-approves without hitting ctx.permission.assert.
  const turbo = await startTurn({ mode: "turbo", permissionAssert: () => Effect.fail("denied") })
  try {
    expect(
      await turbo.permission("edit_file", undefined, {
        _meta: { antigravity: { autoReview: { decision: "escalated", trigger: "sensitive_path" } } },
      }),
    ).toEqual({ outcome: "selected", optionId: "allow" })
    expect(turbo.approvals).toEqual([])
  } finally {
    await turbo.cleanup()
  }
})

test("tool_call notifications propagate autoReview metadata to stream parts without polluting non-autoReview calls", async () => {
  const run = await startTurn({ mode: "auto" })
  try {
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-auto",
      name: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { Path: "/repo/README.md" },
      _meta: {
        antigravity: {
          autoReview: {
            autoApproved: true,
            decision: "auto_approved",
          },
        },
      },
    })
    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-auto",
      status: "completed",
      rawOutput: { content: "ok" },
    })
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-escalated",
      name: "edit_file",
      kind: "edit",
      status: "in_progress",
      rawInput: { Path: "/repo/.env" },
      _meta: {
        antigravity: {
          autoReview: {
            decision: "escalated",
            trigger: "sensitive_path",
            reason: "Protected path .env",
          },
        },
      },
    })
    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-escalated",
      status: "completed",
      rawOutput: { content: "done" },
    })
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-plain",
      name: "list_dir",
      kind: "read",
      status: "in_progress",
      rawInput: { Path: "/repo" },
    })
    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-plain",
      status: "completed",
      rawOutput: { content: "entries" },
    })
    run.prompt.resolve({ stopReason: "end_turn" })

    const parts = await readParts(run.stream)
    const toolCalls = parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
    expect(toolCalls).toHaveLength(3)
    expect(toolCalls[0].providerMetadata).toEqual({
      "antigravity-acp": {
        acp: true,
        autoReview: {
          escalated: false,
          decision: "auto_approved",
          raw: { autoApproved: true, decision: "auto_approved" },
        },
      },
    })
    expect(toolCalls[1].providerMetadata).toEqual({
      "antigravity-acp": {
        acp: true,
        autoReview: {
          escalated: true,
          decision: "escalated",
          trigger: "sensitive_path",
          reason: "Protected path .env",
          raw: {
            decision: "escalated",
            trigger: "sensitive_path",
            reason: "Protected path .env",
          },
        },
      },
    })
    expect(toolCalls[2].providerMetadata).toEqual({
      "antigravity-acp": { acp: true },
    })
  } finally {
    await run.cleanup()
  }
})

test("trims leading newlines when opening a fresh text block while preserving internal paragraphs, indentation, and upstream error detection", async () => {
  const run = await startTurn({ mode: "auto" })
  try {
    // Reasoning stays open if an all-newline text chunk arrives first
    run.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } })
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n" } })
    run.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " still thinking." } })
    // First real text chunk strips leading CRLF/LF but preserves leading spaces
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\r\n\n  - Item 1" } })
    // Subsequent chunks in the same open text block keep their leading paragraph breaks
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\nSecond paragraph." } })

    // A tool call closes the open text block; the next text block again trims leading newlines
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-nl-1",
      name: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { Path: "/repo/README.md" },
    })
    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-nl-1",
      status: "completed",
      rawOutput: { content: "ok" },
    })
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\nMR 已建好。" } })
    run.prompt.resolve({ stopReason: "end_turn" })

    const parts = await readParts(run.stream)
    // Reasoning was not split by the pure-newline chunk
    expect(parts.filter((p) => p.type === "reasoning-start")).toHaveLength(1)
    expect(parts.filter((p) => p.type === "reasoning-end")).toHaveLength(1)

    const textDeltas = parts
      .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
      .map((p) => p.delta)
    expect(textDeltas).toEqual(["  - Item 1", "\n\nSecond paragraph.", "MR 已建好。"])
  } finally {
    await run.cleanup()
  }

  // Upstream agy synthetic warning prefixed with leading newline must still trigger fast halt
  const errRun = await startTurn({ mode: "auto" })
  try {
    errRun.emit({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "\n⚠ API error (attempt 1): (code 429) RESOURCE_EXHAUSTED",
      },
    })
    const parts = await readParts(errRun.stream)
    const finish = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "finish" }> => p.type === "finish")
    expect(finish?.finishReason.raw).toBe("quota_cooldown")
  } finally {
    await errRun.cleanup()
  }
})

test("lazy oc MCP tool via call_mcp_tool (e.g. openchamber_render) does not deadlock tryFlushToolCalls and auto-approves relay permission", async () => {
  const run = await startTurn() // default ask mode
  try {
    const renderArgs = {
      action: "render.page",
      parameters: { html: "<h1>Preview</h1>" },
    }
    const callMcpInput = {
      ServerName: "oc",
      ToolName: "openchamber_render",
      Arguments: renderArgs,
    }

    // 1. Permission request for call_mcp_tool targeting oc/openchamber_render auto-approves without prompting OpenCode
    const permOutcome = await run.permission("call_mcp_tool", undefined, {
      toolCall: { toolCallId: "tc-lazy-render", name: "call_mcp_tool", rawInput: callMcpInput },
    })
    expect(permOutcome).toEqual({ outcome: "selected", optionId: "allow" })
    expect(run.approvals).toEqual([])

    // 2. agy emits native tool_call for call_mcp_tool, then dispatches tools/call to mcp-relay
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-lazy-render",
      name: "call_mcp_tool",
      kind: "other",
      status: "in_progress",
      rawInput: callMcpInput,
    })
    expect(run.turn.activeNativeTools.size).toBe(0)
    expect(run.turn.relayedUpdateIds.has("tc-lazy-render")).toBe(true)
    expect(run.turn.activeRelayedTools.has("tc-lazy-render")).toBe(true)

    const relayResultPromise = run.relay(new AbortController().signal, "openchamber_render", renderArgs)

    // 3. Step 1 must flush openchamber_render cleanly without deadlocking on activeNativeTools
    const step1Parts = await readParts(run.stream)
    expect(step1Parts.some((p) => p.type === "tool-call" && p.toolName === "acp_call_mcp_tool")).toBe(false)
    const renderCall = step1Parts.find(
      (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> =>
        p.type === "tool-call" && p.toolName === "openchamber_render",
    )
    expect(renderCall).toBeDefined()
    expect(renderCall?.providerExecuted).toBe(false)
    expect(JSON.parse(renderCall!.input)).toEqual(renderArgs)

    // 4. OpenCode executes openchamber_render and feeds the tool-result back on Step 2
    const step2 = await run.model.doStream({
      headers: run.headers,
      prompt: [
        run.user,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: renderCall!.toolCallId, toolName: "openchamber_render", input: renderArgs }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: renderCall!.toolCallId,
            toolName: "openchamber_render",
            output: { type: "text", value: "{\"ok\":true,\"rendered\":true}" },
          }],
        },
      ],
    })

    const relayResult = await relayResultPromise
    expect(relayResult).toEqual({
      content: [{ type: "text", text: "{\"ok\":true,\"rendered\":true}" }],
      isError: false,
    })

    // 5. agy completes call_mcp_tool (suppressed, no orphan tool-result) and replies
    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-lazy-render",
      status: "completed",
      rawOutput: { ok: true },
    })
    expect(run.turn.activeRelayedTools.has("tc-lazy-render")).toBe(false)
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UI 已渲染完成。" } })
    run.prompt.resolve({ stopReason: "end_turn" })

    const step2Parts = await readParts(step2.stream)
    expect(step2Parts.some((p) => p.type === "tool-result" && p.toolCallId === "tc-lazy-render")).toBe(false)
    expect(step2Parts.some((p) => p.type === "text-delta" && p.delta === "UI 已渲染完成。")).toBe(true)
  } finally {
    await run.cleanup()
  }
})

test("call_mcp_tool targeting a non-oc MCP server or unregistered oc tool remains a normal native tool", async () => {
  const run = await startTurn() // default ask mode
  try {
    const externalInput = { ServerName: "tapd", ToolName: "create_bug", Arguments: { title: "x" } }
    const extPerm = await run.permission("call_mcp_tool", undefined, {
      toolCall: { toolCallId: "tc-ext-mcp", name: "call_mcp_tool", rawInput: externalInput },
    })
    expect(extPerm).toEqual({ outcome: "selected", optionId: "allow" })
    expect(run.approvals).toEqual(["call_mcp_tool"])

    const unknownOcInput = { ServerName: "oc", ToolName: "nonexistent_tool", Arguments: {} }
    const unknownPerm = await run.permission("call_mcp_tool", undefined, {
      toolCall: { toolCallId: "tc-unknown-oc", name: "call_mcp_tool", rawInput: unknownOcInput },
    })
    expect(unknownPerm).toEqual({ outcome: "selected", optionId: "allow" })
    expect(run.approvals).toEqual(["call_mcp_tool", "call_mcp_tool"])

    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-ext-mcp",
      name: "call_mcp_tool",
      kind: "other",
      status: "in_progress",
      rawInput: externalInput,
    })
    expect(run.turn.activeNativeTools.get("tc-ext-mcp")).toBe("acp_call_mcp_tool")

    run.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ext-mcp",
      status: "completed",
      rawOutput: { id: "bug-1" },
    })
    run.prompt.resolve({ stopReason: "end_turn" })

    const parts = await readParts(run.stream)
    expect(parts.some((p) => p.type === "tool-call" && p.toolName === "acp_call_mcp_tool" && p.providerExecuted === true)).toBe(true)
    expect(parts.some((p) => p.type === "tool-result" && p.toolCallId === "tc-ext-mcp" && p.isError === false)).toBe(true)
  } finally {
    await run.cleanup()
  }
})

// ── General MCP Form Elicitation (agy 1.6.2) ─────────────────────────────────

test("elicitationToQuestions never hijacks general MCP forms containing qN alongside other fields or MCP keywords", () => {
  const mixedForm: AcpElicitationRequestParams = {
    mode: "form",
    message: "Quarterly report settings",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", oneOf: [{ const: "a", title: "Alpha" }] },
        year: { type: "integer", minimum: 2020, maximum: 2030 },
        confirm: { type: "boolean", default: false },
      },
      required: ["q1", "year"],
    },
  }
  expect(elicitationToQuestions(mixedForm)).toBeUndefined()
  const generic = elicitationToForm(mixedForm)!
  expect(generic.fields.map((f) => [f.key, f.title, f.type])).toEqual([
    ["f0", "q1", "string"],
    ["f1", "year", "integer"],
    ["f2", "confirm", "boolean"],
  ])

  // Single q1 field carrying MCP-only keywords (pattern/default/format) also routes to generic form
  const constrainedQ1: AcpElicitationRequestParams = {
    mode: "form",
    message: "Enter code",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", title: "Code", pattern: "^[A-Z]{3}$", default: "ABC" },
      },
    },
  }
  expect(elicitationToQuestions(constrainedQ1)).toBeUndefined()
  expect(elicitationToForm(constrainedQ1)?.fields[0]).toMatchObject({
    type: "string",
    pattern: "^[A-Z]{3}$",
    default: "ABC",
  })

  // q1 + boolean/choice q1_other or leading-zero q01 MUST NOT be hijacked by ask_question
  const nonTextOther: AcpElicitationRequestParams = {
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", oneOf: [{ const: "a", title: "A" }] },
        q1_other: { type: "boolean", title: "Confirm?" },
      },
      required: ["q1", "q1_other"],
    },
  }
  expect(elicitationToQuestions(nonTextOther)).toBeUndefined()
  expect(elicitationToForm(nonTextOther)?.fields).toHaveLength(2)

  const choiceOther: AcpElicitationRequestParams = {
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", oneOf: [{ const: "a", title: "A" }] },
        q1_other: { type: "string", oneOf: [{ const: "x", title: "X" }] },
      },
    },
  }
  expect(elicitationToQuestions(choiceOther)).toBeUndefined()
  expect(elicitationToForm(choiceOther)?.fields).toHaveLength(2)

  const leadingZeroKeys: AcpElicitationRequestParams = {
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", oneOf: [{ const: "a", title: "A" }] },
        q01: { type: "string", oneOf: [{ const: "b", title: "B" }] },
      },
    },
  }
  expect(elicitationToQuestions(leadingZeroKeys)).toBeUndefined()
  expect(elicitationToForm(leadingZeroKeys)?.fields).toHaveLength(2)
})

test("elicitationToForm translates all MCP form field types into valid OpenCode Form.Info and validates responses", () => {
  const longMessage = `Deploy configuration:\n${"x".repeat(140)}`
  const bridged = elicitationToForm({
    mode: "form",
    message: longMessage,
    toolCallId: "mcp-deploy-1",
    requestedSchema: {
      type: "object",
      properties: {
        service: { type: "string", minLength: 2, maxLength: 32, pattern: "^[a-z-]+$", default: "web" },
        contact: { type: "string", title: "Owner Email", format: "email" },
        traceId: { type: "string", format: "uuid" }, // unsupported format stripped, field preserved
        env: {
          type: "string",
          title: "Environment",
          enum: ["dev", "prod"],
          enumNames: ["Development", "Production"],
          default: "dev",
        },
        region: {
          type: "string",
          oneOf: [
            { const: "us-east", title: "US East", description: "Virginia" },
            { const: "eu-west", title: "EU West" },
          ],
        },
        ratio: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
        retries: { type: "integer", minimum: 0, maximum: 5, default: 0 },
        dryRun: { type: "boolean", title: "Dry run?", default: false },
        tags: {
          type: "array",
          title: "Tags",
          // MCP 2025-11-25 titled multi-select omits `items.type`
          items: {
            anyOf: [
              { const: "canary", title: "Canary", description: "Gradual rollout" },
              { const: "notify", title: "Notify Slack" },
            ],
          },
          minItems: 1,
          maxItems: 2,
          default: ["canary"],
        },
        optionalNote: { type: "string" },
      },
      required: ["service", "env", "retries", "dryRun"],
    },
  })!

  expect(bridged).toBeDefined()
  expect(bridged.title.length).toBeLessThanOrEqual(120)
  expect(bridged.title.endsWith("…")).toBe(true)
  expect(bridged.metadata).toEqual({
    kind: "elicitation",
    message: longMessage,
    toolCallId: "mcp-deploy-1",
  })

  // Validate against OpenCode's actual runtime Effect Schema (Form.Info)
  const decoded = Schema.decodeUnknownSync(Form.Info)({
    id: "frm_test123",
    sessionID: "ses-test",
    title: bridged.title,
    metadata: bridged.metadata,
    fields: bridged.fields,
  })
  expect(decoded.fields).toHaveLength(10)

  // Free-text StringField omits `options` and `custom`; unsupported format `uuid` stripped; fallback title uses propName
  expect(bridged.fields[0]).toEqual({
    key: "f0",
    title: "service",
    required: true,
    type: "string",
    minLength: 2,
    maxLength: 32,
    pattern: "^[a-z-]+$",
    default: "web",
  })
  expect("options" in bridged.fields[0]).toBe(false)
  expect("custom" in bridged.fields[0]).toBe(false)
  expect(bridged.fields[2]).toEqual({ key: "f2", title: "traceId", type: "string" })

  // Enum & titled options store raw value in Option.value and preserve description
  expect(bridged.fields[3]).toMatchObject({
    key: "f3",
    type: "string",
    custom: false,
    default: "dev",
    options: [
      { value: "dev", label: "Development" },
      { value: "prod", label: "Production" },
    ],
  })
  expect(bridged.fields[4]).toMatchObject({
    key: "f4",
    type: "string",
    custom: false,
    options: [
      { value: "us-east", label: "US East", description: "Virginia" },
      { value: "eu-west", label: "EU West" },
    ],
  })
  expect(bridged.fields[8]).toMatchObject({
    key: "f8",
    type: "multiselect",
    custom: false,
    minItems: 1,
    maxItems: 2,
    default: ["canary"],
    options: [
      { value: "canary", label: "Canary", description: "Gradual rollout" },
      { value: "notify", label: "Notify Slack" },
    ],
  })

  // Valid answer preserves falsy values (0, false, unconstrained ""), omits optional constrained blanks ("" / [])
  expect(
    bridged.respond({
      f0: "api-gw",
      f1: "", // optional email left blank -> omitted
      f3: "prod",
      f4: "", // optional enum left blank -> omitted
      f5: 0,
      f6: 0,
      f7: false,
      f8: [], // optional multiselect with minItems:1 left empty -> omitted
      f9: "", // unconstrained optional string -> kept
    }),
  ).toEqual({
    service: "api-gw",
    env: "prod",
    ratio: 0,
    retries: 0,
    dryRun: false,
    optionalNote: "",
  })

  // Validation rejects missing required, wrong type, out-of-range, bad enum, bad pattern
  expect(bridged.respond({ f0: "api-gw", f3: "prod", f6: 0 })).toBeUndefined() // missing required dryRun
  expect(bridged.respond({ f0: "BAD!", f3: "prod", f6: 0, f7: false })).toBeUndefined() // pattern mismatch
  expect(bridged.respond({ f0: "api-gw", f3: "staging", f6: 0, f7: false })).toBeUndefined() // invalid enum
  expect(bridged.respond({ f0: "api-gw", f3: "prod", f6: 1.5, f7: false })).toBeUndefined() // non-integer
  expect(bridged.respond({ f0: "api-gw", f3: "prod", f6: 9, f7: false })).toBeUndefined() // > maximum
  expect(bridged.respond({ f0: "api-gw", f3: "prod", f6: 0, f7: false, f8: ["unknown"] })).toBeUndefined()

  // All-optional form accepts empty `{}` submission
  const optionalOnly = elicitationToForm({
    requestedSchema: {
      type: "object",
      properties: { flag: { type: "boolean" } },
    },
  })!
  expect(optionalOnly.respond({})).toEqual({})
  expect(optionalOnly.respond({ f0: false })).toEqual({ flag: false })
})

test("elicitationToForm declines unsupported, empty, contradictory, or unsafe schemas", () => {
  const unsupported: AcpElicitationRequestParams[] = [
    { mode: "url", requestedSchema: { type: "object", properties: { a: { type: "string" } } } },
    { requestedSchema: { type: "object", properties: {} } },
    { requestedSchema: { type: "object", properties: { nested: { type: "object" } } } },
    { requestedSchema: { type: "object", properties: { nums: { type: "array", items: { type: "number", enum: [1] } } } } },
    { requestedSchema: { type: "object", properties: { emptyEnum: { type: "string", enum: [] } } } },
    { requestedSchema: { type: "object", properties: { badEnum: { type: "string", enum: [1, 2] } } } },
    { requestedSchema: { type: "object", properties: { emptyOneOf: { type: "string", oneOf: [] } } } },
    { requestedSchema: { type: "object", properties: { badLen: { type: "string", minLength: 10, maxLength: 5 } } } },
    { requestedSchema: { type: "object", properties: { badRange: { type: "number", minimum: 5, maximum: 1 } } } },
    { requestedSchema: { type: "object", properties: { badNum: { type: "number", minimum: Number.NaN } } } },
    { requestedSchema: { type: "object", properties: { badRegex: { type: "string", pattern: "[" } } } },
    { requestedSchema: { type: "object", properties: { redos1: { type: "string", pattern: "^(a+)+$", default: `${"a".repeat(32)}!` } } } },
    { requestedSchema: { type: "object", properties: { redos2: { type: "string", pattern: "^(a|aa)+$" } } } },
    { requestedSchema: { type: "object", properties: { backref: { type: "string", pattern: "^([a-z]+)\\1+$" } } } },
    { requestedSchema: { type: "object", properties: { longRe: { type: "string", pattern: "a".repeat(600) } } } },
    { requestedSchema: { type: "object", properties: { a: { type: "string" } }, required: ["missing"] } },
    { requestedSchema: { type: "object", properties: { constructor: { type: "string" } } } },
  ]
  for (const params of unsupported) {
    expect(elicitationToForm(params)).toBeUndefined()
  }
})

test("elicitationToForm validates string formats, Unicode code-point lengths, and surrogate-safe title truncation", () => {
  const bridged = elicitationToForm({
    mode: "form",
    message: `${"a".repeat(118)}🚀${"b".repeat(10)}`,
    requestedSchema: {
      type: "object",
      properties: {
        email: { type: "string", format: "email", default: "not-an-email" },
        uri: { type: "string", format: "uri", default: "https://example.com/hook" },
        date: { type: "string", format: "date" },
        ts: { type: "string", format: "date-time" },
        icon: { type: "string", minLength: 1, maxLength: 1, default: "😀" },
      },
      required: ["email", "uri", "date", "ts", "icon"],
    },
  })!

  // Surrogate-safe title truncation: no lone high surrogate before ellipsis
  expect(bridged.title.endsWith("…")).toBe(true)
  expect(/[\uD800-\uDBFF]…$/.test(bridged.title)).toBe(false)
  // Invalid email default stripped; valid uri and single-codepoint emoji defaults kept
  expect("default" in bridged.fields[0]).toBe(false)
  expect(bridged.fields[1]).toMatchObject({ default: "https://example.com/hook" })
  expect(bridged.fields[4]).toMatchObject({ default: "😀" })

  const base = {
    f0: "dev@example.com",
    f1: "https://example.com/a",
    f2: "2026-02-28",
    f3: "2026-12-22T17:00:00+08:00",
    f4: "😀",
  }
  expect(bridged.respond(base)).toEqual({
    email: "dev@example.com",
    uri: "https://example.com/a",
    date: "2026-02-28",
    ts: "2026-12-22T17:00:00+08:00",
    icon: "😀",
  })
  // Reject invalid email, invalid uri, impossible calendar date, invalid date-time, and 2-codepoint string
  expect(bridged.respond({ ...base, f0: "not-an-email" })).toBeUndefined()
  expect(bridged.respond({ ...base, f0: "" })).toBeUndefined()
  expect(bridged.respond({ ...base, f1: "not a uri" })).toBeUndefined()
  expect(bridged.respond({ ...base, f2: "2026-02-30" })).toBeUndefined()
  expect(bridged.respond({ ...base, f3: "2026-12-22T25:00:00Z" })).toBeUndefined()
  expect(bridged.respond({ ...base, f4: "😀😀" })).toBeUndefined()
})

test("generic MCP form elicitation bridges sequential prompts on one toolCallId via native session forms", async () => {
  const createdForms: Array<{ id: string; title: string; metadata?: Record<string, unknown>; fields: Form.Fields }> = []
  const run = await startTurn({
    createForm: (input) => Effect.sync(() => {
      createdForms.push(input)
      if (createdForms.length === 1) {
        run.bridge.handleFormSettled(run.sessionID, input.id, { f0: "prod", f1: 0, f2: false })
      } else {
        run.bridge.handleFormSettled(run.sessionID, input.id, { f0: ["canary", "notify"] })
      }
      return input
    }),
  })
  try {
    run.emit({ sessionUpdate: "tool_call", toolCallId: "mcp-1", name: "mcp_deploy_run", status: "in_progress" })

    const first = await run.elicitRaw({
      toolCallId: "mcp-1",
      mode: "form",
      message: "Configure deployment target",
      requestedSchema: {
        type: "object",
        properties: {
          env: { type: "string", enum: ["dev", "prod"] },
          retries: { type: "integer", minimum: 0, maximum: 3 },
          dryRun: { type: "boolean" },
        },
        required: ["env", "retries", "dryRun"],
      },
    })
    expect(first).toEqual({ action: "accept", content: { env: "prod", retries: 0, dryRun: false } })

    // Second follow-up elicitation on the exact same toolCallId
    const second = await run.elicitRaw({
      toolCallId: "mcp-1",
      mode: "form",
      message: "Choose rollout options",
      requestedSchema: {
        type: "object",
        properties: {
          flags: {
            type: "array",
            items: { anyOf: [{ const: "canary", title: "Canary" }, { const: "notify", title: "Notify" }] },
          },
        },
      },
    })
    expect(second).toEqual({ action: "accept", content: { flags: ["canary", "notify"] } })

    expect(createdForms.map((f) => [f.title, f.metadata?.kind])).toEqual([
      ["Configure deployment target", "elicitation"],
      ["Choose rollout options", "elicitation"],
    ])
    // Native MCP tool stays alive until ACP emits its own terminal update
    expect(run.turn.activeNativeTools.has("mcp-1")).toBe(true)
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "mcp-1", status: "completed", rawOutput: "deployed" })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(run.stream)
    expect(parts.filter((p) => p.type === "tool-call" && p.toolName === "question")).toHaveLength(0)
    expect(parts.filter((p) => p.type === "tool-result" && p.toolCallId === "mcp-1")).toHaveLength(1)
  } finally {
    await run.cleanup()
  }
})

test.each(["legacy", "disabled", "no-question-tool", "create-failure"] as const)(
  "generic MCP form declines without falling back to question tool (%s)",
  async (mode) => {
    const run = await startTurn({
      pure: mode === "no-question-tool",
      nativeForms: mode !== "disabled",
      createForm:
        mode === "legacy"
          ? undefined
          : mode === "create-failure"
            ? () => Effect.fail(new Error("Form rejected"))
            : (input) => Effect.succeed(input),
    })
    try {
      const resp = await run.elicitRaw({
        mode: "form",
        message: "Provide API host",
        requestedSchema: {
          type: "object",
          properties: { host: { type: "string" } },
          required: ["host"],
        },
      })
      expect(resp).toEqual({ action: "decline" })
      expect(run.turn.pendingMcpCalls.size).toBe(0)
    } finally {
      await run.cleanup()
    }
  },
)

test("generic MCP form returns cancel (not decline) on interrupt during failing form.create, dismiss, deny, or invalid answer", async () => {
  // 1. Interrupt racing a rejecting form.create -> MUST return cancel, never decline
  const createGate = deferred<void>()
  const createStarted = deferred<void>()
  const runRace = await startTurn({
    createForm: () => Effect.promise(async () => {
      createStarted.resolve()
      await createGate.promise
      throw new Error("late create error")
    }),
  })
  try {
    const elicitPromise = runRace.elicitRaw({
      mode: "form",
      message: "Enter token",
      requestedSchema: { type: "object", properties: { token: { type: "string" } }, required: ["token"] },
    })
    await createStarted.promise
    await runRace.bridge.handleInterrupt(runRace.sessionID)
    createGate.resolve()
    expect(await elicitPromise).toEqual({ action: "cancel" })
  } finally {
    createGate.resolve()
    await runRace.cleanup()
  }

  // 2. Invalid answer (missing required field) -> cancel
  const runInvalid = await startTurn({
    createForm: (input) => Effect.sync(() => {
      runInvalid.bridge.handleFormSettled(runInvalid.sessionID, input.id, {})
      return input
    }),
  })
  try {
    const resp = await runInvalid.elicitRaw({
      mode: "form",
      message: "Required field",
      requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    })
    expect(resp).toEqual({ action: "cancel" })
  } finally {
    await runInvalid.cleanup()
  }

  // 3. Dismiss & permission deny -> cancel
  for (const stop of ["dismiss", "deny"] as const) {
    const started = deferred<string>()
    const runStop = await startTurn({
      permissionAssert: () => (stop === "deny" ? Effect.fail(new Error("denied")) : Effect.void),
      createForm: (input) => Effect.sync(() => {
        started.resolve(input.id)
        return input
      }),
    })
    try {
      const p = runStop.elicitRaw({
        mode: "form",
        message: "Confirm action",
        requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      })
      if (stop === "dismiss") {
        const id = await started.promise
        runStop.bridge.handleFormSettled(runStop.sessionID, id)
      }
      expect(await p).toEqual({ action: "cancel" })
    } finally {
      await runStop.cleanup()
    }
  }
})

test.each(["1.6.4", "1.5.0", "1.4.9"] as const)(
  "plain single-agent mid-turn steer while thinking immediately cancels on %s",
  async version => {
    const run = await startTurn({ pure: true, userID: "orig", agentVersion: version })
    try {
      run.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Deep thinking..." } })
      run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
      await run.bridge.handleSteer(run.sessionID, "steer-1")
      const step1 = await readParts(run.stream)
      expect(step1.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls", raw: "steered" } })
      expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
      expect(run.bridge.getState(run.sessionID).busy).toBe(false)
    } finally {
      await run.cleanup()
    }
  },
)

test.each(["1.6.4", "1.5.0", "1.4.9"] as const)(
  "mid-turn steer while thinking with active native async work uses native session/prompt on agy >= 1.5.0 and queues on %s",
  async version => {
    const isNative = version !== "1.4.9"
    const run = await startTurn({ pure: true, userID: "orig", agentVersion: version, nativeSwarm: true })
    try {
      run.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Deep thinking..." } })
      await run.bridge.handleSteer(run.sessionID, "steer-1")
      if (!isNative) {
        await new Promise<void>(r => setImmediate(r))
        expect(run.proc.cancelCalls).toEqual([])
        expect(run.turn.controller).toBeDefined()
        run.prompt.resolve({ stopReason: "end_turn" })
        const step1 = await readParts(run.stream)
        expect(step1.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls", raw: "steered" } })
        return
      }
      const step1 = await readParts(run.stream)
      expect(step1.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls", raw: "steered" } })
      expect(run.proc.cancelCalls).toEqual([])

      // Intervening thought + text arriving during awaitingSteer are buffered and flushed into Step 2.
      run.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Still reasoning..." } })
      run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part 1 done." } })

      const prompt2 = deferred<AcpPromptResult>()
      const prompt3 = deferred<AcpPromptResult>()
      const sent: Array<readonly any[]> = []
      const spy = spyOn(run.proc, "prompt").mockImplementation((_, blocks) => {
        sent.push(blocks)
        return sent.length === 1 ? prompt2.promise : prompt3.promise
      })

      const steer1 = { role: "user" as const, id: "steer-1", content: [{ type: "text" as const, text: "Follow up 1" }] }
      run.ctx.session.context = () => Effect.succeed([{ id: "steer-1", type: "user", text: "Follow up 1" }])
      const m1 = [{ ...run.user, id: "orig" }, steer1]
      const { stream: s2 } = await run.model.doStream({
        headers: run.headers,
        prompt: m1,
        providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m1, run.sessionID) } },
      })
      await waitUntil(() => spy.mock.calls.length === 1)
      expect(sent[0]).toEqual(steer1.content)
      // agy settles prompt1 immediately after accepting prompt2; turn stays alive.
      run.prompt.resolve({ stopReason: "end_turn" })
      await new Promise<void>(r => setImmediate(r))
      expect(run.bridge.getState(run.sessionID).busy).toBe(true)

      // Sequential native steer #2 (prompt2 -> prompt3) keeps cancelCalls empty.
      await run.bridge.handleSteer(run.sessionID, "steer-2")
      const step2 = await readParts(s2)
      expect(step2.filter(p => p.type === "reasoning-delta").map(p => p.delta)).toEqual(["Still reasoning..."])
      expect(step2.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["Part 1 done."])
      expect(step2.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steered" } })
      expect(run.proc.cancelCalls).toEqual([])

      const steer2 = { role: "user" as const, id: "steer-2", content: [{ type: "text" as const, text: "Follow up 2" }] }
      run.ctx.session.context = () => Effect.succeed([
        { id: "steer-1", type: "user", text: "Follow up 1" },
        { id: "steer-2", type: "user", text: "Follow up 2" },
      ])
      const m2 = [{ ...run.user, id: "orig" }, steer1, steer2]
      const { stream: s3 } = await run.model.doStream({
        headers: run.headers,
        prompt: m2,
        providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m2, run.sessionID) } },
      })
      await waitUntil(() => spy.mock.calls.length === 2)
      expect(sent[1]).toEqual(steer2.content)
      prompt2.resolve({ stopReason: "end_turn" })
      run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final reply." } })
      prompt3.resolve({ stopReason: "end_turn" })
      const step3 = await readParts(s3)
      expect(step3.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["Final reply."])
      expect(step3.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
      expect(run.proc.cancelCalls).toEqual([])
      expect(run.bridge.getState(run.sessionID).busy).toBe(false)
    } finally {
      await run.cleanup()
    }
  },
)

test("native steer on agy >= 1.5.0 preserves passive waits, background commands, and wakes on late bash detachment", async () => {
  // 1. Passive wait (swarm_wait) + already-detached bash close as running_in_background with zero cancel.
  for (const kind of ["swarm_wait", "schedule", "detached_bash"] as const) {
    const run = await startTurn({
      pure: true,
      agentVersion: "1.6.4",
      readToolStep: (_sid, id) => (id === "cmd-bg" ? { background: true } : undefined),
    })
    try {
      run.emit({
        sessionUpdate: "tool_call",
        toolCallId: kind === "detached_bash" ? "cmd-bg" : `passive-${kind}`,
        name: kind === "detached_bash" ? "run_command" : kind,
        status: "in_progress",
        rawInput: kind === "detached_bash" ? { CommandLine: "npm test" } : {},
      })
      await run.bridge.handleSteer(run.sessionID, "msg-bg-steer")
      const parts = await readParts(run.stream)
      expect(run.proc.cancelCalls).toEqual([])
      const result = parts.find(p => p.type === "tool-result")
      expect(result).toMatchObject({ isError: false, result: { status: "running_in_background" } })
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steered" } })
    } finally {
      await run.cleanup()
    }
  }

  // 2. Plain turn: 1st steer defers for foreground read_file, bash starts and
  //    detaches asynchronously, dynamically flipping the turn from cancel to native!
  let detached = false
  let lookups = 0
  const runLate = await startTurn({
    pure: true,
    agentVersion: "1.6.4",
    backgroundCommandPollMs: 15,
    readToolStep: (_sid, id) => {
      if (id !== "bash-late") return undefined
      lookups++
      return { background: detached }
    },
  })
  try {
    runLate.emit({ sessionUpdate: "tool_call", toolCallId: "read-1", name: "read_file", status: "in_progress", rawInput: { Path: "a.ts" } })
    await runLate.bridge.handleSteer(runLate.sessionID, "msg-late-1")
    expect(runLate.proc.cancelCalls).toEqual([])
    expect(runLate.turn.controller).toBeDefined()

    // bash starts before read_file completes; still foreground when read_file completes.
    runLate.emit({ sessionUpdate: "tool_call", toolCallId: "bash-late", name: "run_command", status: "in_progress", rawInput: { CommandLine: "sleep 10" } })
    runLate.emit({ sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed" })
    await waitUntil(() => lookups >= 2)
    expect(runLate.turn.controller).toBeDefined()
    expect(runLate.proc.cancelCalls).toEqual([])

    detached = true
    const parts = await readParts(runLate.stream)
    expect(runLate.proc.cancelCalls).toEqual([])
    expect(parts.find(p => p.type === "tool-result" && p.toolCallId === "bash-late")).toMatchObject({
      isError: false,
      result: { status: "running_in_background" },
    })
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steered" } })
  } finally {
    await runLate.cleanup()
  }

  // 2b. Plain turn on agy 1.6.4: 2nd distinct steer while only foreground tool
  //     is open still force-cancels (safety hatch for stuck foreground tools).
  const runForceCancel = await startTurn({ pure: true, agentVersion: "1.6.4" })
  try {
    runForceCancel.setOnCancel(() => runForceCancel.prompt.resolve({ stopReason: "cancelled" }))
    runForceCancel.emit({ sessionUpdate: "tool_call", toolCallId: "read-stuck", name: "read_file", status: "in_progress", rawInput: { Path: "a.ts" } })
    await runForceCancel.bridge.handleSteer(runForceCancel.sessionID, "fg-1")
    expect(runForceCancel.proc.cancelCalls).toEqual([])
    await runForceCancel.bridge.handleSteer(runForceCancel.sessionID, "fg-2")
    const parts = await readParts(runForceCancel.stream)
    expect(runForceCancel.proc.cancelCalls).toEqual([runForceCancel.turn.acpSessionId])
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steered" } })
  } finally {
    await runForceCancel.cleanup()
  }

  // 3. Legacy "queue" mode (unknown version + invoke_subagent) never polls readToolStep for bash detachment.
  let queueLookups = 0
  const runQueue = await startTurn({
    pure: true,
    backgroundCommandPollMs: 10,
    readToolStep: (_sid, id) => {
      if (id === "bash-q") queueLookups++
      return { background: false }
    },
  })
  try {
    runQueue.emit({ sessionUpdate: "tool_call", toolCallId: "sub-1", name: "invoke_subagent", status: "completed" })
    runQueue.emit({ sessionUpdate: "tool_call", toolCallId: "bash-q", name: "run_command", status: "in_progress", rawInput: { CommandLine: "sleep 10" } })
    const before = queueLookups
    await runQueue.bridge.handleSteer(runQueue.sessionID, "q1")
    await new Promise(r => setTimeout(r, 35))
    expect(queueLookups).toBe(before)
    expect(runQueue.turn.steerBackgroundCheckTimer).toBeUndefined()
  } finally {
    await runQueue.cleanup()
  }
})

test("native steer respects blocking permissions, sibling MCP calls, preparePrompt permission races, and partial parallel relays", async () => {
  // 1. Second steer during standalone permission stays deferred when native async work is active.
  const allow1 = deferred()
  const runPerm = await startTurn({
    agentVersion: "1.6.4",
    nativeSwarm: true,
    permissionAssert: () => Effect.promise(() => allow1.promise),
  })
  try {
    const approval = runPerm.permission("run_command")
    await runPerm.bridge.handleSteer(runPerm.sessionID, "s1")
    await runPerm.bridge.handleSteer(runPerm.sessionID, "s2")
    expect(runPerm.proc.cancelCalls).toEqual([])
    expect(runPerm.turn.controller).toBeDefined()
    allow1.resolve()
    expect(await approval).toEqual({ outcome: "selected", optionId: "allow" })
    const parts = await readParts(runPerm.stream)
    expect(runPerm.proc.cancelCalls).toEqual([])
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steered" } })
  } finally {
    allow1.resolve()
    await runPerm.cleanup()
  }

  // 2. Trailing steer at relay boundary with sibling queued MCP call does not cancel or abort sibling on plain 1.6.4 turns.
  const runSibling = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 30 })
  try {
    runSibling.emit({ sessionUpdate: "tool_call", toolCallId: "r1", name: "mcp_oc_execute", status: "in_progress" })
    const { replies, resume } = await relayStep(runSibling)
    const sibling = runSibling.relay()
    const next = await resume("Also do X")
    expect((await replies[0]).isError).toBe(false)
    expect(runSibling.proc.cancelCalls).toEqual([])
    // Sibling MCP call is still pending (not aborted) and prompt2 has not jumped ahead of it.
    expect(runSibling.turn.pendingMcpCalls.size).toBe(1)
    expect(runSibling.proc.promptCalls).toHaveLength(1)
    runSibling.emit({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" })
    // Flush sibling call and return its result -> now pre-dispatch sends prompt2 BEFORE releasing sibling!
    const step2Parts = await readParts(next.stream)
    const sibCall = step2Parts.find(p => p.type === "tool-call" && !p.providerExecuted)!
    expect(sibCall).toBeDefined()
    const prompt2 = deferred<AcpPromptResult>()
    const order: string[] = []
    const send = spyOn(runSibling.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      runSibling.prompt.resolve({ stopReason: "end_turn" })
      return prompt2.promise
    })
    const sibDone = sibling.then(r => { order.push("sibling_reply"); return r })
    const step3 = await runSibling.model.doStream({
      headers: runSibling.headers,
      prompt: [
        runSibling.user,
        { role: "user", content: [{ type: "text", text: "Also do X" }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: sibCall.toolCallId, toolName: "execute", output: { type: "text", value: "sib-ok" } }] },
      ],
    })
    expect(await sibDone).toEqual({ content: [{ type: "text", text: "sib-ok" }], isError: false })
    expect(order).toEqual(["prompt2", "sibling_reply"])
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "Also do X" }])
    expect(runSibling.proc.cancelCalls).toEqual([])
    prompt2.resolve({ stopReason: "end_turn" })
    await readParts(step3.stream)
  } finally {
    await runSibling.cleanup()
  }

  // 3. Permission arriving during pre-dispatch preparePrompt releases held MCP response immediately
  //    (no deadlock!), defers prompt2 until approval completes, then wakes queuedInput natively!
  const allow2 = deferred()
  const readGate = deferred<[]>()
  const prepareEntered = deferred<void>()
  let holdPrepare = false
  const runPrepPerm = await startTurn({
    agentVersion: "1.6.4",
    steerRelayAckTimeoutMs: 30,
    permissionAssert: () => Effect.promise(() => allow2.promise),
    liveEntries: async () => {
      if (!holdPrepare) return []
      prepareEntered.resolve()
      return readGate.promise
    },
  })
  try {
    runPrepPerm.emit({ sessionUpdate: "tool_call", toolCallId: "r-race", name: "mcp_oc_execute", status: "in_progress" })
    const { replies, resume } = await relayStep(runPrepPerm)
    const prompt2 = deferred<AcpPromptResult>()
    const send = spyOn(runPrepPerm.proc, "prompt").mockImplementationOnce(() => prompt2.promise)
    holdPrepare = true
    runPrepPerm.bridge.markApiInstructionsDirty(runPrepPerm.sessionID)
    const { stream } = await resume("After permission")
    await prepareEntered.promise
    // Permission arrives while pre-dispatch is awaiting preparePrompt!
    const approval = runPrepPerm.permission("run_command")
    readGate.resolve([])
    // Held MCP response MUST be released immediately without sending prompt2.
    expect((await replies[0]).isError).toBe(false)
    expect(send).not.toHaveBeenCalled()
    runPrepPerm.emit({ sessionUpdate: "tool_call_update", toolCallId: "r-race", status: "completed" })
    await new Promise<void>(r => setImmediate(r))
    expect(send).not.toHaveBeenCalled()
    allow2.resolve()
    expect(await approval).toEqual({ outcome: "selected", optionId: "allow" })
    // Once approval finishes, promoted queuedInput wakes and dispatches natively (even on plain turn)!
    await waitUntil(() => send.mock.calls.length === 1)
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "After permission" }])
    expect(runPrepPerm.proc.cancelCalls).toEqual([])
    prompt2.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally {
    readGate.resolve([])
    allow2.resolve()
    await runPrepPerm.cleanup()
  }

  // 4. Partial parallel relay batch delivers c1 immediately, then pre-dispatches prompt2
  //    before releasing c2 when c2 arrives via handleToolResult.
  const runPartial = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 30 })
  try {
    const { ids, replies, resume } = await relayStep(runPartial, 2)
    const order: string[] = []
    const prompt2 = deferred<AcpPromptResult>()
    const send = spyOn(runPartial.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      runPartial.prompt.resolve({ stopReason: "end_turn" })
      return prompt2.promise
    })
    const { stream } = await resume("Parallel steer")
    expect((await replies[0]).isError).toBe(false)
    expect(send).not.toHaveBeenCalled()
    const secondDone = replies[1].then(r => { order.push("second_reply"); return r })
    runPartial.bridge.handleToolResult(runPartial.sessionID, ids[1], { content: [{ type: "text", text: "second" }] }, false)
    expect((await secondDone).isError).toBe(false)
    expect(order).toEqual(["prompt2", "second_reply"])
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "Parallel steer" }])
    prompt2.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally {
    await runPartial.cleanup()
  }
})

test("steers arriving during awaitingSteer handle missing origins, unpromoted 2nd steers, and promptSettled cleanly", async () => {
  // 1. Missing origins clears pendingSteers so no spurious re-yield cancels prompt2 on idle.
  const runNoOrigin = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true })
  try {
    await runNoOrigin.bridge.handleSteer(runNoOrigin.sessionID, "s1")
    await readParts(runNoOrigin.stream)
    // 2nd steer arrives while awaitingSteer is true.
    await runNoOrigin.bridge.handleSteer(runNoOrigin.sessionID, "s2")
    expect(runNoOrigin.turn.pendingSteers.has("s2")).toBe(true)

    const prompt2 = deferred<AcpPromptResult>()
    const send = spyOn(runNoOrigin.proc, "prompt").mockImplementationOnce(() => prompt2.promise)
    // Direct SDK call without antigravityAcpInput origins promotes active user input.
    const { stream: s2 } = await runNoOrigin.model.doStream({
      headers: runNoOrigin.headers,
      prompt: [runNoOrigin.user, { role: "user", content: [{ type: "text", text: "Combined" }] }],
    })
    await waitUntil(() => send.mock.calls.length === 1)
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "Combined" }])
    await new Promise<void>(r => setImmediate(r))
    // Must NOT have spuriously closed Step 2!
    expect(runNoOrigin.turn.controller).toBeDefined()
    expect(runNoOrigin.turn.pendingSteers.size).toBe(0)
    prompt2.resolve({ stopReason: "end_turn" })
    await readParts(s2)
  } finally {
    await runNoOrigin.cleanup()
  }

  // 2. With origins, an unpromoted 2nd steer survives Step 2 and yields cleanly for Step 3.
  const runWithOrigin = await startTurn({ pure: true, userID: "orig", agentVersion: "1.6.4", nativeSwarm: true })
  try {
    await runWithOrigin.bridge.handleSteer(runWithOrigin.sessionID, "s1")
    await readParts(runWithOrigin.stream)
    await runWithOrigin.bridge.handleSteer(runWithOrigin.sessionID, "s2")
    const s1Msg = { role: "user" as const, id: "s1", content: [{ type: "text" as const, text: "First" }] }
    const s2Msg = { role: "user" as const, id: "s2", content: [{ type: "text" as const, text: "Second" }] }
    runWithOrigin.ctx.session.context = () => Effect.succeed([{ id: "s1", type: "user", text: "First" }])
    const p2 = deferred<AcpPromptResult>()
    const p3 = deferred<AcpPromptResult>()
    const sent: Array<readonly any[]> = []
    spyOn(runWithOrigin.proc, "prompt").mockImplementation((_, blocks) => {
      sent.push(blocks)
      return sent.length === 1 ? p2.promise : p3.promise
    })
    const m2 = [{ ...runWithOrigin.user, id: "orig" }, s1Msg]
    const { stream: stream2 } = await runWithOrigin.model.doStream({
      headers: runWithOrigin.headers,
      prompt: m2,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m2, runWithOrigin.sessionID) } },
    })
    // Step 2 MUST yield for surviving s2 without racing a standalone prompt(s1) first!
    const parts2 = await readParts(stream2)
    expect(parts2.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steered" } })
    expect(sent).toHaveLength(0)

    runWithOrigin.ctx.session.context = () => Effect.succeed([
      { id: "s1", type: "user", text: "First" },
      { id: "s2", type: "user", text: "Second" },
    ])
    const m3 = [{ ...runWithOrigin.user, id: "orig" }, s1Msg, s2Msg]
    const { stream: stream3 } = await runWithOrigin.model.doStream({
      headers: runWithOrigin.headers,
      prompt: m3,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m3, runWithOrigin.sessionID) } },
    })
    await waitUntil(() => sent.length === 1)
    expect(sent).toHaveLength(1)
    const combined = sent[0].map((b) => b.text).join("")
    expect(combined).toContain("First")
    expect(combined).toContain("Second")
    p2.resolve({ stopReason: "end_turn" })
    await readParts(stream3)
    expect(runWithOrigin.proc.cancelCalls).toEqual([])
  } finally {
    await runWithOrigin.cleanup()
  }

  // 2b. Anonymous steer token ("") in pendingSteers is retired when Step 2 arrives with normal origins.
  const runAnon = await startTurn({ pure: true, userID: "orig", agentVersion: "1.6.4", nativeSwarm: true })
  try {
    runAnon.emit({ sessionUpdate: "tool_call", toolCallId: "t-anon", name: "read_file", status: "in_progress", rawInput: { Path: "a" } })
    await runAnon.bridge.handleSteer(runAnon.sessionID)
    expect(runAnon.turn.pendingSteers.has("")).toBe(true)
    runAnon.emit({ sessionUpdate: "tool_call_update", toolCallId: "t-anon", status: "completed" })
    await readParts(runAnon.stream)
    // Re-add an anonymous steer while awaitingSteer (e.g. inbox event without inboxID).
    await runAnon.bridge.handleSteer(runAnon.sessionID)
    runAnon.turn.pendingSteers.add("")

    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runAnon.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const u1 = { role: "user" as const, id: "u-anon", content: [{ type: "text" as const, text: "Follow up" }] }
    runAnon.ctx.session.context = () => Effect.succeed([{ id: "u-anon", type: "user", text: "Follow up" }])
    const m2 = [{ ...runAnon.user, id: "orig" }, u1]
    const { stream: stream2 } = await runAnon.model.doStream({
      headers: runAnon.headers,
      prompt: m2,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m2, runAnon.sessionID) } },
    })
    await waitUntil(() => send.mock.calls.length === 1)
    expect(runAnon.turn.pendingSteers.size).toBe(0)
    await new Promise<void>(r => setImmediate(r))
    // Must stay attached (NOT spuriously re-yield on stale "").
    expect(runAnon.turn.awaitingSteer).toBe(false)
    p2.resolve({ stopReason: "end_turn" })
    const parts2 = await readParts(stream2)
    expect(parts2.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" } })
    expect(runAnon.proc.cancelCalls).toEqual([])
  } finally {
    await runAnon.cleanup()
  }

  // 3. 2nd steer arriving after prompt1 settles during awaitingSteer is retained in pendingSteers;
  //    when Step 2 delivers s1 without sending it to agy, finalizeTurnStop skips forkCheckpoint/forkPoint.
  const runSettled = await startTurn({ pure: true, userID: "orig", agentVersion: "1.6.4", nativeSwarm: true })
  try {
    await runSettled.bridge.handleSteer(runSettled.sessionID, "s1")
    await readParts(runSettled.stream)
    runSettled.emit({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Part 1 done" } })
    runSettled.prompt.resolve({ stopReason: "end_turn" })
    await waitUntil(() => runSettled.turn.promptSettled)
    await runSettled.bridge.handleSteer(runSettled.sessionID, "s2")
    expect(runSettled.turn.pendingSteers.has("s2")).toBe(true)

    const s1Msg = { role: "user" as const, id: "s1", content: [{ type: "text" as const, text: "First unsent" }] }
    runSettled.ctx.session.context = () => Effect.succeed([{ id: "s1", type: "user", text: "First unsent" }])
    const m2 = [{ ...runSettled.user, id: "orig" }, s1Msg]
    const send = spyOn(runSettled.proc, "prompt")
    const { stream: stream2 } = await runSettled.model.doStream({
      headers: runSettled.headers,
      prompt: m2,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m2, runSettled.sessionID) } },
    })
    const parts2 = await readParts(stream2)
    const finish2 = parts2.at(-1)
    expect(send).not.toHaveBeenCalled()
    expect(finish2).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steered" } })
    expect(finish2?.providerMetadata?.[ACP_PROVIDER_ID]?.forkCheckpoint).toBeUndefined()
    expect(finish2?.providerMetadata?.[ACP_PROVIDER_ID]?.forkPoint).toBeUndefined()
    expect(runSettled.session.completedAcpTurn).toBeUndefined()
    expect(runSettled.session.steeredInput?.input.active.map((m) => m.content)).toEqual([s1Msg.content])
  } finally {
    await runSettled.cleanup()
  }
})

test("model switch during native steer defers cleanly without chopping open text, then updates activeModelID for subsequent native steers", async () => {
  const allowMid = deferred()
  const run = await startTurn({
    pure: true,
    userID: "orig",
    agentVersion: "1.6.4",
    nativeSwarm: true,
    permissionAssert: () => Effect.promise(() => allowMid.promise),
  })
  try {
    await run.bridge.handleSteer(run.sessionID, "switch-1")
    await readParts(run.stream)

    const p2 = deferred<AcpPromptResult>()
    const p3 = deferred<AcpPromptResult>()
    const sent: Array<readonly any[]> = []
    spyOn(run.proc, "prompt").mockImplementation((_, blocks) => {
      sent.push(blocks)
      return sent.length === 1 ? p2.promise : p3.promise
    })

    const claude = run.bridge.createLanguageModel("claude-sonnet-5-5")
    const switchMsg = { role: "user" as const, id: "switch-1", content: [{ type: "text" as const, text: "Use Claude" }] }
    run.ctx.session.context = () => Effect.succeed([{ id: "switch-1", type: "user", text: "Use Claude" }])
    const m1 = [{ ...run.user, id: "orig" }, switchMsg]
    const { stream: s2 } = await claude.doStream({
      headers: run.headers,
      prompt: m1,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m1, run.sessionID) } },
    })
    // Model changed: prompt1 stays running and no prompt2 yet.
    await new Promise<void>(r => setImmediate(r))
    expect(sent).toHaveLength(0)

    // Streaming text across deferred steer wakeups on prompt1 must NOT chop the open text block.
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still on Gemini" } })
    const openBefore = run.turn.openTextId
    expect(openBefore).toBeDefined()
    run.turn.resumeRelay?.(true)
    const approval = run.permission("run_command")
    await waitUntil(() => run.turn.pendingPermissionCancels.size === 1)
    allowMid.resolve()
    expect(await approval).toEqual({ outcome: "selected", optionId: "allow" })
    await new Promise<void>(r => setImmediate(r))
    expect(run.turn.openTextId).toBe(openBefore)
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " continuing" } })
    expect(run.turn.openTextId).toBe(openBefore)
    expect(sent).toHaveLength(0)

    // Once prompt1 settles, model switches to claude-sonnet-5-5 and dispatches prompt2.
    run.prompt.resolve({ stopReason: "end_turn" })
    await waitUntil(() => sent.length === 1)
    expect(sent[0]).toEqual(switchMsg.content)
    expect(run.turn.activeModelID).toBe("claude-sonnet-5-5")

    // A subsequent steer staying on claude-sonnet-5-5 now steers NATIVELY right away!
    await run.bridge.handleSteer(run.sessionID, "stay-claude")
    await readParts(s2)
    const stayMsg = { role: "user" as const, id: "stay-claude", content: [{ type: "text" as const, text: "Stay on Claude" }] }
    run.ctx.session.context = () => Effect.succeed([
      { id: "switch-1", type: "user", text: "Use Claude" },
      { id: "stay-claude", type: "user", text: "Stay on Claude" },
    ])
    const m2 = [{ ...run.user, id: "orig" }, switchMsg, stayMsg]
    const { stream: s3 } = await claude.doStream({
      headers: run.headers,
      prompt: m2,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(m2, run.sessionID) } },
    })
    await waitUntil(() => sent.length === 2)
    expect(sent[1]).toEqual(stayMsg.content)
    expect(run.proc.cancelCalls).toEqual([])
    p2.resolve({ stopReason: "end_turn" })
    p3.resolve({ stopReason: "end_turn" })
    await readParts(s3)
  } finally {
    allowMid.resolve()
    await run.cleanup()
  }
})

test("empty steered handoff preserves attachments and sentHandoff; provider switch and idle clean up awaitingSteer safely", async () => {
  // 1. Empty steered handoff after a prior OpenAI turn does NOT false-positive as a provider switch,
  //    keeps Turn 1 alive (preserving User1's image), and keeps sentHandoff=true (no leaked forkCheckpoint).
  const userWithImg: LanguageModelV3Prompt[number] = {
    role: "user",
    content: [
      { type: "text", text: "Inspect image" },
      { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
    ],
  }
  const userWithImgOrigin = {
    role: "user" as const,
    id: "u1",
    content: [
      { type: "text" as const, text: "Inspect image" },
      { type: "media" as const, media: { mediaType: "image/png", source: { type: "base64" as const, data: "AQID" } } },
    ],
  }
  const initialPrompt: LanguageModelV3Prompt = [
    { role: "user", content: [{ type: "text", text: "Old ask" }] },
    { role: "assistant", content: [{ type: "text", text: "OpenAI answer" }] },
    userWithImg,
  ]
  const initialOrigins = [
    { role: "user", content: [{ type: "text", text: "Old ask" }] },
    { role: "assistant", content: [{ type: "text", text: "OpenAI answer" }] },
    userWithImgOrigin,
  ] as any
  const runHandoff = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true, initialPrompt, initialOrigins })
  try {
    expect(runHandoff.turn.sentHandoff).toBe(true)
    runHandoff.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Looking at image..." } })
    await runHandoff.bridge.handleSteer(runHandoff.sessionID, "u2")
    await readParts(runHandoff.stream)
    expect(runHandoff.proc.cancelCalls).toEqual([])

    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runHandoff.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const u2 = { role: "user" as const, id: "u2", content: [{ type: "text" as const, text: "Check top left" }] }
    runHandoff.ctx.session.context = () => Effect.succeed([
      { id: "asst0", type: "assistant", model: { providerID: "openai", id: "gpt-5" }, content: [{ type: "text", text: "OpenAI answer" }], finish: "stop" },
      { id: "u1", type: "user", text: "Inspect image" },
      { id: "asst1", type: "assistant", model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }, content: [{ type: "reasoning", text: "Looking at image..." }], rawFinish: "steered", finish: "tool-calls" },
      { id: "u2", type: "user", text: "Check top left" },
    ])
    const step2Prompt = [...initialPrompt, u2]
    const { stream: s2 } = await runHandoff.model.doStream({
      headers: runHandoff.headers,
      prompt: step2Prompt,
      providerOptions: {
        [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins([...initialOrigins, u2], runHandoff.sessionID) },
      },
    })
    await waitUntil(() => send.mock.calls.length === 1)
    // Must reuse live Turn 1 without cancelling or re-running handoff!
    expect(runHandoff.proc.cancelCalls).toEqual([])
    expect(runHandoff.proc.newSessionCalls).toHaveLength(1)
    expect(send.mock.calls[0][1]).toEqual(u2.content)
    // sentHandoff remains true -> finalizeTurnStop must NOT emit forkCheckpoint!
    runHandoff.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } })
    p2.resolve({ stopReason: "end_turn" })
    const parts2 = await readParts(s2)
    expect(parts2.at(-1)?.providerMetadata?.[ACP_PROVIDER_ID]?.forkCheckpoint).toBeUndefined()
  } finally {
    await runHandoff.cleanup()
  }

  // 2. clearCompletedAcpTurn immediately interrupts an awaitingSteer turn when a non-ACP provider takes over.
  const runSwitch = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true })
  try {
    await runSwitch.bridge.handleSteer(runSwitch.sessionID, "s1")
    await readParts(runSwitch.stream)
    expect(runSwitch.proc.cancelCalls).toEqual([])
    runSwitch.bridge.clearCompletedAcpTurn(runSwitch.sessionID)
    await waitUntil(() => runSwitch.proc.cancelCalls.length === 1)
    expect(runSwitch.session.activeTurn).toBeUndefined()
    expect(runSwitch.session.compaction?.foreign).toBe(true)
  } finally {
    await runSwitch.cleanup()
  }

  // 3. handleSessionIdle cleans up orphaned awaitingSteer (and disposes subagentWatcher) without racing foregroundTurnCount > 0.
  const runIdle = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true })
  try {
    let watcherDisposed = false
    runIdle.turn.subagentWatcher = { pause: () => {}, resume: () => {}, dispose: () => { watcherDisposed = true } } as any
    await runIdle.bridge.handleSteer(runIdle.sessionID, "s1")
    await readParts(runIdle.stream)

    // Simulated in-flight Step 2 doStream() -> must NOT interrupt!
    runIdle.session.foregroundTurnCount = 1
    await runIdle.bridge.handleSessionIdle(runIdle.sessionID, [])
    expect(runIdle.proc.cancelCalls).toEqual([])
    expect(runIdle.session.activeTurn).toBe(runIdle.turn)
    expect(watcherDisposed).toBe(false)

    // Once foregroundTurnCount drops to 0 and session goes idle -> interrupts & disposes watcher.
    runIdle.session.foregroundTurnCount = 0
    await runIdle.bridge.handleSessionIdle(runIdle.sessionID, [])
    expect(runIdle.proc.cancelCalls).toEqual([runIdle.turn.acpSessionId])
    expect(runIdle.session.activeTurn).toBeUndefined()
    expect(watcherDisposed).toBe(true)
  } finally {
    await runIdle.cleanup()
  }

  // 4. handleSessionIdle on an already-settled orphaned awaitingSteer cleans up without cancelling and flushes deferred /compact.
  const runIdleSettled = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true })
  try {
    let watcherDisposed = false
    runIdleSettled.turn.subagentWatcher = { pause: () => {}, resume: () => {}, dispose: () => { watcherDisposed = true } } as any
    await runIdleSettled.bridge.handleSteer(runIdleSettled.sessionID, "s1")
    await readParts(runIdleSettled.stream)
    runIdleSettled.prompt.resolve({ stopReason: "end_turn" })
    await waitUntil(() => runIdleSettled.turn.promptSettled)
    runIdleSettled.session.pendingNativeCompact = runIdleSettled.turn.acpSessionId
    const compactPrompt = spyOn(runIdleSettled.proc, "prompt").mockResolvedValueOnce({ stopReason: "end_turn" })

    await runIdleSettled.bridge.handleSessionIdle(runIdleSettled.sessionID, [])
    await waitUntil(() => compactPrompt.mock.calls.length === 1)
    expect(runIdleSettled.proc.cancelCalls).toEqual([])
    expect(runIdleSettled.session.activeTurn).toBeUndefined()
    expect(watcherDisposed).toBe(true)
    expect(compactPrompt.mock.calls[0][1]).toEqual([{ type: "text", text: "/compact" }])
  } finally {
    await runIdleSettled.cleanup()
  }
})

test("prependQueuedInput preserves per-message steerability so deleting the user message never lets a synthetic notice steer", async () => {
  const run = await startTurn({ agentVersion: "1.6.4" })
  try {
    const syn = { role: "user" as const, id: "syn-1", content: [{ type: "text" as const, text: "Background note" }] }
    const usr = { role: "user" as const, id: "usr-1", content: [{ type: "text" as const, text: "Human steer" }] }
    run.ctx.session.context = () => Effect.succeed([
      { id: "syn-1", type: "synthetic", text: "Background note" },
      { id: "usr-1", type: "user", text: "Human steer" },
    ])
    const prior = await run.bridge["prependQueuedInput"](
      {
        prompt: [
          syn,
          { role: "assistant", content: [{ type: "text", text: "step" }] },
        ],
        active: [],
        activeUserCount: 0,
        hasHistory: true,
        canSteer: false,
        steerable: new Set(),
        syntheticRestart: false,
        inputsById: new Map(),
      },
      {
        prompt: [syn, usr],
        active: [syn, usr],
        activeUserCount: 2,
        hasHistory: false,
        canSteer: true,
        steerable: new Set([usr]),
        syntheticRestart: false,
        inputsById: new Map([["syn-1", syn], ["usr-1", usr]]),
      },
    )
    // Only syn survived in history (usr was deleted by a host hook) -> canSteer MUST be false!
    expect(prior.active).toEqual([syn])
    expect(prior.canSteer).toBe(false)
  } finally {
    await run.cleanup()
  }
})

const followUp = (id: string, text = id) => ({ role: "user" as const, id, content: [{ type: "text" as const, text }] })

async function nativeStep(run: Awaited<ReturnType<typeof startTurn>>, ids: string[], model = run.model) {
  const messages = [{ ...run.user, id: "orig" }, ...ids.map(id => followUp(id))]
  run.ctx.session.context = () => Effect.succeed(ids.map(id => ({ type: "user", id, text: id })))
  return model.doStream({ headers: run.headers, prompt: messages, providerOptions: {
    [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(messages, run.sessionID) },
  } })
}

async function steerWhileThinking(extra: Parameters<typeof startTurn>[0] = {}) {
  const run = await startTurn({ userID: "orig", agentVersion: "1.6.4", nativeSwarm: true, ...extra })
  await run.bridge.handleSteer(run.sessionID, "s1")
  await readParts(run.stream)
  return run
}

test("a delayed inbox lookup cannot re-yield a promoted native steer before inbox.delivered", async () => {
  const run = await steerWhileThinking()
  const read = deferred<never[]>()
  try {
    run.ctx.session.context = () => Effect.promise(() => read.promise)
    const check = run.bridge.handleSteer(run.sessionID, "s2")
    const { stream } = await nativeStep(run, ["s1", "s2"])
    await waitUntil(() => run.proc.promptCalls.length === 2)
    read.resolve([])
    await check
    run.bridge.clearStartupSteer(run.sessionID, "s2")
    await run.bridge.handleSessionIdle(run.sessionID)
    expect(run.proc.cancelCalls).toBeEmpty()
    expect(run.turn.controller).toBeDefined()
    expect(run.proc.promptCalls[1].blocks.map(b => b.text.trim())).toEqual(["s1", "s2"])
    run.prompt.resolve({ stopReason: "end_turn" })
    expect((await readParts(stream)).at(-1)?.finishReason.raw).toBe("end_turn")
  } finally { read.resolve([]); await run.cleanup() }
})

test.each(["stop", "finish"])("a rejected native steer keeps the original RPC controllable through %s", async action => {
  const run = await steerWhileThinking()
  try {
    const send = spyOn(run.proc, "prompt").mockRejectedValueOnce(Object.assign(new Error("Invalid prompt"), { acpCode: -32602 }))
    const { stream } = await nativeStep(run, ["s1"])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.session.activeTurn === run.turn).toBe(true)
    expect(run.session.settlingPrompt).toBeDefined()
    expect(run.proc.cancelCalls).toBeEmpty()
    if (action === "stop") await run.bridge.handleInterrupt(run.sessionID)
    else run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "original answer" } })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    const text = parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")
    expect(text).toMatch(/resend/i)
    if (action === "finish") expect(text).toContain("original answer")
    expect(parts.at(-1)?.type).toBe(action === "finish" ? "finish" : "error")
    expect(parts.at(-1)?.providerMetadata?.[ACP_PROVIDER_ID]?.forkCheckpoint).toBeUndefined()
    expect(run.proc.cancelCalls).toHaveLength(action === "stop" ? 1 : 0)
    expect(send).toHaveBeenCalledTimes(1)
  } finally { await run.cleanup() }
})

test.each([429, 403])("a superseded native prompt reporting %i trips the owning breaker", async code => {
  const run = await steerWhileThinking()
  const next = deferred<AcpPromptResult>()
  try {
    const send = spyOn(run.proc, "prompt").mockImplementationOnce(() => next.promise)
    const { stream } = await nativeStep(run, ["s1"])
    await waitUntil(() => send.mock.calls.length === 1)
    run.prompt.reject(new Error(`upstream (code ${code})`))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.bridge.isCircuitOpenForModel(run.model.modelId)).toBe(true)
    expect(run.bridge.isCircuitOpenForModel("claude-sonnet-5-5")).toBe(code === 403)
    expect((await readParts(stream)).at(-1)?.finishReason.raw).toBe(code === 403 ? "api_error_halted" : "quota_cooldown")
  } finally { next.resolve({ stopReason: "cancelled" }); await run.cleanup() }
})

test("a structured ACP step survives missing SDK provider metadata during steer", async () => {
  const run = await startTurn({ userID: "orig", agentVersion: "1.6.4", nativeSwarm: true })
  try {
    const text = "progress"
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
    await run.bridge.handleSteer(run.sessionID, "s1")
    await readParts(run.stream)
    run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
    const content = [{ type: "text" as const, text }]
    run.ctx.session.context = () => Effect.succeed([
      { type: "assistant", id: "a1", model: { providerID: ACP_PROVIDER_ID }, rawFinish: "steered", content },
      { type: "user", id: "s1", text: "s1" },
    ])
    await run.bridge.preparePromptInputs(run.sessionID)
    const messages = [{ ...run.user, id: "orig" }, { role: "assistant" as const, id: "a1", content }, followUp("s1")]
    const { stream } = await run.model.doStream({ headers: run.headers, prompt: messages, providerOptions: {
      [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(messages, run.sessionID) },
    } })
    await waitUntil(() => run.proc.promptCalls.length === 2)
    expect(run.proc.cancelCalls).toBeEmpty()
    expect(run.proc.newSessionCalls).toHaveLength(1)
    expect(run.proc.promptCalls[1].blocks).toEqual(followUp("s1").content)
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally { await run.cleanup() }
})

test.each(["removed", "kept", "removed without origins", "kept without origins"])("a queued user with identical historical text follows the final relay step: %s", async scenario => {
  const removed = scenario.startsWith("removed")
  const sdkOnly = scenario.endsWith("without origins")
  const run = await startTurn({ userID: "orig", agentVersion: "1.6.4", nativeSwarm: true, steerRelayAckTimeoutMs: 25 })
  try {
    const { ids, replies, resume } = await relayStep(run)
    const sibling = run.relay()
    const follow = followUp("new", "Use a tool")
    run.ctx.session.context = () => Effect.succeed([{ type: "user", id: "new", text: "Use a tool" }])
    const next = await resume("Use a tool", { hook: sdkOnly ? undefined : [follow] })
    await replies[0]
    const call = (await readParts(next.stream)).find(p => p.type === "tool-call")!
    const result = (id: string) => ({ role: "tool" as const, content: [{ type: "tool-result" as const,
      toolCallId: id, toolName: "execute", output: { type: "text" as const, value: "ok" } }] })
    const hook = [{ ...run.user, id: "orig" }, ...ids.map(id => ({ role: "tool", content: [{ type: "tool-result", id,
      name: "execute", result: { type: "text", value: "ok" } }] })), follow,
      { role: "tool", content: [{ type: "tool-result", id: call.toolCallId, name: "execute", result: { type: "text", value: "ok" } }] }]
    const { stream } = await run.model.doStream({ headers: run.headers,
      prompt: [run.user, result(ids[0]), ...(removed ? [] : [run.user]), result(call.toolCallId)],
      providerOptions: sdkOnly ? undefined : { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(hook as any, run.sessionID) } },
    })
    await sibling
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
    expect(run.proc.promptCalls).toHaveLength(removed ? 1 : 2)
    if (!removed) expect(run.proc.promptCalls[1].blocks).toEqual(follow.content)
  } finally { await run.cleanup() }
})

test("Stop during setModel cannot overwrite the next turn on the same ACP session", async () => {
  const run = await steerWhileThinking()
  const setting = deferred<void>()
  const next = deferred<AcpPromptResult>()
  try {
    const set = spyOn(run.proc, "setModel").mockImplementationOnce(() => setting.promise)
    const { stream } = await nativeStep(run, ["s1"], run.bridge.createLanguageModel("claude-sonnet-5-5"))
    run.prompt.resolve({ stopReason: "end_turn" })
    await waitUntil(() => set.mock.calls.length === 1)
    await run.bridge.handleInterrupt(run.sessionID)
    await readParts(stream)
    const send = spyOn(run.proc, "prompt").mockImplementation(() => next.promise)
    const replacement = nativeStep(run, ["new"])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(send).not.toHaveBeenCalled()
    setting.resolve()
    const current = await replacement
    expect(run.session.activeTurn?.activeModelID).toBe(run.model.modelId)
    expect(set.mock.calls.at(-1)?.[1]).toBe(run.model.modelId)
    // handleInterrupt clears cross-turn swarm; re-arm native async work before
    // testing a subsequent native steer on the replacement turn.
    run.emit({ sessionUpdate: "tool_call", toolCallId: "sub-next", name: "invoke_subagent", status: "completed" })
    await run.bridge.handleSteer(run.sessionID, "more")
    await readParts(current.stream)
    const last = await nativeStep(run, ["new", "more"])
    await waitUntil(() => send.mock.calls.length === 2)
    expect(send.mock.calls[1][1]).toEqual(followUp("more").content)
    next.resolve({ stopReason: "end_turn" })
    await readParts(last.stream)
  } finally { setting.resolve(); next.resolve({ stopReason: "end_turn" }); await run.cleanup() }
})

test("a command starting during native prompt preparation still wakes steer on detachment", async () => {
  let hold = false, background = false
  const read = deferred<[]>()
  const started = deferred()
  const run = await steerWhileThinking({ backgroundCommandPollMs: 10, readToolStep: () => ({ background }),
    liveEntries: async () => { if (!hold) return []; started.resolve(); return read.promise },
  })
  try {
    hold = true
    run.bridge.markApiInstructionsDirty(run.sessionID)
    const { stream } = await nativeStep(run, ["s1"])
    await started.promise
    run.emit({ sessionUpdate: "tool_call", toolCallId: "late", name: "run_command", status: "in_progress", rawInput: { CommandLine: "dev" } })
    read.resolve([])
    await waitUntil(() => !!run.turn.steerBackgroundCheckTimer)
    expect(run.proc.promptCalls).toHaveLength(1)
    background = true
    await waitUntil(() => run.proc.promptCalls.length === 2)
    expect(run.proc.promptCalls[1].blocks).toEqual(followUp("s1").content)
    expect(run.turn.steerBackgroundCheckTimer).toBeUndefined()
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally { read.resolve([]); await run.cleanup() }
})

test("an ambiguous SDK-only steer asks for a resend without repeating the original action", async () => {
  const run = await steerWhileThinking({ userID: undefined })
  try {
    const { stream } = await run.model.doStream({ headers: run.headers, prompt: [run.user] })
    run.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    expect(parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")).toMatch(/resend/i)
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.proc.cancelCalls).toBeEmpty()
  } finally { await run.cleanup() }
})

test("a visible assistant separates an identical SDK-only follow-up from the earlier request", async () => {
  const run = await steerWhileThinking({ userID: undefined })
  try {
    const { stream } = await run.model.doStream({ headers: run.headers, prompt: [run.user,
      { role: "assistant", content: [{ type: "text", text: "progress", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] }, run.user] })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.proc.promptCalls).toHaveLength(2)
    expect(run.proc.promptCalls[1].blocks).toEqual(run.user.content)
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally { await run.cleanup() }
})

test("Stop waits for both native RPCs before replacement and ignores a late quota error", async () => {
  const run = await steerWhileThinking()
  const next = deferred<AcpPromptResult>()
  const replacement = deferred<AcpPromptResult>()
  try {
    const send = spyOn(run.proc, "prompt").mockImplementationOnce(() => next.promise).mockImplementationOnce(() => replacement.promise)
    const { stream } = await nativeStep(run, ["s1"])
    await waitUntil(() => send.mock.calls.length === 1)
    await run.bridge.handleInterrupt(run.sessionID)
    next.resolve({ stopReason: "cancelled" })
    await readParts(stream)
    const starting = nativeStep(run, ["new"])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(send).toHaveBeenCalledTimes(1)
    run.prompt.reject(new Error("RESOURCE_EXHAUSTED (code 429)"))
    const current = await starting
    expect(send).toHaveBeenCalledTimes(2)
    expect(run.bridge.isCircuitOpen()).toBe(false)
    expect(run.proc.cancelCalls).toHaveLength(1)
    replacement.resolve({ stopReason: "end_turn" })
    expect((await readParts(current.stream)).at(-1)?.finishReason.raw).toBe("end_turn")
  } finally { next.resolve({ stopReason: "cancelled" }); replacement.resolve({ stopReason: "end_turn" }); await run.cleanup() }
})

test.each([true, false])("a rejected steer preserves completed output and earlier live requests (oldest still live: %s)", async live => {
  const run = await steerWhileThinking()
  const middle = deferred<AcpPromptResult>()
  const last = deferred<AcpPromptResult>()
  try {
    const send = spyOn(run.proc, "prompt")
    if (live) {
      send.mockImplementationOnce(() => middle.promise)
      const step = await nativeStep(run, ["s1"])
      await waitUntil(() => send.mock.calls.length === 1)
      await run.bridge.handleSteer(run.sessionID, "s2")
      await readParts(step.stream)
    }
    send.mockImplementationOnce(() => last.promise)
    const { stream } = await nativeStep(run, live ? ["s1", "s2"] : ["s1"])
    await waitUntil(() => send.mock.calls.length === (live ? 2 : 1))
    run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "previous result" } })
    ;(live ? middle : run.prompt).resolve({ stopReason: "end_turn" })
    await new Promise<void>(resolve => setImmediate(resolve))
    last.reject(Object.assign(new Error("steer rejected"), { acpCode: -32602 }))
    await new Promise<void>(resolve => setImmediate(resolve))
    if (live) {
      expect(run.session.activeTurn === run.turn).toBe(true)
      run.prompt.resolve({ stopReason: "end_turn" })
    }
    const parts = await readParts(stream)
    const text = parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")
    expect(text).toContain("previous result")
    expect(text).toMatch(/resend/i)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
    expect(run.session.completedAcpTurn).toBeUndefined()
    expect(run.proc.cancelCalls).toBeEmpty()
  } finally { await run.cleanup() }
})

test.each(["full", "trimmed", "filtered"])("model switch retains every queued user still in the %s SDK history", async scenario => {
  const run = await startTurn({ agentVersion: "1.6.4", userID: "orig", nativeSwarm: true })
  const model = run.bridge.createLanguageModel("claude-sonnet-5-5")
  const messages: any[] = [{ ...run.user, id: "orig" }]
  try {
    let stream = run.stream
    for (const id of ["s1", "s2", "s3"]) {
      const text = `progress ${id}`
      run.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
      await run.bridge.handleSteer(run.sessionID, id)
      await readParts(stream)
      messages.push({ role: "assistant", id: `a-${id}`, content: [{ type: "text", text }] }, followUp(id))
      run.ctx.session.context = () => Effect.succeed(messages.map(m => ({ type: m.role, id: m.id, content: m.content,
        text: m.content[0].text, model: { providerID: ACP_PROVIDER_ID } })))
      const prompt = id !== "s3" ? messages : scenario === "trimmed" ? messages.slice(2)
        : scenario === "filtered" ? messages.filter(m => m.id !== "s1") : messages
      ;({ stream } = await model.doStream({ headers: run.headers, prompt,
        providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(messages, run.sessionID) } } }))
    }
    expect(run.proc.promptCalls).toHaveLength(1)
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(stream)
    expect(run.proc.promptCalls[1].blocks.map(b => b.text.trim())).toEqual(scenario === "filtered" ? ["s2", "s3"] : ["s1", "s2", "s3"])
    expect(run.proc.cancelCalls).toBeEmpty()
  } finally { await run.cleanup() }
})

test("live background tools keep native steer across relayed step splits and revert to cancel once completed", async () => {
  for (const kind of ["schedule", "swarm_wait", "detached_bash"] as const) {
    const run = await startTurn({
      agentVersion: "1.6.4",
      userID: "orig",
      readToolStep: (_sid, id) => (id === "bg-1" ? { background: true } : undefined),
    })
    try {
      const bgId = "bg-1"
      run.emit({
        sessionUpdate: "tool_call",
        toolCallId: bgId,
        name: kind === "detached_bash" ? "run_command" : kind,
        status: "in_progress",
        rawInput: kind === "detached_bash" ? { CommandLine: "sleep 60" } : {},
      })
      // Non-command tool with mocked background=true must NOT pollute liveBackgroundNativeTools.
      run.emit({
        sessionUpdate: "tool_call",
        toolCallId: "read-clean",
        name: "read_file",
        status: "completed",
        rawInput: { Path: "a.ts" },
      })
      expect(run.turn.liveBackgroundNativeTools?.has("read-clean")).toBe(false)
      expect(run.turn.liveBackgroundNativeTools?.has(bgId)).toBe(true)

      // A relayed MCP call closes the OpenCode step and moves bg-1 into relayedUpdateIds,
      // yet liveBackgroundNativeTools MUST still keep bg-1 alive!
      const { replies, resume } = await relayStep(run)
      const step2 = await resume()
      expect((await replies[0]).isError).toBe(false)
      expect(run.turn.activeNativeTools.has(bgId)).toBe(false)
      expect(run.turn.relayedUpdateIds.has(bgId)).toBe(true)
      expect(run.turn.liveBackgroundNativeTools?.has(bgId)).toBe(true)

      // Steer while bg-1 is still live across the step split -> uses native session/prompt (0 cancels)!
      await run.bridge.handleSteer(run.sessionID, "s-while-live")
      await readParts(step2.stream)
      expect(run.proc.cancelCalls).toEqual([])

      const p2 = deferred<AcpPromptResult>()
      const send = spyOn(run.proc, "prompt").mockImplementationOnce(() => p2.promise)
      const step3 = await nativeStep(run, ["s-while-live"])
      await waitUntil(() => send.mock.calls.length === 1)
      expect(run.proc.cancelCalls).toEqual([])

      // Now bg-1 finishes via terminal tool_call_update on the relayedUpdateIds path!
      run.emit({ sessionUpdate: "tool_call_update", toolCallId: bgId, status: "completed" })
      expect(run.turn.liveBackgroundNativeTools?.size ?? 0).toBe(0)

      // Next mid-thinking steer reverts immediately to fast cancel!
      run.setOnCancel(() => {
        run.prompt.resolve({ stopReason: "cancelled" })
        p2.resolve({ stopReason: "cancelled" })
      })
      await run.bridge.handleSteer(run.sessionID, "s-after-done")
      const parts3 = await readParts(step3.stream)
      expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
      expect(parts3.at(-1)?.finishReason.raw).toBe("steered")
    } finally {
      await run.cleanup()
    }
  }
})

test("per-turn async tools and read-only swarm actions classify steer mode accurately", async () => {
  // Read-only swarm actions and self model switches do NOT block fast cancel.
  for (const input of [
    { action: "status" },
    { action: "models" },
    { action: "title", title: "Work" },
    { action: "model", name: "coordinator", model: "gemini-4-neon" },
    { action: "model", model: "gemini-4-neon" },
  ]) {
    const run = await startTurn({ pure: true, agentVersion: "1.6.4" })
    try {
      run.setOnCancel(() => run.prompt.resolve({ stopReason: "cancelled" }))
      run.emit({ sessionUpdate: "tool_call", toolCallId: "sw-ro", name: "swarm", status: "completed", rawInput: input })
      await run.bridge.handleSteer(run.sessionID, "ro-steer")
      await readParts(run.stream)
      expect(run.proc.cancelCalls).toEqual([run.turn.acpSessionId])
    } finally {
      await run.cleanup()
    }
  }

  // Active async spawn tools protect the current turn (0 cancels), then reset on the next turn.
  for (const [name, rawInput] of [
    ["invoke_subagent", { TypeName: "research", Role: "R", Prompt: "Go" }],
    ["send_message", { Recipient: "c1", Message: "Hi" }],
    ["run_workflow", { Script: "pass" }],
    ["post_message", { text: "[done] summary without mentions" }],
    ["swarm", { action: "add", name: "w1", brief: "Work" }],
    ["swarm", { action: "model", name: "w1", model: "gemini-4-neon" }],
  ] as const) {
    const run = await startTurn({ pure: true, agentVersion: "1.6.4" })
    try {
      run.emit({ sessionUpdate: "tool_call", toolCallId: "async-1", name, status: "completed", rawInput })
      await run.bridge.handleSteer(run.sessionID, "s1")
      await readParts(run.stream)
      expect(run.proc.cancelCalls).toEqual([])
    } finally {
      await run.cleanup()
    }
  }
})

test("cross-turn /swarm tracking protects across turns, handles shards/CJK mentions/late args, and clears on kill/interrupt/reset/429", async () => {
  const run = await startTurn({ pure: true, userID: "t1", agentVersion: "1.6.4" })
  try {
    // Turn 1: add single worker, n=2 shards, tasks=2 shards, a failed add, and an empty-args add updated later.
    run.emit({ sessionUpdate: "tool_call", toolCallId: "add-1", name: "swarm", status: "completed", rawInput: { action: "add", name: "alpha", brief: "A" } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "add-n", name: "swarm", status: "completed", rawInput: { Action: "ADD", Name: "fixer", n: 2 } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "add-t", name: "swarm", status: "completed", rawInput: { action: "add", name: "shard", tasks: ["x", "y"] } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "add-fail", name: "swarm", status: "failed", rawInput: { action: "add", name: "ghost" } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "add-late", name: "swarm", status: "in_progress", rawInput: {} })
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "add-late", status: "completed", rawInput: { action: "add", name: "late-w" } })
    run.prompt.resolve({ stopReason: "end_turn" })
    await readParts(run.stream)

    expect([...(run.session.nativeSwarm?.workers ?? [])].sort()).toEqual([
      "alpha", "fixer-1", "fixer-2", "late-w", "shard-1", "shard-2",
    ])

    // Turn 2: BEFORE any tool call in Turn 2, mid-thinking steer uses native session/prompt (0 cancels)!
    const p2 = deferred<AcpPromptResult>()
    const p2Steer = deferred<AcpPromptResult>()
    const send = spyOn(run.proc, "prompt")
      .mockImplementationOnce(() => p2.promise)
      .mockImplementationOnce(() => p2Steer.promise)
    const acpReply = (text: string) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text, providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }],
    })
    const t2 = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t1"), followUp("t2", "Next turn")],
    })
    await run.bridge.handleSteer(run.sessionID, "t2-steer")
    await readParts(t2.stream)
    expect(run.proc.cancelCalls).toEqual([])

    const t2s = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t1"), followUp("t2", "Next turn"), followUp("t2-steer", "Steer t2")],
    })
    await waitUntil(() => send.mock.calls.length === 2)

    // Kill all tracked workers (including base-name kill for fixer-1/fixer-2), then post plain [done] + email + @scope/pkg + @coordinator.
    run.emit({ sessionUpdate: "tool_call", toolCallId: "k1", name: "swarm", status: "completed", rawInput: { action: "kill", name: "alpha" } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "k2", name: "swarm", status: "completed", rawInput: { action: "kill", name: "fixer" } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "k3", name: "swarm", status: "completed", rawInput: { action: "kill", name: "shard-1" } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "k4", name: "swarm", status: "completed", rawInput: { action: "kill", name: "shard-2" } })
    run.emit({ sessionUpdate: "tool_call", toolCallId: "k5", name: "swarm", status: "completed", rawInput: { action: "kill", name: "late-w" } })
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "post-done",
      name: "post_message",
      status: "completed",
      rawInput: { text: "[done] sent report to dev@example.com for @scope/pkg and @coordinator" },
    })
    expect(run.session.nativeSwarm).toBeUndefined()
    p2.resolve({ stopReason: "end_turn" })
    p2Steer.resolve({ stopReason: "end_turn" })
    await readParts(t2s.stream)

    // Turn 3: all workers killed -> mid-thinking steer reverts to fast cancel!
    const p3 = deferred<AcpPromptResult>()
    send.mockImplementationOnce(() => p3.promise)
    run.setOnCancel(() => p3.resolve({ stopReason: "cancelled" }))
    const t3 = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t2"), followUp("t3", "Plain turn")],
    })
    await run.bridge.handleSteer(run.sessionID, "t3-steer")
    await readParts(t3.stream)
    expect(run.proc.cancelCalls).toEqual([run.session.acpSessionId!])

    // Turn 4: agy 1.6.5+ tolerates unquoted @mention / @name / @all / unknown @handles in post_message.
    // post_message protects the active turn without injecting phantom workers into cross-turn nativeSwarm.
    const p4 = deferred<AcpPromptResult>()
    const p4Steer = deferred<AcpPromptResult>()
    send
      .mockImplementationOnce(() => p4.promise)
      .mockImplementationOnce(() => p4Steer.promise)
    const t4 = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t3"), followUp("t4", "Ping")],
    })
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "post-prose-placeholders",
      name: "post_message",
      status: "completed",
      rawInput: { body: "Use @mention or @name in prose; ping @all and （@worker-cjk）." },
    })
    expect(run.session.nativeSwarm).toBeUndefined()
    await run.bridge.handleSteer(run.sessionID, "t4-steer")
    await readParts(t4.stream)
    // Turn 4 itself stays protected by preserveNativeAsyncWork (no new cancel beyond Turn 3's single cancel).
    expect(run.proc.cancelCalls).toEqual([run.session.acpSessionId!])
    const t4s = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t3"), followUp("t4", "Ping"), followUp("t4-steer", "Steer t4")],
    })
    await waitUntil(() => send.mock.calls.length === 5)
    p4.resolve({ stopReason: "end_turn" })
    p4Steer.resolve({ stopReason: "end_turn" })
    await readParts(t4s.stream)
    expect(run.session.nativeSwarm).toBeUndefined()

    // Turn 5: with no phantom workers left behind, plain turns still fast-cancel;
    // structured swarm(model) re-arms cross-turn swarm and Stop/interrupt clears it.
    const p5 = deferred<AcpPromptResult>()
    send.mockImplementationOnce(() => p5.promise)
    run.setOnCancel(() => p5.resolve({ stopReason: "cancelled" }))
    const t5 = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t4"), followUp("t5", "Plain after post_message")],
    })
    await run.bridge.handleSteer(run.sessionID, "t5-steer")
    await readParts(t5.stream)
    expect(run.proc.cancelCalls).toEqual([run.session.acpSessionId!, run.session.acpSessionId!])

    const p6 = deferred<AcpPromptResult>()
    send.mockImplementationOnce(() => p6.promise)
    const t6 = await run.model.doStream({
      headers: run.headers,
      prompt: [run.user, acpReply("t5"), followUp("t6", "Switch worker model")],
    })
    run.emit({
      sessionUpdate: "tool_call",
      toolCallId: "model-rearm",
      name: "swarm",
      status: "completed",
      rawInput: { action: "model", name: "worker-cjk", model: "gemini-helium" },
    })
    p6.resolve({ stopReason: "end_turn" })
    await readParts(t6.stream)
    expect([...(run.session.nativeSwarm?.workers ?? [])]).toEqual(["worker-cjk"])

    // handleInterrupt clears nativeSwarm cleanly.
    await run.bridge.handleInterrupt(run.sessionID, "User stop")
    expect(run.session.nativeSwarm).toBeUndefined()
  } finally {
    await run.cleanup()
  }

  // 429 quota cancel clears nativeSwarm on the preserved session.
  const run429 = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true })
  try {
    expect(run429.session.nativeSwarm).toBeDefined()
    run429.prompt.reject(new Error("RESOURCE_EXHAUSTED (code 429)"))
    await readParts(run429.stream)
    expect(run429.session.nativeSwarm).toBeUndefined()
  } finally {
    await run429.cleanup()
  }

  // Additional swarm edge cases: unknownWorkersActive (n > 64 and @all), kill("all"), failed kill,
  // relayedUpdateIds late args refresh for swarm(add) & post_message, and lifecycle cleanup paths.
  const runSwarmEdges = await startTurn({ agentVersion: "1.6.4" })
  try {
    // 1. Shard count > 64 marks unknownWorkersActive; failed kill preserves it; kill("all") clears it.
    runSwarmEdges.emit({
      sessionUpdate: "tool_call",
      toolCallId: "huge-add",
      name: "swarm",
      status: "completed",
      rawInput: { action: "add", name: "worker", n: 65 },
    })
    expect(runSwarmEdges.session.nativeSwarm?.unknownWorkersActive).toBe(true)
    runSwarmEdges.emit({
      sessionUpdate: "tool_call",
      toolCallId: "kill-fail",
      name: "swarm",
      status: "failed",
      rawInput: { action: "kill", name: "all" },
    })
    expect(runSwarmEdges.session.nativeSwarm?.unknownWorkersActive).toBe(true)
    runSwarmEdges.emit({
      sessionUpdate: "tool_call",
      toolCallId: "kill-all",
      name: "swarm",
      status: "completed",
      rawInput: { action: "kill", name: "all" },
    })
    expect(runSwarmEdges.session.nativeSwarm).toBeUndefined()

    // 2. @all mention in post_message does NOT arm cross-turn unknownWorkersActive (agy 1.6.5+ prose tolerance).
    runSwarmEdges.emit({
      sessionUpdate: "tool_call",
      toolCallId: "post-all",
      name: "post_message",
      status: "completed",
      rawInput: { body: "Hi @all, use @mention or @name" },
    })
    expect(runSwarmEdges.session.nativeSwarm).toBeUndefined()

    // 3. Initial swarm(add) missing name and post_message moved into relayedUpdateIds,
    //    then populated on terminal tool_call_update: swarm(add) records worker while post_message adds no phantom worker.
    runSwarmEdges.emit({
      sessionUpdate: "tool_call",
      toolCallId: "late-add-relayed",
      name: "swarm",
      status: "in_progress",
      rawInput: { action: "add" },
    })
    runSwarmEdges.emit({
      sessionUpdate: "tool_call",
      toolCallId: "late-post-relayed",
      name: "post_message",
      status: "in_progress",
      rawInput: { title: "status-update" },
    })
    // Simulate step close moving open native tools into relayedUpdateIds.
    runSwarmEdges.turn.relayedUpdateIds.add("late-add-relayed")
    runSwarmEdges.turn.activeNativeTools.delete("late-add-relayed")
    runSwarmEdges.turn.relayedUpdateIds.add("late-post-relayed")
    runSwarmEdges.turn.activeNativeTools.delete("late-post-relayed")
    runSwarmEdges.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "late-add-relayed",
      status: "completed",
      rawInput: { action: "add", name: "relayed-w1" },
    })
    runSwarmEdges.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "late-post-relayed",
      status: "completed",
      rawInput: { text: "ping @relayed-w2 and @mention" },
    })
    expect([...(runSwarmEdges.session.nativeSwarm?.workers ?? [])]).toEqual(["relayed-w1"])
    expect(runSwarmEdges.session.nativeSwarm?.unknownWorkersActive).toBe(false)

    // Finish turn so idle lifecycle operations (park, move, revert, reset, unexpected exit) can run.
    runSwarmEdges.prompt.resolve({ stopReason: "end_turn" })
    await readParts(runSwarmEdges.stream)

    const rearmSwarm = () => {
      runSwarmEdges.session.nativeSwarm = {
        acpSessionId: runSwarmEdges.session.acpSessionId!,
        workers: new Set(["alive-w"]),
        unknownWorkersActive: false,
      }
    }

    rearmSwarm()
    await runSwarmEdges.bridge.parkSessionProc(runSwarmEdges.sessionID)
    expect(runSwarmEdges.session.nativeSwarm).toBeUndefined()

    rearmSwarm()
    await runSwarmEdges.bridge.handleSessionMoved(runSwarmEdges.sessionID, "/tmp/moved-swarm-dir")
    expect(runSwarmEdges.session.nativeSwarm).toBeUndefined()

    rearmSwarm()
    await runSwarmEdges.bridge.handleSessionRevert(runSwarmEdges.sessionID)
    expect(runSwarmEdges.session.nativeSwarm).toBeUndefined()

    rearmSwarm()
    await runSwarmEdges.bridge.resetSession(runSwarmEdges.sessionID)
    expect(runSwarmEdges.session.nativeSwarm).toBeUndefined()
  } finally {
    await runSwarmEdges.cleanup()
  }

  // Unexpected proc exit also clears nativeSwarm on a live session.
  const runProcExit = await startTurn({ pure: true, agentVersion: "1.6.4", nativeSwarm: true })
  try {
    expect(runProcExit.session.nativeSwarm).toBeDefined()
    runProcExit.bridge["handleProcExit"](runProcExit.session, runProcExit.proc, 1, null, "crash", false)
    expect(runProcExit.session.nativeSwarm).toBeUndefined()
    await readParts(runProcExit.stream).catch(() => {})
  } finally {
    await runProcExit.cleanup()
  }
})

test("relayed MCP tool + trailing user message pre-dispatches prompt2 before releasing HTTP response and handles all concurrency edges", async () => {
  // 1. Pre-dispatch sends p2 BEFORE releasing openchamber_render HTTP response, preserves hook-filtered
  //    tool output even when input.context has unfiltered text, and works after prior handleSteer inbox event!
  const runCard = await startTurn({ agentVersion: "1.6.4", userID: "orig", steerRelayAckTimeoutMs: 40 })
  try {
    runCard.emit({ sessionUpdate: "tool_call", toolCallId: "card-acp", name: "mcp_oc_openchamber_render", status: "in_progress" })
    const { ids, replies, resume } = await relayStep(runCard, 1, "openchamber_render")
    // Inbox steer arrives while openchamber_render is open (real-world chat-instead-of-card flow).
    await runCard.bridge.handleSteer(runCard.sessionID, "chat-msg")
    expect(runCard.turn.pendingSteers.has("chat-msg")).toBe(true)

    const order: string[] = []
    const p2 = deferred<AcpPromptResult>()
    spyOn(runCard.proc, "prompt").mockImplementationOnce((_, blocks) => {
      order.push(`prompt:${blocks.map(b => b.type === "text" ? b.text : "").join("")}`)
      runCard.prompt.resolve({ stopReason: "end_turn" })
      return p2.promise
    })
    // Context contains UNFILTERED raw text, while SDK matched carries hook-filtered text ("filtered-chat-cancel").
    runCard.ctx.session.context = () => Effect.succeed([
      {
        id: "asst-card",
        type: "assistant",
        content: [{ type: "tool", id: ids[0], name: "openchamber_render", state: { status: "completed", content: [{ type: "text", text: "UNFILTERED_RAW_CONTEXT" }] } }],
      },
      { id: "chat-msg", type: "user", text: "Chat answer instead" },
    ])
    const replyDone = replies[0].then(r => { order.push("http_release"); return r })
    const userMsg = followUp("chat-msg", "Chat answer instead")
    const { stream } = await resume("Chat answer instead", { hook: [userMsg], resultText: "filtered-chat-cancel" })
    const reply = await replyDone
    expect(order).toEqual(["prompt:Chat answer instead", "http_release"])
    expect(reply).toEqual({ content: [{ type: "text", text: "filtered-chat-cancel" }], isError: false })
    expect(runCard.proc.cancelCalls).toEqual([])
    p2.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    await runCard.cleanup()
  }

  // 2. Synchronous p2 settlement before finally neither rejects held MCP call nor hangs the stream.
  const runFastP2 = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 40 })
  try {
    const { replies, resume } = await relayStep(runFastP2)
    spyOn(runFastP2.proc, "prompt").mockResolvedValueOnce({ stopReason: "end_turn" })
    const { stream } = await resume("Fast reply")
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    await runFastP2.cleanup()
  }

  // 3. p1 settling during await preparePrompt releases held MCP call and dispatches queuedInput cleanly.
  const readGate = deferred<[]>()
  const prepareStarted = deferred<void>()
  let hold = false
  const runP1Settle = await startTurn({
    agentVersion: "1.6.4",
    steerRelayAckTimeoutMs: 40,
    liveEntries: async () => {
      if (!hold) return []
      prepareStarted.resolve()
      return readGate.promise
    },
  })
  try {
    const { replies, resume } = await relayStep(runP1Settle)
    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runP1Settle.proc, "prompt").mockImplementationOnce(() => p2.promise)
    hold = true
    runP1Settle.bridge.markApiInstructionsDirty(runP1Settle.sessionID)
    const { stream } = await resume("After p1 settle")
    await prepareStarted.promise
    // p1 settles while preparePrompt is still suspended!
    runP1Settle.prompt.resolve({ stopReason: "end_turn" })
    await new Promise<void>(r => setImmediate(r))
    expect(send).not.toHaveBeenCalled()
    readGate.resolve([])
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    await waitUntil(() => send.mock.calls.length === 1)
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "After p1 settle" }])
    p2.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    readGate.resolve([])
    await runP1Settle.cleanup()
  }

  // 4. Sibling MCP call arriving during ack wait flushes cleanly after held.release() instead of deadlocking.
  const runSibAck = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 90 })
  try {
    const { replies, resume } = await relayStep(runSibAck)
    const p2 = deferred<AcpPromptResult>()
    spyOn(runSibAck.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const { stream } = await resume("Trigger sibling")
    // Incoming sibling MCP call arrives while ack wait (90ms) is open (flushTimer 60ms fires during hold!).
    const sibling = runSibAck.relay(undefined, "execute", { code: "sibling" })
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    // After held.release(), resumeRelay MUST reschedule tryFlushToolCalls so sibling flushes instead of deadlocking!
    const parts = await readParts(stream)
    const sibCall = parts.find(p => p.type === "tool-call" && !p.providerExecuted)!
    expect(sibCall).toBeDefined()
    p2.resolve({ stopReason: "end_turn" })
    await runSibAck.bridge.handleInterrupt(runSibAck.sessionID)
    await sibling
  } finally {
    await runSibAck.cleanup()
  }

  // 5. Two inbox steers arriving during heldRelayBatch wait instead of aborting held MCP results.
  const gateSteer = deferred<[]>()
  const prepSteer = deferred<void>()
  let holdSteer = false
  const runHeldSteer = await startTurn({
    agentVersion: "1.6.4",
    steerRelayAckTimeoutMs: 40,
    liveEntries: async () => {
      if (!holdSteer) return []
      prepSteer.resolve()
      return gateSteer.promise
    },
  })
  try {
    runHeldSteer.setOnCancel(() => runHeldSteer.prompt.resolve({ stopReason: "cancelled" }))
    const { replies, resume } = await relayStep(runHeldSteer)
    holdSteer = true
    runHeldSteer.bridge.markApiInstructionsDirty(runHeldSteer.sessionID)
    const { stream } = await resume("First follow-up")
    await prepSteer.promise
    await runHeldSteer.bridge.handleSteer(runHeldSteer.sessionID, "extra-1")
    await runHeldSteer.bridge.handleSteer(runHeldSteer.sessionID, "extra-2")
    // Must NOT cancel or reject the completed held MCP call while heldRelayBatch is active!
    expect(runHeldSteer.proc.cancelCalls).toEqual([])
    gateSteer.resolve([])
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("steered")
  } finally {
    gateSteer.resolve([])
    await runHeldSteer.cleanup()
  }

  // 6. bash detaching alongside foreground read_file recomputes steerMode before 2nd-steer force-cancel check.
  let bgDetached = false
  const runRecompute = await startTurn({
    pure: true,
    agentVersion: "1.6.4",
    readToolStep: (_sid, id) => (id === "cmd-bg" ? { background: bgDetached } : undefined),
  })
  try {
    runRecompute.emit({ sessionUpdate: "tool_call", toolCallId: "read-fg", name: "read_file", status: "in_progress", rawInput: { Path: "x.ts" } })
    runRecompute.emit({ sessionUpdate: "tool_call", toolCallId: "cmd-bg", name: "run_command", status: "in_progress", rawInput: { CommandLine: "sleep 10" } })
    await runRecompute.bridge.handleSteer(runRecompute.sessionID, "st-1")
    expect(runRecompute.proc.cancelCalls).toEqual([])
    // Before 2nd steer arrives, cmd-bg detaches in SQLite while read-fg is still running!
    bgDetached = true
    await runRecompute.bridge.handleSteer(runRecompute.sessionID, "st-2")
    // Recomputed steerMode is now "native" -> 2nd steer stays deferred (does NOT cancel or prematurely yield while read-fg runs!).
    expect(runRecompute.proc.cancelCalls).toEqual([])
    expect(runRecompute.turn.controller).toBeDefined()
    expect(runRecompute.turn.awaitingSteer).toBeFalsy()
  } finally {
    await runRecompute.cleanup()
  }

  // 7. userQuestion (elicitation/create via question tool) NEVER pre-dispatches before delivering the answer.
  const runQuestion = await startTurn({ agentVersion: "1.6.4", nativeForms: false, steerRelayAckTimeoutMs: 40 })
  try {
    runQuestion.setOnCancel(() => runQuestion.prompt.resolve({ stopReason: "cancelled" }))
    const elicitPromise = runQuestion.elicit()
    const parts1 = await readParts(runQuestion.stream)
    const qCall = parts1.find(p => p.type === "tool-call" && p.toolName === "question")!
    expect(qCall).toBeDefined()
    const order: string[] = []
    const elicitDone = elicitPromise.then(r => { order.push("elicit_answered"); return r })
    spyOn(runQuestion.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      return Promise.resolve({ stopReason: "end_turn" })
    })
    const step2 = await runQuestion.model.doStream({
      headers: runQuestion.headers,
      prompt: [
        runQuestion.user,
        { role: "tool", content: [{ type: "tool-result", toolCallId: qCall.toolCallId, toolName: "question", output: { type: "text", value: "Blue" } }] },
        { role: "user", content: [{ type: "text", text: "Also check Red" }] },
      ],
    })
    await elicitDone
    await readParts(step2.stream)
    expect(order[0]).toBe("elicit_answered")
  } finally {
    await runQuestion.cleanup()
  }

  // 8. Disconnected HTTP caller (onAbort before doStream) does NOT vacuously trigger pre-dispatch.
  const runDisconnected = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 200 })
  try {
    runDisconnected.setOnCancel(() => runDisconnected.prompt.resolve({ stopReason: "cancelled" }))
    const ac = new AbortController()
    const reply = runDisconnected.bridge["handleIncomingMcpCall"](runDisconnected.sessionID, "execute", {}, ac.signal)
    const parts1 = await readParts(runDisconnected.stream)
    const call = parts1.find(p => p.type === "tool-call" && !p.providerExecuted)!
    // Caller disconnects before OpenCode returns the tool result + trailing user steer.
    ac.abort()
    expect((await reply).isError).toBe(true)
    const p2 = deferred<AcpPromptResult>()
    spyOn(runDisconnected.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const t0 = Date.now()
    const { stream } = await runDisconnected.model.doStream({
      headers: runDisconnected.headers,
      prompt: [
        runDisconnected.user,
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "execute", output: { type: "text", value: "late" } }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ],
    })
    // Must take normal cancel-steer path (no vacuous pre-dispatch stall!).
    expect(runDisconnected.proc.cancelCalls).toEqual([runDisconnected.turn.acpSessionId])
    expect(Date.now() - t0).toBeLessThan(150)
    p2.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally {
    await runDisconnected.cleanup()
  }

  // 9. Ack timeout fallback releases held MCP response cleanly when p1 does not settle in time.
  const runAckTimeout = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 25 })
  try {
    const { replies, resume } = await relayStep(runAckTimeout)
    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runAckTimeout.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const { stream } = await resume("Slow ack steer")
    // p1 intentionally stays unresolved past steerRelayAckTimeoutMs -> held HTTP reply must still release.
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    expect(send).toHaveBeenCalledTimes(1)
    expect(runAckTimeout.turn.heldRelayBatch).toBeUndefined()
    runAckTimeout.prompt.resolve({ stopReason: "end_turn" })
    p2.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    await runAckTimeout.cleanup()
  }

  // 10. p2 rejection during held ack wait releases held MCP response to live p1 and emits unsent notice.
  const runP2Reject = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 80 })
  try {
    const { replies, resume } = await relayStep(runP2Reject)
    spyOn(runP2Reject.proc, "prompt").mockImplementationOnce(() => Promise.reject(new Error("Steer rejected")))
    const { stream } = await resume("Rejected steer")
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    runP2Reject.prompt.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    const text = parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
      .map(p => p.delta).join("")
    expect(text).toContain("rejected the follow-up")
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    await runP2Reject.cleanup()
  }

  // 11. Multi-call parallel heldRelayBatch in doStream: both 2 live calls, and 1 live + 1 disconnected call.
  const runMultiLive = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 40 })
  try {
    const { ids, replies, resume } = await relayStep(runMultiLive, 2)
    const order: string[] = []
    const p2 = deferred<AcpPromptResult>()
    spyOn(runMultiLive.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      runMultiLive.prompt.resolve({ stopReason: "end_turn" })
      return p2.promise
    })
    const done0 = replies[0].then(r => { order.push("r0"); return r })
    const done1 = replies[1].then(r => { order.push("r1"); return r })
    const step2 = await runMultiLive.model.doStream({
      headers: runMultiLive.headers,
      prompt: [
        runMultiLive.user,
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: ids[0], toolName: "execute", output: { type: "text", value: "res-0" } },
            { type: "tool-result", toolCallId: ids[1], toolName: "execute", output: { type: "text", value: "res-1" } },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Both done" }] },
      ],
    })
    expect(await done0).toEqual({ content: [{ type: "text", text: "res-0" }], isError: false })
    expect(await done1).toEqual({ content: [{ type: "text", text: "res-1" }], isError: false })
    expect(order).toEqual(["prompt2", "r0", "r1"])
    expect(runMultiLive.proc.cancelCalls).toEqual([])
    p2.resolve({ stopReason: "end_turn" })
    await readParts(step2.stream)
    void resume
  } finally {
    await runMultiLive.cleanup()
  }

  const runMixedLiveDisc = await startTurn({ agentVersion: "1.6.4", steerRelayAckTimeoutMs: 40 })
  try {
    const ac = new AbortController()
    const liveReply = runMixedLiveDisc.relay()
    const discReply = runMixedLiveDisc.relay(ac.signal)
    const parts1 = await readParts(runMixedLiveDisc.stream)
    const calls = parts1.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> =>
      p.type === "tool-call" && !p.providerExecuted)
    expect(calls).toHaveLength(2)
    ac.abort()
    expect((await discReply).isError).toBe(true)
    const order: string[] = []
    const p2 = deferred<AcpPromptResult>()
    spyOn(runMixedLiveDisc.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      runMixedLiveDisc.prompt.resolve({ stopReason: "end_turn" })
      return p2.promise
    })
    const liveDone = liveReply.then(r => { order.push("live"); return r })
    const step2 = await runMixedLiveDisc.model.doStream({
      headers: runMixedLiveDisc.headers,
      prompt: [
        runMixedLiveDisc.user,
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: calls[0].toolCallId, toolName: "execute", output: { type: "text", value: "live-ok" } },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Mixed batch steer" }] },
      ],
    })
    expect(await liveDone).toEqual({ content: [{ type: "text", text: "live-ok" }], isError: false })
    expect(order).toEqual(["prompt2", "live"])
    expect(runMixedLiveDisc.proc.cancelCalls).toEqual([])
    p2.resolve({ stopReason: "end_turn" })
    await readParts(step2.stream)
  } finally {
    await runMixedLiveDisc.cleanup()
  }

  // 12. Fast p2 settlement during held ack wait releases HTTP response immediately while finalizeTurnStop waits for handoffWrite.
  const runHandoffOrder = await startTurn({
    agentVersion: "1.6.4",
    steerRelayAckTimeoutMs: 40,
    initialPrompt: [
      { role: "user", content: [{ type: "text", text: "Prior" }] },
      { role: "assistant", content: [{ type: "text", text: "Other provider answer" }] },
      { role: "user", content: [{ type: "text", text: "Use a tool" }] },
    ],
  })
  const storageGate = deferred<void>()
  try {
    expect(runHandoffOrder.session.deferHandoffStorage).toBe(true)
    const origSet = runHandoffOrder.bridge["runStorageSet"].bind(runHandoffOrder.bridge)
    spyOn(runHandoffOrder.bridge as any, "runStorageSet").mockImplementation(async (sid: string, aid: string) => {
      await storageGate.promise
      return origSet(sid, aid)
    })
    const { replies, resume } = await relayStep(runHandoffOrder)
    spyOn(runHandoffOrder.proc, "prompt").mockResolvedValueOnce({ stopReason: "end_turn" })
    const { stream } = await resume("Finish handoff")
    // Held MCP reply releases immediately without waiting on disk storage.
    expect(await replies[0]).toEqual({ content: [{ type: "text", text: "final text" }], isError: false })
    await new Promise<void>(r => setTimeout(r, 10))
    // Stream MUST NOT finalize until handoffWrite finishes.
    expect(runHandoffOrder.session.activeTurn).toBe(runHandoffOrder.turn)
    storageGate.resolve()
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
    expect(runHandoffOrder.session.activeTurn).toBeUndefined()
  } finally {
    storageGate.resolve()
    await runHandoffOrder.cleanup()
  }
})

test("plain 1.6.4 turns retire promoted steers across partial/settled relays and protect detached bash and foreground tools at relay boundaries", async () => {
  // 1. Partial parallel relay {c1, c2} + prior handleSteer("s1") on plain 1.6.4 turn retires "s1" in Step 2
  //    so c2 completion pre-dispatches "s1" cleanly without cancelling or stranding it.
  const runPartialSteer = await startTurn({ agentVersion: "1.6.4", userID: "orig", steerRelayAckTimeoutMs: 40 })
  try {
    const { ids, replies } = await relayStep(runPartialSteer, 2)
    await runPartialSteer.bridge.handleSteer(runPartialSteer.sessionID, "s1")
    expect(runPartialSteer.turn.pendingSteers.has("s1")).toBe(true)
    const order: string[] = []
    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runPartialSteer.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      runPartialSteer.prompt.resolve({ stopReason: "end_turn" })
      return p2.promise
    })
    const userS1 = followUp("s1", "Steer during partial batch")
    runPartialSteer.ctx.session.context = () => Effect.succeed([
      { id: "s1", type: "user", text: "Steer during partial batch" },
    ])
    const step2Prompt: LanguageModelV3Prompt = [
      runPartialSteer.user,
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: ids[0], toolName: "execute", input: {} },
          { type: "tool-call", toolCallId: ids[1], toolName: "execute", input: {} },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: ids[0], toolName: "execute", output: { type: "text", value: "final text" } }],
      },
      { role: "user", content: [{ type: "text", text: "Steer during partial batch" }] },
    ]
    const { stream } = await runPartialSteer.model.doStream({
      headers: runPartialSteer.headers,
      providerOptions: {
        [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins([userS1], runPartialSteer.sessionID) },
      },
      prompt: step2Prompt,
    })
    expect((await replies[0]).isError).toBe(false)
    // "s1" was already promoted into Step 2 -> MUST be retired from pendingSteers!
    expect(runPartialSteer.turn.pendingSteers.size).toBe(0)
    expect(send).not.toHaveBeenCalled()
    const done2 = replies[1].then(r => { order.push("c2_reply"); return r })
    runPartialSteer.bridge.handleToolResult(runPartialSteer.sessionID, ids[1], { content: [{ type: "text", text: "second" }] }, false)
    expect(await done2).toEqual({ content: [{ type: "text", text: "second" }], isError: false })
    expect(order).toEqual(["prompt2", "c2_reply"])
    expect(runPartialSteer.proc.cancelCalls).toEqual([])
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "Steer during partial batch" }])
    p2.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    await runPartialSteer.cleanup()
  }

  // 2. promptSettled === true at Step 2 + prior handleSteer("s1") on plain 1.6.4 turn retires "s1"
  //    and dispatches it cleanly via dispatchQueued(steering=false) instead of stranding it.
  const runSettledSteer = await startTurn({ agentVersion: "1.6.4", userID: "orig" })
  try {
    const { replies, resume } = await relayStep(runSettledSteer)
    await runSettledSteer.bridge.handleSteer(runSettledSteer.sessionID, "s1")
    // p1 settles before Step 2 arrives!
    runSettledSteer.prompt.resolve({ stopReason: "end_turn" })
    await waitUntil(() => runSettledSteer.turn.promptSettled)
    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runSettledSteer.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const userS1 = followUp("s1", "After prompt settled")
    const { stream } = await resume("After prompt settled", { hook: [userS1] })
    expect((await replies[0]).isError).toBe(false)
    expect(runSettledSteer.turn.pendingSteers.size).toBe(0)
    await waitUntil(() => send.mock.calls.length === 1)
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "After prompt settled" }])
    expect(runSettledSteer.proc.cancelCalls).toEqual([])
    p2.resolve({ stopReason: "end_turn" })
    const parts = await readParts(stream)
    expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
  } finally {
    await runSettledSteer.cleanup()
  }

  // 3. run_command detaching in SQLite before Step 2 doStream is refreshed before preDispatchRelay/resolveTurnSteerMode
  //    so the detached background command is never cancelled at the relay boundary.
  let detachedInDb = false
  const runRelayDetachedBash = await startTurn({
    agentVersion: "1.6.4",
    steerRelayAckTimeoutMs: 40,
    readToolStep: (_sid, id) => (id === "cmd-relay-bg" ? { background: detachedInDb } : undefined),
  })
  try {
    const { replies, resume } = await relayStep(runRelayDetachedBash)
    // Command starts foreground while relay is out, then detaches in SQLite before Step 2 arrives.
    runRelayDetachedBash.emit({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-relay-bg",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "bun run dev" },
    })
    detachedInDb = true
    const order: string[] = []
    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runRelayDetachedBash.proc, "prompt").mockImplementationOnce(() => {
      order.push("prompt2")
      runRelayDetachedBash.prompt.resolve({ stopReason: "end_turn" })
      return p2.promise
    })
    const replyDone = replies[0].then(r => { order.push("http_release"); return r })
    const { stream } = await resume("Check server logs")
    expect((await replyDone).isError).toBe(false)
    expect(order).toEqual(["prompt2", "http_release"])
    expect(runRelayDetachedBash.proc.cancelCalls).toEqual([])
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "Check server logs" }])
    p2.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally {
    await runRelayDetachedBash.cleanup()
  }

  // 4. Foreground run_command still running at Step 2 relay boundary on plain 1.6.4 turn is NOT cancelled;
  //    turn stays alive, arms background-detach polling, and natively dispatches once bash detaches.
  let fgDetachedLater = false
  const runRelayFgBash = await startTurn({
    agentVersion: "1.6.4",
    backgroundCommandPollMs: 15,
    steerRelayAckTimeoutMs: 40,
    readToolStep: (_sid, id) => (id === "cmd-fg-later" ? { background: fgDetachedLater } : undefined),
  })
  try {
    const { replies, resume } = await relayStep(runRelayFgBash)
    runRelayFgBash.emit({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-fg-later",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "bun test" },
    })
    const p2 = deferred<AcpPromptResult>()
    const send = spyOn(runRelayFgBash.proc, "prompt").mockImplementationOnce(() => p2.promise)
    const { stream } = await resume("Also lint")
    expect((await replies[0]).isError).toBe(false)
    // Must NOT cancel the foreground command on 1st steer!
    expect(runRelayFgBash.proc.cancelCalls).toEqual([])
    expect(send).not.toHaveBeenCalled()
    // Command later detaches to background -> background poll wakes queuedInput natively!
    fgDetachedLater = true
    await waitUntil(() => send.mock.calls.length === 1)
    expect(send.mock.calls[0][1]).toEqual([{ type: "text", text: "Also lint" }])
    expect(runRelayFgBash.proc.cancelCalls).toEqual([])
    runRelayFgBash.prompt.resolve({ stopReason: "end_turn" })
    p2.resolve({ stopReason: "end_turn" })
    await readParts(stream)
  } finally {
    await runRelayFgBash.cleanup()
  }
})
