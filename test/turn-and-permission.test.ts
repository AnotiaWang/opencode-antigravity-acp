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
  readonly permissionAssert?: () => Effect.Effect<void, unknown>
  readonly nativeForms?: boolean
  readonly createForm?: (input: any) => Effect.Effect<unknown, unknown>
  readonly backgroundTextIdleFlushMs?: number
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
    onPrompt: () => prompt.promise,
    onCancel: () => {
      cancelEntered.resolve()
      onCancelHook?.()
    },
  })
  const { ctx, storage } = createMockCtx({
    directory: cwd,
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
    ...(options.backgroundTextIdleFlushMs !== undefined
      ? { backgroundTextIdleFlushMs: options.backgroundTextIdleFlushMs }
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
    const { stream } = await model.doStream({ headers, prompt: [user], providerOptions: options.userID ? {
      [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins([{ ...user, id: options.userID }], sessionID) },
    } : undefined })
    const session = bridge["sessions"].get(sessionID)!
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

async function relayStep(run: Awaited<ReturnType<typeof startTurn>>, count = 1) {
  const replies = Array.from({ length: count }, () => run.relay())
  run.bridge["tryFlushToolCalls"](run.session, run.turn)
  const ids = (await readParts(run.stream)).filter(p => p.type === "tool-call" && !p.providerExecuted).map(p => p.toolCallId)
  expect(ids).toHaveLength(count)
  const resume = (text?: string, options: {
    model?: typeof run.model
    hook?: Parameters<typeof capturePromptOrigins>[0]
  } = {}) => (options.model ?? run.model).doStream({
    headers: run.headers,
    providerOptions: options.hook && {
      [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(options.hook, run.sessionID) },
    },
    prompt: [run.user, { role: "tool", content: [{
      type: "tool-result", toolCallId: ids[0], toolName: "execute", output: { type: "text", value: "final text" },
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
  const run = await startTurn()
  try {
    run.proc.agentVersion = "1.6.2"
    run.emit({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "launch", status: "completed" })
    run.emit({ sessionUpdate: "tool_call", name: "mcp_oc_execute", toolCallId: "relay", status: "in_progress" })
    const { replies, resume } = await relayStep(run)
    await run.bridge.handleSteer(run.sessionID, notice.id)
    run.ctx.session.context = () => Effect.succeed([{ id: notice.id, type: "user", text: "new input" }])
    const step = resume("new input", { hook: [notice] })
    expect((await replies[0]).content).toEqual([{ type: "text", text: "final text" }])
    expect(run.proc.promptCalls).toHaveLength(1)
    expect(run.proc.cancelCalls).toEqual([])
    run.emit({ sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" })
    const { stream } = await step
    await waitUntil(() => run.proc.promptCalls.length === 2)
    expect(run.proc.promptCalls[1].blocks).toEqual(notice.content)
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
