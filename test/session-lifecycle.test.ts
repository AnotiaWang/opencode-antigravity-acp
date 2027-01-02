import { afterEach, expect, mock, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import type { AcpContentBlock, AcpProcess, AcpProcessOptions, AcpPromptResult } from "../src/acp-client.js"
import { createFakeProc } from "./_helpers/fake-proc.js"
import { AcpSessionLeaseManager } from "../src/acp-session-lease.js"
import { resolvePluginConfig } from "../src/config.js"
import { ACP_NOTICE_METADATA_SOURCE, ACP_PROVIDER_ID, isNonRetryableAcpError, TEXT_ONLY_HANDOFF_HEADER } from "../src/history-sanitizer.js"
import { capturePromptOrigins, compactionDraft } from "../src/prompt-input.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

const SESSION_ID = "ses-lifecycle"
const STORAGE_KEY = `antigravity-acp:session:${SESSION_ID}`

type Prompt = Parameters<ReturnType<SessionBridgeManager["createLanguageModel"]>["doStream"]>[0]["prompt"]

function user(text: string): Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] }
}

const history: Prompt = [
  user("Earlier request"),
  {
    role: "assistant",
    content: [{ type: "text", text: "Earlier ACP answer" }],
    providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
  },
  user("Continue"),
]

function fakeProc(seq: number, callbacks: AcpProcessOptions) {
  let nextSession = 0
  const newSession = mock(async (_input: Parameters<AcpProcess["newSession"]>[0]) => ({ sessionId: `acp-${seq}-${++nextSession}` }))
  const resumeSession = mock(async (_input: { sessionId: string }): Promise<{ sessionId: string }> => {
    throw new Error("no session to resume")
  })
  const forkSession = mock(async (_input: Parameters<AcpProcess["forkSession"]>[0]) => ({
    sessionId: `acp-fork-${seq}`,
  }))
  const closeSession = mock(async (_id: string) => {})
  const setModel = mock(async (_id: string, _model: string) => {})
  const setMode = mock(async (_id: string, _mode: string) => {})
  const setConfigOption = mock(async (_id: string, _option: string, _value: string) => {})
  const prompt = mock(async (_id: string, _blocks: readonly AcpContentBlock[]): Promise<AcpPromptResult> => ({ stopReason: "end_turn" }))
  const proc = createFakeProc({
    opts: callbacks,
    supportsAppend: true,
    supportsSessionFork: () => true,
    newSession,
    resumeSession,
    forkSession,
    closeSession,
    setModel,
    setMode,
    setConfigOption,
    prompt,
  })
  return Object.assign(proc, {
    newSession,
    resumeSession,
    forkSession,
    closeSession,
    setModel,
    setMode,
    setConfigOption,
    prompt,
    callbacks,
  })
}

const fixtures: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of fixtures.splice(0)) await cleanup()
})

function setup(
  beforeStorageSet?: (id: string) => Promise<void> | undefined,
  configureProc?: (proc: ReturnType<typeof fakeProc>, sequence: number) => void,
) {
  const cwd = mkdtempSync(join(tmpdir(), "acp-session-lifecycle-"))
  const lease = new AcpSessionLeaseManager({ leaseDir: join(cwd, "leases"), isPidAlive: () => true })
  const procs: ReturnType<typeof fakeProc>[] = []
  const storage = new Map<string, unknown>()
  const writes: string[] = []
  const contexts = new Map<string, readonly any[]>()
  const forks = new Map<string, { sessionID: string; boundary: { type: "before" | "through"; messageID: string } }>()
  const listEntries = mock(async (): Promise<Array<{ key: string; value: string }>> => [])
  const ctx: any = {
    storage: {
      get: (key: string) => Effect.sync(() => storage.get(key)),
      set: (key: string, value: unknown) => Effect.promise(async () => {
        if (key === STORAGE_KEY) {
          await beforeStorageSet?.(String(value))
          writes.push(`set:${value}`)
        }
        storage.set(key, value)
      }),
      remove: (key: string) => Effect.sync(() => {
        if (key === STORAGE_KEY) writes.push("remove")
        storage.delete(key)
      }),
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) => Effect.succeed({
        location: { directory: cwd },
        fork: forks.get(sessionID),
      }),
      context: ({ sessionID }: { sessionID: string }) => Effect.succeed(contexts.get(sessionID) ?? []),
      instructions: { entry: { list: () => Effect.tryPromise(() => listEntries()) } },
    },
  }
  let warmReady: (() => void) | undefined
  const bridge = new SessionBridgeManager(ctx, cwd, (id) => {
    if (warmReady && id === SESSION_ID && bridge.getState(id).connected) warmReady()
  }, {
    sessionLease: lease,
    pluginConfig: resolvePluginConfig(undefined, {}),
    discoverAgyMcps: () => [],
    readPreamble: () => undefined,
    readUsageDbBaseline: () => undefined,
    readUsageDbDeltaWithCursor: () => undefined,
    createProc: (callbacks) => {
      const proc = fakeProc(procs.length, callbacks)
      configureProc?.(proc, procs.length)
      procs.push(proc)
      return proc as unknown as AcpProcess
    },
  })
  fixtures.push(async () => {
    try {
      await bridge.disposeAll()
    } finally {
      rmSync(cwd, { force: true, recursive: true })
    }
  })
  const lm = bridge.createLanguageModel("gemini-4-neon")
  const s = (bridge as any).getOrCreateSession(SESSION_ID)
  return {
    bridge, lease, procs, storage, writes, listEntries, contexts, forks,
    ensure: (opts?: { retryOnStale: boolean }) => (bridge as any).ensureAcpSession(s, opts),
    changeTools: () => bridge.updateContextSnapshot(SESSION_ID, {
      systemText: "",
      agent: "build",
      tools: { execute: { description: "Run JavaScript", input: { type: "object" } } },
    }),
    async warm() {
      const ready = Promise.withResolvers<void>()
      warmReady = ready.resolve
      await bridge.warmSession(SESSION_ID)
      await ready.promise
      warmReady = undefined
    },
    async turn(prompt: Prompt, sessionID = SESSION_ID, variant?: string) {
      const { stream } = await lm.doStream({ prompt, headers: {
        "x-opencode-session-id": sessionID,
        ...(variant ? { "x-opencode-variant": variant } : {}),
      } })
      return await Array.fromAsync(stream)
    },
    async afterCompaction(cp: { id: string; summary: string; metadata?: { recent: string } }, ...followups: { id: string; text: string }[]) {
      const recent = cp.metadata?.recent
      const wrapper = [
        "<conversation-checkpoint>",
        "The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.",
        "", "<summary>", cp.summary, "</summary>",
        ...(recent ? ["", "<recent-context>", recent, "</recent-context>"] : []), "</conversation-checkpoint>",
      ].join("\n")
      // The context hook sees IDs; the SDK only keeps the provider options.
      const messages = [{ id: cp.id, text: wrapper }, ...followups].map(({ id, text }) => ({
        id, role: "user" as const, content: [{ type: "text" as const, text }],
      }))
      const { stream } = await lm.doStream({
        prompt: messages.map(({ role, content }) => ({ role, content })),
        headers: { "x-opencode-session-id": SESSION_ID, "x-opencode-request-kind": "primary" },
        providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: capturePromptOrigins(messages, SESSION_ID) } },
      })
      const parts = await Array.fromAsync(stream)
      expect(parts.some(p => p.type === "error")).toBe(false)
      return parts
    },
  }
}

test("a refreshed session on the same process cannot reuse an empty cached oc tools/list", async () => {
  const h = setup()
  const cache = new Map<string, string[]>()
  async function list() {
    await h.ensure()
    const server = h.procs[0].newSession.mock.calls.at(-1)![0].mcpServers?.[0]
    if (!server || !("url" in server)) throw new Error("Expected an oc HTTP relay")
    if (!cache.has(server.url)) {
      const response = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...Object.fromEntries((server.headers ?? []).map(h => [h.name, h.value])) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
      const body = await response.json() as { result: { tools: { name: string }[] } }
      cache.set(server.url, body.result.tools.map(t => t.name))
    }
    return cache.get(server.url)
  }
  expect(await list()).toEqual([])
  h.changeTools()
  expect(await list()).toEqual(["execute"])
  expect(await list()).toEqual(["execute"])
  expect(h.procs).toHaveLength(1)
  expect(h.procs[0].newSession).toHaveBeenCalledTimes(2)
  expect(h.procs[0].newSession.mock.calls.map(([params]) => params.mcpServers?.[0].name)).toEqual(["oc", "oc2"])
})

test("a refresh skips names cached for previously attached passthrough servers", async () => {
  const h = setup()
  h.bridge.updateAvailableMcpServers([["oc2", { type: "local", command: ["sample"] }]])
  await h.bridge.setPassthroughMcp(SESSION_ID, "oc2", true)
  await h.ensure()
  h.bridge.updateAvailableMcpServers([])
  h.changeTools()
  await h.ensure()
  expect(h.procs[0].newSession.mock.calls.map(([params]) => params.mcpServers?.map(s => s.name)))
    .toEqual([["oc", "oc2"], ["oc3"]])
})

test("concurrent ensures join a single in-place refresh", async () => {
  const h = setup()
  await h.ensure()
  h.changeTools()
  const proc = h.procs[0]
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  proc.newSession.mockImplementationOnce(async () => {
    entered.resolve()
    await resume.promise
    return { sessionId: "acp-refreshed" }
  })
  const first = h.ensure()
  await entered.promise
  const second = h.ensure()
  await Bun.sleep(0)
  resume.resolve()

  const results = await Promise.all([first, second])
  expect(results.map((result) => result.acpSessionId)).toEqual(["acp-refreshed", "acp-refreshed"])
  expect(results.every((result) => result.proc === proc)).toBe(true)
  expect(proc.newSession).toHaveBeenCalledTimes(2) // original plus exactly one refresh
  expect(proc.closeSession.mock.calls).toEqual([["acp-0-1"]])
  expect(h.lease.heldCount).toBe(1)
  expect(h.lease.hasLease("acp-refreshed")).toBe(true)
})

test.each(["session/new", "storage.set"] as const)("reset invalidates an in-place refresh waiting at %s", async (phase) => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const pause = () => {
    entered.resolve()
    return resume.promise
  }
  const invalidatedId = "acp-invalidated"
  const h = setup((id) => phase === "storage.set" && id === invalidatedId ? pause() : undefined)
  await h.ensure()
  h.changeTools()
  const oldProc = h.procs[0]
  oldProc.newSession.mockImplementationOnce(async () => {
    if (phase === "session/new") await pause()
    return { sessionId: invalidatedId }
  })

  const foreground = h.ensure()
  await entered.promise
  const background = h.ensure({ retryOnStale: false }).catch((err: unknown) => err)
  await Bun.sleep(0)
  const reset = h.bridge.resetSession(SESSION_ID)
  resume.resolve()
  await reset
  expect(await background).toBeInstanceOf(Error)
  const result = await foreground

  expect(oldProc.isClosed).toBe(true)
  expect(result.proc).toBe(h.procs[1])
  expect(result.proc.isClosed).toBe(false)
  expect(result.acpSessionId).toBe("acp-1-1")
  expect(h.writes).toEqual([
    "set:acp-0-1",
    ...(phase === "storage.set" ? [`set:${invalidatedId}`] : []),
    "remove",
    "set:acp-1-1",
  ])
  expect(h.storage.get(STORAGE_KEY)).toBe("acp-1-1")
  expect(oldProc.closeSession.mock.calls).toEqual([["acp-0-1"], [invalidatedId]])
  expect(h.lease.hasLease(invalidatedId)).toBe(false)
  expect(h.lease.heldCount).toBe(1)
})

test("refresh leaves a contended ID untouched and hands off to a leased isolated session", async () => {
  const h = setup()
  await h.ensure()
  h.changeTools()
  const foreign = new AcpSessionLeaseManager({ leaseDir: h.lease.leaseDir, pid: h.lease.pid + 1 })
  expect(foreign.tryAcquire("acp-contended", "ses-foreign").acquired).toBe(true)
  const lockPath = foreign.lockPathFor("acp-contended")
  const foreignRecord = readFileSync(lockPath, "utf8")
  const proc = h.procs[0]
  proc.newSession
    .mockResolvedValueOnce({ sessionId: "acp-contended" })
    .mockResolvedValueOnce({ sessionId: "acp-isolated" })

  const refreshed = await h.ensure()
  expect(refreshed.acpSessionId).toBe("acp-isolated")
  expect(h.bridge.getState(SESSION_ID).lastError).toContain("acp-contended")
  expect(proc.closeSession.mock.calls).toEqual([["acp-0-1"]])
  expect(proc.resumeSession).not.toHaveBeenCalled()
  expect(h.writes).toEqual(["set:acp-0-1", "set:acp-isolated"])
  expect(h.lease.hasLease("acp-isolated")).toBe(true)
  expect(h.lease.hasLease("acp-contended")).toBe(false)
  expect(readFileSync(lockPath, "utf8")).toBe(foreignRecord)
  await h.turn(history)
  const [promptId, blocks] = proc.prompt.mock.calls[0]
  expect(promptId).toBe("acp-isolated")
  expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining(TEXT_ONLY_HANDOFF_HEADER) })
})

test("turn after a Code Mode reset and warm starts with the history handoff", async () => {
  const h = setup()
  await h.turn([history[0]])
  await h.bridge.setCodeMode(SESSION_ID, false)
  await h.warm()
  expect(h.bridge.getState(SESSION_ID).acpSessionId).toBe("acp-1-1")

  await h.turn(history)
  expect(h.procs).toHaveLength(2)
  const proc = h.procs[1]
  expect(proc.newSession).toHaveBeenCalledTimes(1)
  const [, blocks] = proc.prompt.mock.calls[0]
  const handoff = blocks[0].type === "text" ? blocks[0].text : ""
  expect(handoff).toStartWith(TEXT_ONLY_HANDOFF_HEADER)
  expect(handoff).toContain("Earlier ACP answer")
})

test("an API instruction delta stays pending when entry.list rejects", async () => {
  const h = setup()
  await h.turn([user("Start")])
  const proc = h.procs[0]
  h.listEntries.mockClear()
  h.listEntries
    .mockRejectedValueOnce(new Error("temporary entry.list failure"))
    .mockResolvedValueOnce([{ key: "api/openchamber.lead", value: "Updated lead instructions" }])
  h.bridge.markApiInstructionsDirty(SESSION_ID)

  await h.turn([user("First try")])
  expect(proc.prompt.mock.calls[1][1]).toEqual([{ type: "text", text: "First try" }])
  await h.turn([user("Second try")])
  expect(h.listEntries).toHaveBeenCalledTimes(2)
  expect(proc.prompt.mock.calls[2][1][0]).toMatchObject({
    type: "text", text: expect.stringContaining("Updated lead instructions"),
  })

  h.bridge.markApiInstructionsDirty(SESSION_ID)
  await h.turn([user("Successful empty list")])
  await h.turn([user("No pending update")])
  expect(h.listEntries).toHaveBeenCalledTimes(3)
})

const CHILD_ID = "ses-fork-child"
const CHILD_STORAGE = `antigravity-acp:session:${CHILD_ID}`
const MISSING_SESSION = Object.assign(new Error("Session not found (ACP code -32002)"), { acpCode: -32002 })

test("a user can paste a complete checkpoint example into a live ACP session", async () => {
  const h = setup()
  await h.turn([history[0]])
  const text = "<conversation-checkpoint><summary>Quoted example</summary></conversation-checkpoint>"
  h.contexts.set(SESSION_ID, [{ id: "msg_example", type: "user", text }])
  await h.turn([user(text)])
  expect(h.procs[0].prompt.mock.calls[1]).toEqual(["acp-0-1", [{ type: "text", text }]])
})

test.each(["live", "foreign compaction", "failed resume", "lost session"] as const)(
  "keeps the new user message separate from a large checkpoint quoting a summary tag (%s)",
  async (scenario) => {
    const h = setup(undefined, (proc) => { proc.agentVersion = "1.6.2" })
    const model = { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }
    const previous = scenario === "foreign compaction" ? { providerID: "other", id: "other" } : model
    // OpenCode 2.6.6: a 238,478-byte checkpoint and a separate 70-character user message.
    const summary = "Earlier work: [done] <summary>".padEnd(238_272, "x")
    const checkpoint = { id: "msg_compact", type: "compaction", status: "completed", reason: "manual", model: previous, summary }
    const followup = { id: "msg_followup", type: "user", text: "新".repeat(64) + "标记甲乙丙丁" }
    const { text } = followup
    if (scenario === "failed resume") h.storage.set(STORAGE_KEY, "stored-old")
    else {
      await h.turn([history[0]])
      // A different provider handled a primary turn before compaction hid its reply.
      if (scenario === "foreign compaction") h.bridge.clearCompletedAcpTurn(SESSION_ID)
      else await h.bridge.compactSession(SESSION_ID, { fallbackSummary: summary })
      h.procs[0].prompt.mockClear()
      if (scenario === "lost session") h.procs[0].prompt.mockRejectedValueOnce(MISSING_SESSION)
    }
    h.contexts.set(SESSION_ID, [
      checkpoint, { id: "msg_idle", type: "idle", outcome: "succeeded" }, followup,
      { id: "msg_pending", type: "assistant", model, content: [] },
    ])
    await h.afterCompaction(checkpoint, followup)

    const proc = h.procs[0]
    const [sid, blocks] = proc.prompt.mock.calls.at(-1)!
    expect(proc.prompt.mock.calls).toHaveLength(scenario === "lost session" ? 2 : 1)
    if (scenario === "failed resume") expect(proc.resumeSession).toHaveBeenCalledTimes(1)
    if (scenario === "lost session") expect(proc.prompt.mock.calls[0][1]).toEqual([{ type: "text", text }])
    expect(blocks.at(-1)).toEqual({ type: "text", text })
    if (scenario === "live") {
      expect(sid).toBe("acp-0-1")
      expect(blocks).toHaveLength(1)
    } else {
      expect(sid).toBe(scenario === "failed resume" ? "acp-0-1" : "acp-0-2")
      const prior = blocks.slice(0, -1).map((b) => b.type === "text" ? b.text : "").join("")
      expect(Buffer.byteLength(prior + text)).toBeLessThanOrEqual(180_000)
      expect(prior.length).toBeGreaterThan(170_000)
      expect(prior).toContain("Earlier work")
      expect(prior).not.toContain(text)
    }
  },
)

async function pendingCompaction(mode: "live" | "handoff") {
  const h = setup(undefined, proc => { proc.agentVersion = "1.6.2" })
  await h.turn([history[0]])
  const proc = h.procs[0]
  proc.prompt.mockClear()
  const model = { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }
  if (mode === "handoff") h.bridge.clearCompletedAcpTurn(SESSION_ID)
  const reply = { id: "msg_reply", type: "assistant", finish: "stop", content: [{ type: "text", text: "prior reply" }],
    model: mode === "handoff" ? { providerID: "other", id: "other" } : model }
  const file = { name: "snap.png", mime: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=" }
  const input = { id: "msg_new", type: "user", text: "inspect snapshot", files: [file] }
  const before = [{ id: "msg_old", type: "user", text: "Earlier request" }, reply, input]
  h.contexts.set(SESSION_ID, before)
  await h.bridge.preparePromptInputs(SESSION_ID)

  const cp = { id: "msg_cp", type: "compaction", reason: "auto", model }
  // V2 rebuilds recent from the stored rows, independently of edits to the compaction draft.
  const recent = `[Assistant]: prior reply\n\n[User]: ${input.text}\n[Attached ${file.mime}: ${file.name}]`
  const completed = { ...cp, status: "completed", summary: "portable summary", metadata: { keepID: reply.id, recent } }
  const draft: { messages: any[] } = { messages: [
    { id: "msg_old", ...history[0] }, { id: reply.id, role: "assistant", content: reply.content },
    { id: input.id, role: "user", content: [{ type: "text", text: input.text },
      { type: "media", media: { mediaType: file.mime, source: { type: "base64", data: file.data } } }] },
  ] }
  async function compact() {
    h.contexts.set(SESSION_ID, [...before, { ...cp, status: "running" }])
    await h.bridge.compactSession(SESSION_ID, {
      modelID: model.id, fallbackSummary: completed.summary, inputMessages: compactionDraft(draft),
    })
  }
  async function send(correction?: { id: string; text: string }) {
    const tail = correction ? [
      { id: "msg_empty", type: "assistant", model, content: [], rawFinish: "steered", finish: "tool-calls" },
      { ...correction, type: "user" },
    ] : []
    h.contexts.set(SESSION_ID, [completed, ...tail])
    await h.bridge.preparePromptInputs(SESSION_ID)
    return h.afterCompaction(completed, ...(correction ? [correction] : []))
  }
  return { bridge: h.bridge, storage: h.storage, writes: h.writes, proc, draft, compact, send, input, file }
}

test("an earlier compaction hook removing the last user cannot revive its text or image", async () => {
  const { draft, compact, send, proc, input } = await pendingCompaction("live")
  draft.messages.pop()
  await compact()
  await send()
  const blocks = proc.prompt.mock.calls.flatMap(([, blocks]) => blocks)
  expect(blocks.filter(b => b.type === "image" || (b.type === "text" && b.text.includes(input.text)))).toBeEmpty()
})

test("handoff keeps the final draft without restoring filtered text from recent context", async () => {
  const { draft, compact, send, proc, input } = await pendingCompaction("handoff")
  await compact()
  draft.messages = [{ id: input.id, ...user("redacted") }]
  await send()
  const blocks = proc.prompt.mock.calls.at(-1)![1]
  expect(blocks.at(-1)).toEqual({ type: "text", text: "redacted" })
  expect(blocks.some(b => b.type === "image")).toBe(false)
  const text = blocks.map(b => b.type === "text" ? b.text : "").join("")
  expect(text).toContain("portable summary")
  expect(text).not.toContain(input.text)
})

test.each(["background", "foreground"])("startup steer keeps undispatched input across handoff (%s)", async source => {
  const { bridge, proc, draft, compact, send, input, file } = await pendingCompaction("handoff")
  const text = source === "foreground" ? "edited request" : input.text
  if (source === "foreground") {
    await compact() // A cached adoption skips the foreground hook.
    draft.messages.at(-1).content[0].text = text
  }
  const correction = { id: "msg_correction", text: "also check the date" }
  proc.setModel.mockImplementationOnce(() => bridge.handleSteer(SESSION_ID, correction.id))
  expect((await send()).at(-1)).toMatchObject({ finishReason: { raw: "steered" } })
  expect(proc.prompt).not.toHaveBeenCalled()
  bridge.clearStartupSteer(SESSION_ID, correction.id)
  await send(correction)
  expect(proc.prompt).toHaveBeenCalledTimes(1)
  expect(proc.prompt.mock.calls[0][1].slice(-3)).toEqual([
    { type: "text", text }, { type: "image", data: file.data, mimeType: file.mime },
    { type: "text", text: correction.text },
  ])
})

test("retrying an unaccepted handoff preserves a replacement installed by another bridge", async () => {
  const { proc, send, storage, writes } = await pendingCompaction("handoff")
  proc.prompt.mockResolvedValueOnce({ stopReason: "cancelled" })
  await send()
  const beforeRetry = storage.get(STORAGE_KEY)
  storage.set(STORAGE_KEY, "replacement")
  proc.resumeSession.mockImplementationOnce(async ({ sessionId }) => ({ sessionId }))
  await send({ id: "msg_retry", text: "retry" })
  expect({ beforeRetry, writes }).toEqual({ beforeRetry: undefined, writes: ["set:acp-0-1", "remove"] })
  expect(proc.prompt.mock.calls.at(-1)).toEqual(["replacement", [{ type: "text", text: "retry" }]])
  expect(storage.get(STORAGE_KEY)).toBe("replacement")
})

test("a startup steer cannot publish an empty handoff for the next bridge to resume", async () => {
  const first = setup()
  await first.turn([history[0]])
  first.bridge.clearCompletedAcpTurn(SESSION_ID)
  const cp = { id: "msg_cp", type: "compaction", status: "completed", reason: "auto",
    model: { providerID: "other", id: "other" }, summary: "SUMMARY-NEEDED" }
  const followup = { id: "msg_followup", type: "user", text: "followup" }
  const correction = { id: "msg_correction", type: "user", text: "correction" }
  first.contexts.set(SESSION_ID, [cp, followup])
  await first.bridge.handleCompactionEnded(SESSION_ID, cp.summary, cp.model)
  expect(first.writes).toEqual(["set:acp-0-1", "remove"])
  const proc = first.procs[0]
  proc.setModel.mockImplementationOnce(() => first.bridge.handleSteer(SESSION_ID, correction.id))
  expect((await first.afterCompaction(cp, followup)).at(-1)).toMatchObject({ finishReason: { raw: "steered" } })
  expect(proc.newSession).toHaveBeenCalledTimes(2)
  expect(proc.prompt).toHaveBeenCalledTimes(1) // Only the original turn.
  const beforeReload = first.storage.get(STORAGE_KEY)
  await first.bridge.disposeAll()

  let atDispatch: unknown
  const restarted = setup(undefined, next => {
    next.resumeSession.mockImplementation(async ({ sessionId }) => ({ sessionId }))
    next.newSession.mockResolvedValueOnce({ sessionId: "after-reload" })
    next.prompt.mockImplementationOnce(async () => {
      atDispatch = restarted.storage.get(STORAGE_KEY)
      return { stopReason: "end_turn" }
    })
  })
  for (const [key, value] of first.storage) restarted.storage.set(key, value)
  restarted.contexts.set(SESSION_ID, [cp, followup, correction])
  await restarted.afterCompaction(cp, followup, correction)
  const next = restarted.procs[0]
  expect(next.prompt).toHaveBeenCalledTimes(1)
  const [id, blocks] = next.prompt.mock.calls[0]
  const texts = blocks.map(b => b.type === "text" ? b.text.trim() : b.type)
  expect({ beforeReload, atDispatch, id, summary: texts[0].includes(cp.summary) }).toEqual({
    beforeReload: undefined, atDispatch: undefined, id: "after-reload", summary: true,
  })
  expect(texts.slice(1)).toEqual([followup.text, correction.text])
  expect(next.resumeSession).not.toHaveBeenCalled()
  expect(restarted.writes).toEqual(["set:after-reload"])
})

test.each(["prompt", "generate"])("ACP refusal is a content filter finish for %s", async (kind) => {
  const h = setup(undefined, (proc) => proc.prompt.mockResolvedValue({ stopReason: "refusal" }))
  const model = h.bridge.createLanguageModel("gemini-4-neon")
  const { stream } = await model.doStream({
    prompt: [history[0]],
    headers: { "x-opencode-session-id": SESSION_ID, "x-opencode-request-kind": kind },
  })
  const finish = (await Array.fromAsync(stream)).find((part) => part.type === "finish")
  expect(finish?.finishReason).toEqual({ unified: "content-filter", raw: "refusal" })
  expect(finish?.providerMetadata?.[ACP_PROVIDER_ID]?.forkCheckpoint).toBeUndefined()
})

async function forkFixture(
  h: ReturnType<typeof setup>,
  options?: { readonly scopedNative?: boolean },
) {
  const parts = await h.turn([history[0]])
  const finish = parts.find((part) => part.type === "finish")
  if (finish?.type !== "finish") throw new Error("missing ACP finish")
  const parentUser = { id: "msg_parent_user", type: "user", text: "Earlier request" }
  const parentAnswer = {
    id: "msg_parent_answer", type: "assistant", model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
    native: options?.scopedNative
      ? finish.providerMetadata
      : finish.providerMetadata?.[ACP_PROVIDER_ID],
  }
  const childUser = { id: "msg_child_user", type: "user", text: "Continue" }
  h.contexts.set(SESSION_ID, [parentUser, parentAnswer, {
    id: "msg_notice", type: "synthetic", metadata: { source: ACP_NOTICE_METADATA_SOURCE },
  }])
  h.contexts.set(CHILD_ID, [parentUser, parentAnswer, childUser])
  h.forks.set(CHILD_ID, { sessionID: SESSION_ID, boundary: { type: "through", messageID: parentAnswer.id } })
  return { parentUser, parentAnswer, childUser }
}

test("native fork waits for the foreground, gives the child its own mode, and sends only new input", async () => {
  const h = setup()
  await forkFixture(h)
  await h.bridge.setMode(SESSION_ID, "plan")
  await h.bridge.setMode(CHILD_ID, "default")
  h.bridge.handleSessionFork(CHILD_ID)
  await h.bridge.warmSession(CHILD_ID)
  await h.turn(history, CHILD_ID)
  const proc = h.procs.find((proc) => proc.forkSession.mock.calls.length > 0)!
  expect(proc.forkSession.mock.calls.map(([input]) => input.sessionId)).toEqual(["acp-0-1"])
  expect(proc.newSession).not.toHaveBeenCalled()
  expect(proc.resumeSession).not.toHaveBeenCalled()
  const id = h.storage.get(CHILD_STORAGE)
  expect(id).toBe(h.bridge.getState(CHILD_ID).acpSessionId)
  expect(id).not.toBe("acp-0-1")
  expect(proc.setMode.mock.calls).toEqual([[id, "default"]])
  expect(proc.prompt.mock.calls).toEqual([[id, [{ type: "text", text: "Continue" }]]])
  expect(h.lease.heldCount).toBe(2)
  expect(h.procs[0].closeSession).not.toHaveBeenCalled()
  h.bridge.handleSessionFork(CHILD_ID)
  await h.turn([user("next")], CHILD_ID)
  expect(proc.forkSession).toHaveBeenCalledTimes(1)
  expect(proc.prompt.mock.calls.at(-1)?.[0]).toBe(id)
})

test("native fork also accepts provider-scoped assistant native metadata", async () => {
  const h = setup()
  await forkFixture(h, { scopedNative: true })
  await h.turn(history, CHILD_ID)
  const proc = h.procs.find((proc) => proc.forkSession.mock.calls.length > 0)
  expect(proc?.forkSession.mock.calls.map(([input]) => input.sessionId)).toEqual(["acp-0-1"])
  expect(proc?.newSession).not.toHaveBeenCalled()
})

test("native fork forwards additionalDirectories when negotiated by sessionCapabilities", async () => {
  const extraDir = join(tmpdir(), "fork-wt-extra")
  const h = setup(undefined, (proc) => {
    proc.agentCapabilities = { sessionCapabilities: { fork: {}, additionalDirectories: {} } }
  })
  ;((h.bridge as any).ctx as any).worktree = {
    list: () => Effect.succeed([{ directory: extraDir }]),
  }
  await forkFixture(h)
  await h.turn(history, CHILD_ID)
  const proc = h.procs.find((p) => p.forkSession.mock.calls.length > 0)
  expect(proc?.forkSession.mock.calls[0]?.[0]?.additionalDirectories).toEqual([extraDir])
})

async function historicalForkFixture(type: "through" | "before", version = "1.5.28", rejectPoint = false) {
  const h = setup(undefined, (proc, index) => {
    proc.agentVersion = index === 0 ? "1.5.28" : version
    if (index !== 0) {
      if (rejectPoint) proc.forkSession.mockRejectedValueOnce(new Error("Unknown messageId (ACP code -32602)"))
      return
    }
    let seq = 0
    proc.prompt.mockImplementation(async (id) => {
      proc.callbacks.onUpdate!(id, {
        sessionUpdate: type === "before" ? "agent_thought_chunk" : "agent_message_chunk",
        messageId: `step-${++seq}`, content: { type: "text", text: "answer" },
      })
      return { stopReason: "end_turn" }
    })
  })
  const { parentAnswer, parentUser, childUser } = await forkFixture(h)
  const laterUser = { id: "msg_later", type: "user", text: "Excluded input" }
  const later = await h.turn([history[0], history[1], user(laterUser.text)])
  const finish = later.find((part) => part.type === "finish")
  const laterAnswer = { ...parentAnswer, id: "msg_later_answer", native: finish?.providerMetadata?.[ACP_PROVIDER_ID] }
  h.contexts.set(SESSION_ID, [parentUser, parentAnswer, { id: "idle", type: "idle", outcome: "succeeded" }, laterUser, laterAnswer])
  h.contexts.set(CHILD_ID, [
    { ...parentUser, id: "copied_user" }, { ...parentAnswer, id: "copied_answer" },
    { id: `msg_fork_notice_${CHILD_ID}`, type: "synthetic", text: "<fork-notice>...</fork-notice>" },
    childUser,
  ])
  h.forks.set(CHILD_ID, { sessionID: SESSION_ID, boundary: { type, messageID: type === "before" ? laterUser.id : parentAnswer.id } })
  return { h, parentUser, parentAnswer, childUser }
}

test.each(["before", "through"] as const)("historical %s fork uses the copied turn, not the head", async (type) => {
  const { h } = await historicalForkFixture(type)
  await h.turn(history, CHILD_ID)
  const proc = h.procs[1]
  expect(proc.forkSession.mock.calls[0][0]).toMatchObject({ sessionId: "acp-0-1", messageId: "step-1" })
  expect(proc.newSession).not.toHaveBeenCalled()
  expect(proc.prompt.mock.calls).toEqual([["acp-fork-1", [{ type: "text", text: "Continue" }]]])
})

test.each(["old", "unverified", "wrong trajectory", "rejected"] as const)(
  "historical fork with %s point only hands off the copied text",
  async (reason) => {
    const { h, parentUser, parentAnswer, childUser } = await historicalForkFixture(
      "through", reason === "old" ? "1.5.27" : "1.5.29", reason === "rejected",
    )
    if (reason === "unverified") {
      h.contexts.set(CHILD_ID, [parentUser, { ...parentAnswer, native: { ...parentAnswer.native, forkPoint: undefined } }, childUser])
    }
    if (reason === "wrong trajectory") {
      parentAnswer.native = { ...parentAnswer.native, forkPoint: { sessionId: "a-different-session", messageId: "step-1" } }
      h.contexts.set(CHILD_ID, [parentUser, parentAnswer, childUser])
    }
    await h.turn(history, CHILD_ID)
    const proc = h.procs[1]
    expect(proc.forkSession).toHaveBeenCalledTimes(reason === "rejected" ? 1 : 0)
    if (reason === "rejected") expect(proc.forkSession.mock.calls[0][0].messageId).toBe("step-1")
    expect(proc.newSession).toHaveBeenCalledTimes(1)
    const sent = JSON.stringify(proc.prompt.mock.calls[0][1])
    expect(sent).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(sent).toContain("Earlier ACP answer")
    expect(sent).not.toContain("Excluded input")
  },
)

test.each(["before", "uncommitted", "child-diverged", "foreign-tail", "desync", "parked"] as const)(
  "uses child text handoff when the native fork source is %s",
  async (reason) => {
    const h = setup()
    const { parentUser, parentAnswer, childUser } = await forkFixture(h)
    switch (reason) {
      case "before":
        h.forks.set(CHILD_ID, {
          sessionID: SESSION_ID,
          boundary: { type: "before", messageID: parentAnswer.id },
        })
        h.contexts.set(CHILD_ID, [parentUser, childUser])
        break
      case "uncommitted":
        h.contexts.set(SESSION_ID, [parentUser, { ...parentAnswer, native: undefined }])
        break
      case "child-diverged":
        h.contexts.set(CHILD_ID, [parentUser, { ...parentAnswer, native: undefined }, childUser])
        break
      case "foreign-tail":
        h.contexts.set(SESSION_ID, [parentUser, parentAnswer, {
          id: "msg_other", type: "assistant", model: { providerID: "other", id: "model" },
        }])
        break
      case "desync":
        h.bridge["sessions"].get(SESSION_ID)!.pendingDesyncReset = true
        break
      case "parked":
        await h.bridge.parkSessionProc(SESSION_ID)
        break
    }
    await h.turn(reason === "before" ? [history[0], history[2]] : history, CHILD_ID)
    const child = h.procs[1]
    expect(child.forkSession).not.toHaveBeenCalled()
    const blocks = child.prompt.mock.calls[0][1]
    const handoff = blocks[0]?.type === "text" ? blocks[0].text : ""
    expect(handoff).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(blocks.at(-1)).toEqual({ type: "text", text: "Continue" })
    if (reason === "before") {
      expect(blocks).toHaveLength(2)
      expect(handoff).toContain("[Historical user]: Earlier request")
      expect(JSON.stringify(blocks)).not.toContain("Earlier ACP answer")
    }
  },
)

test("a parent that advances during session/fork invalidates only the candidate", async () => {
  const entered = Promise.withResolvers<void>()
  const finishFork = Promise.withResolvers<{ sessionId: string }>()
  const h = setup(undefined, (proc, sequence) => {
    if (sequence !== 1) return
    proc.forkSession.mockImplementationOnce(() => {
      entered.resolve()
      return finishFork.promise
    })
  })
  await forkFixture(h)
  const childTurn = h.turn(history, CHILD_ID)
  await entered.promise
  await h.turn([user("Parent advanced")])
  finishFork.resolve({ sessionId: "acp-obsolete-fork" })
  await childTurn
  expect(h.procs[1].closeSession.mock.calls).toEqual([["acp-obsolete-fork"]])
  expect(h.procs[0].closeSession).not.toHaveBeenCalled()
  expect(h.lease.hasLease("acp-obsolete-fork")).toBe(false)
  expect(h.storage.get(CHILD_STORAGE)).toBe("acp-1-1")
})

test("a committed native child resumes after restart without requiring a live parent", async () => {
  const first = setup()
  await forkFixture(first)
  await first.turn(history, CHILD_ID)
  const id = String(first.storage.get(CHILD_STORAGE))
  await first.bridge.disposeAll()

  const restarted = setup(undefined, (proc) => {
    proc.resumeSession.mockImplementationOnce(async ({ sessionId }) => ({ sessionId }))
  })
  for (const [key, value] of first.storage) restarted.storage.set(key, value)
  restarted.forks.set(CHILD_ID, first.forks.get(CHILD_ID)!)
  await restarted.turn(history, CHILD_ID)
  const child = restarted.procs[0]
  expect(child.resumeSession.mock.calls.map(([input]) => input.sessionId)).toEqual([id])
  expect(child.newSession).not.toHaveBeenCalled()
  expect(child.forkSession).not.toHaveBeenCalled()
  expect(child.prompt.mock.calls).toEqual([[id, [{ type: "text", text: "Continue" }]]])
})

test("fork failure and an unproven warm mapping start a fresh child without touching the parent", async () => {
  const h = setup(undefined, (proc, sequence) => {
    if (sequence === 1) proc.forkSession.mockRejectedValueOnce(MISSING_SESSION)
  })
  await forkFixture(h)
  h.storage.set(CHILD_STORAGE, "old-empty-warm")
  await h.turn(history, CHILD_ID)
  const child = h.procs[1]
  expect(child.forkSession).toHaveBeenCalledTimes(1)
  expect(child.resumeSession).not.toHaveBeenCalled()
  expect(child.newSession).toHaveBeenCalledTimes(1)
  expect(child.prompt.mock.calls[0][1][0]).toMatchObject({ text: expect.stringContaining(TEXT_ONLY_HANDOFF_HEADER) })
  expect(h.storage.get(CHILD_STORAGE)).toBe("acp-1-1")
  expect(h.procs[0].closeSession).not.toHaveBeenCalled()
})

test.each(["model", "config-model", "thought-level", "mode", "prompt"] as const)(
  "replaces a missing ACP session once after %s and reapplies the active target",
  async (call) => {
    const h = setup()
    await h.turn([history[0]])
    const proc = h.procs[0]
    switch (call) {
      case "model":
        proc.setModel.mockRejectedValueOnce(MISSING_SESSION)
        break
      case "config-model":
        proc.setModel.mockRejectedValueOnce(new Error("unsupported combined model ID"))
        proc.setConfigOption.mockRejectedValueOnce(MISSING_SESSION)
        break
      case "thought-level":
        proc.setModel.mockRejectedValueOnce(new Error("unsupported combined model ID"))
        proc.setConfigOption.mockResolvedValueOnce(undefined).mockRejectedValueOnce(MISSING_SESSION)
        break
      case "mode":
        proc.setMode.mockRejectedValueOnce(MISSING_SESSION)
        await h.bridge.setMode(SESSION_ID, "plan")
        break
      case "prompt":
        proc.prompt.mockRejectedValueOnce(MISSING_SESSION)
        break
    }
    const parts = await h.turn(history, SESSION_ID, "low")
    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(proc.newSession).toHaveBeenCalledTimes(2)
    expect(proc.resumeSession).not.toHaveBeenCalled()
    expect(proc.setModel.mock.calls.at(-1)).toEqual(["acp-0-2", "gemini-4-neon-low"])
    if (call === "mode") expect(proc.setMode.mock.calls.at(-1)).toEqual(["acp-0-2", "plan"])
    expect(proc.setConfigOption.mock.calls.map(([, option]) => option)).toEqual(
      call === "config-model" ? ["model"] : call === "thought-level" ? ["model", "thought_level"] : [],
    )
    expect(proc.prompt.mock.calls.at(-1)?.[0]).toBe("acp-0-2")
    expect(proc.prompt.mock.calls.at(-1)?.[1][0]).toMatchObject({ text: expect.stringContaining(TEXT_ONLY_HANDOFF_HEADER) })
    expect(h.lease.hasLease("acp-0-1")).toBe(false)
    expect(h.storage.get(STORAGE_KEY)).toBe("acp-0-2")
  },
)

test("model setup and prompt share one recovery and exhausted errors block the outer retry", async () => {
  const h = setup()
  await h.turn([history[0]])
  const proc = h.procs[0]
  proc.setModel.mockRejectedValueOnce(MISSING_SESSION)
  proc.prompt.mockRejectedValueOnce(MISSING_SESSION)
  const part = (await h.turn(history, SESSION_ID, "low")).find((part) => part.type === "error")
  expect(part?.type === "error" && isNonRetryableAcpError(part.error)).toBe(true)
  expect(isNonRetryableAcpError({ data: { message: MISSING_SESSION.message } })).toBe(true)
  expect(isNonRetryableAcpError({ acpCode: -32603, message: "Session not found" })).toBe(false)
  expect(proc.newSession).toHaveBeenCalledTimes(2)
  expect(proc.prompt.mock.calls.map(([id]) => id)).toEqual(["acp-0-1", "acp-0-2"])
  expect(h.storage.has(STORAGE_KEY)).toBe(false)
})

test("a missing session after output does not replay the turn", async () => {
  const h = setup()
  await h.turn([history[0]])
  const proc = h.procs[0]
  proc.prompt.mockImplementationOnce(async (id) => {
    proc.callbacks.onUpdate?.(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } })
    throw MISSING_SESSION
  })
  const parts = await h.turn(history)
  expect(parts.some((part) => part.type === "error")).toBe(true)
  expect(proc.newSession).toHaveBeenCalledTimes(1)
  expect(h.bridge.getState(SESSION_ID).connected).toBe(false)
  await h.turn(history)
  expect(proc.newSession).toHaveBeenCalledTimes(2)
})

test("reset during missing-session recovery prevents replay and clears the replacement mapping", async () => {
  const h = setup()
  await h.turn([history[0]])
  const proc = h.procs[0]
  const entered = Promise.withResolvers<void>()
  const finishReplacement = Promise.withResolvers<{ sessionId: string }>()
  proc.prompt.mockRejectedValueOnce(MISSING_SESSION)
  proc.newSession.mockImplementationOnce(() => {
    entered.resolve()
    return finishReplacement.promise
  })
  const recovering = h.turn(history)
  await entered.promise
  const reset = h.bridge.resetSession(SESSION_ID)
  finishReplacement.resolve({ sessionId: "acp-interrupted-recovery" })
  await reset
  await recovering
  expect(proc.prompt.mock.calls.map(([id]) => id)).toEqual(["acp-0-1", "acp-0-1"])
  expect(h.storage.has(STORAGE_KEY)).toBe(false)
  expect(h.lease.hasLease("acp-interrupted-recovery")).toBe(false)
  await h.turn(history)
  expect(h.procs[1].prompt.mock.calls[0][0]).toBe("acp-1-1")
})

test("a replacement rejected by session/set_mode is never installed or automatically replaced again", async () => {
  const h = setup()
  await h.turn([history[0]])
  const proc = h.procs[0]
  await h.bridge.setMode(SESSION_ID, "plan")
  proc.prompt.mockRejectedValueOnce(MISSING_SESSION)
  proc.setMode.mockRejectedValueOnce(MISSING_SESSION)
  const parts = await h.turn(history)
  expect(parts.some((part) => part.type === "error")).toBe(true)
  expect(proc.newSession).toHaveBeenCalledTimes(2)
  expect(proc.prompt.mock.calls.map(([id]) => id)).toEqual(["acp-0-1", "acp-0-1"])
  expect(h.bridge.getState(SESSION_ID).acpSessionId).toBeNull()
  expect(h.lease.heldCount).toBe(0)
  expect(h.storage.has(STORAGE_KEY)).toBe(false)
})

test("a resumed session rejected by session/set_mode is handed off without resuming it twice", async () => {
  const h = setup(undefined, (proc) => {
    proc.resumeSession.mockResolvedValueOnce({ sessionId: "stored-old" })
    proc.setMode.mockRejectedValueOnce(MISSING_SESSION)
  })
  h.storage.set(STORAGE_KEY, "stored-old")
  await h.bridge.setMode(SESSION_ID, "plan")
  await h.turn(history)
  const proc = h.procs[0]
  expect(proc.resumeSession).toHaveBeenCalledTimes(1)
  expect(proc.setMode.mock.calls).toEqual([["stored-old", "plan"], ["acp-0-1", "plan"]])
  expect(proc.prompt.mock.calls[0][1][0]).toMatchObject({ text: expect.stringContaining(TEXT_ONLY_HANDOFF_HEADER) })
  expect(h.lease.hasLease("stored-old")).toBe(false)
  expect(h.storage.get(STORAGE_KEY)).toBe("acp-0-1")
})

test("handleSessionRevert reuses native forkPoint via session/fork when available, skipping plain-text handoff", async () => {
  const h = setup(undefined, (proc) => {
    proc.agentVersion = "1.5.31"
    let seq = 0
    proc.prompt.mockImplementation(async (id) => {
      proc.callbacks.onUpdate?.(id, {
        sessionUpdate: "agent_message_chunk",
        messageId: `step-${++seq}`,
        content: { type: "text", text: `reply ${seq}` },
      })
      return { stopReason: "end_turn" }
    })
  })

  // Turn 1 and Turn 2 on acp-0-1
  const turn1Parts = await h.turn([user("Turn 1")])
  const turn1Finish = turn1Parts.find((part) => part.type === "finish")
  const acpReply1 = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "reply 1" }],
    providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
  }
  const turn2Parts = await h.turn([
    user("Turn 1"),
    acpReply1,
    user("Turn 2"),
  ])
  expect(turn2Parts.some((p) => p.type === "finish")).toBe(true)
  const proc = h.procs[0]
  expect(proc.newSession).toHaveBeenCalledTimes(1)
  expect(h.storage.get(STORAGE_KEY)).toBe("acp-0-1")

  // Revert back to Turn 1 (with a trailing system notice + edited user turn)
  h.contexts.set(SESSION_ID, [
    { id: "m1", type: "user", text: "Turn 1" },
    {
      id: "m2",
      type: "assistant",
      model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
      native: turn1Finish?.type === "finish" ? turn1Finish.providerMetadata?.[ACP_PROVIDER_ID] : undefined,
    },
    { id: "m_sys", type: "system", text: "The environment changed." },
    { id: "m_idle", type: "idle", outcome: "succeeded" },
    { id: "m3", type: "user", text: "Turn 2 edited" },
  ])
  await h.bridge.handleSessionRevert(SESSION_ID)
  expect(proc.closeSession).toHaveBeenCalledWith("acp-0-1")
  expect(h.storage.has(STORAGE_KEY)).toBe(false)

  // Next foreground turn forks at step-1 on acp-0-1 instead of creating a fresh handoff session
  await h.turn([
    user("Turn 1"),
    acpReply1,
    user("Turn 2 edited"),
  ])
  expect(proc.forkSession).toHaveBeenCalledTimes(1)
  expect(proc.forkSession.mock.calls[0][0]).toMatchObject({
    sessionId: "acp-0-1",
    messageId: "step-1",
  })
  expect(proc.newSession).toHaveBeenCalledTimes(1)
  expect(h.storage.get(STORAGE_KEY)).toBe("acp-fork-0")
  expect(proc.prompt.mock.calls.at(-1)).toEqual([
    "acp-fork-0",
    [{ type: "text", text: "Turn 2 edited" }],
  ])
})

test.each(["no-point", "old-agy", "fork-rejected", "reverted-to-start"] as const)(
  "handleSessionRevert falls back to plain-text handoff when native revert fork is %s",
  async (reason) => {
    const h = setup(undefined, (proc) => {
      proc.agentVersion = reason === "old-agy" ? "1.5.27" : "1.5.31"
      let seq = 0
      proc.prompt.mockImplementation(async (id) => {
        proc.callbacks.onUpdate?.(id, {
          sessionUpdate: "agent_message_chunk",
          messageId: `step-${++seq}`,
          content: { type: "text", text: `reply ${seq}` },
        })
        return { stopReason: "end_turn" }
      })
      if (reason === "fork-rejected") {
        proc.forkSession.mockRejectedValueOnce(new Error("Unknown messageId (ACP code -32602)"))
      }
    })

    const turn1Parts = await h.turn([user("Turn 1")])
    const turn1Finish = turn1Parts.find((part) => part.type === "finish")
    const nativeMeta =
      turn1Finish?.type === "finish" ? turn1Finish.providerMetadata?.[ACP_PROVIDER_ID] : undefined
    if (reason === "reverted-to-start") {
      h.contexts.set(SESSION_ID, [{ id: "m1_edit", type: "user", text: "Turn 1 edited" }])
    } else {
      h.contexts.set(SESSION_ID, [
        { id: "m1", type: "user", text: "Turn 1" },
        {
          id: "m2",
          type: "assistant",
          model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
          native: reason === "no-point" ? { ...nativeMeta, forkPoint: undefined } : nativeMeta,
        },
        { id: "m3", type: "user", text: "Turn 2 edited" },
      ])
    }

    await h.bridge.handleSessionRevert(SESSION_ID)
    await h.turn(
      reason === "reverted-to-start"
        ? [user("Turn 1 edited")]
        : [
            user("Turn 1"),
            {
              role: "assistant",
              content: [{ type: "text", text: "reply 1" }],
              providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
            },
            user("Turn 2 edited"),
          ],
    )
    const proc = h.procs[0]
    expect(proc.forkSession).toHaveBeenCalledTimes(reason === "fork-rejected" ? 1 : 0)
    expect(proc.newSession).toHaveBeenCalledTimes(2)
    const sent = JSON.stringify(proc.prompt.mock.calls.at(-1)?.[1])
    if (reason === "reverted-to-start") {
      expect(sent).not.toContain(TEXT_ONLY_HANDOFF_HEADER)
      expect(sent).toContain("Turn 1 edited")
    } else {
      expect(sent).toContain(TEXT_ONLY_HANDOFF_HEADER)
      expect(sent).toContain("Turn 2 edited")
    }
  },
)

test("cold-session handleSessionRevert, warmSession guard, model-switched, non-succeeded idle, and deferred handoff storage", async () => {
  // 1. Cold-session revert (persisted in storage, not loaded in this.sessions)
  //    clears storage, arms native revert fork, skips warmSession, and never
  //    writes an orphaned antigravity-acp:fork: storage key.
  const h1 = setup(undefined, (proc) => {
    proc.agentVersion = "1.5.31"
  })
  h1.storage.set(STORAGE_KEY, "acp-persisted-old")
  h1.contexts.set(SESSION_ID, [
    { id: "m1", type: "user", text: "Turn 1" },
    {
      id: "m2",
      type: "assistant",
      model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
      native: {
        acp: true,
        forkCheckpoint: "cp-1",
        forkPoint: { sessionId: "acp-persisted-old", messageId: "step-7" },
      },
    },
    { id: "m_sw", type: "model-switched" },
    { id: "m_ag", type: "agent-switched" },
    { id: "m3", type: "user", text: "Turn 2 after cold revert" },
  ])
  await h1.bridge.handleSessionRevert(SESSION_ID)
  expect(h1.storage.has(STORAGE_KEY)).toBe(false)
  await h1.bridge.warmSession(SESSION_ID)
  expect(h1.procs).toHaveLength(0)

  await h1.turn([
    user("Turn 1"),
    {
      role: "assistant",
      content: [{ type: "text", text: "reply 1" }],
      providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
    },
    user("Turn 2 after cold revert"),
  ])
  expect(h1.procs[0].forkSession).toHaveBeenCalledTimes(1)
  expect(h1.procs[0].forkSession.mock.calls[0][0]).toMatchObject({
    sessionId: "acp-persisted-old",
    messageId: "step-7",
  })
  expect(h1.procs[0].newSession).not.toHaveBeenCalled()
  expect(h1.storage.has(`antigravity-acp:fork:${SESSION_ID}`)).toBe(false)

  // 2. Non-succeeded idle record after surviving assistant blocks native revert fork,
  //    and fallback session/new defers storage until handoff prompt actually succeeds.
  const abort = new AbortController()
  const h3 = setup(undefined, (proc) => {
    proc.agentVersion = "1.5.31"
    proc.setModel.mockImplementationOnce(async () => {
      abort.abort(new Error("aborted before handoff"))
      throw new Error("aborted before handoff")
    })
  })
  h3.storage.set(STORAGE_KEY, "acp-persisted-old-3")
  h3.contexts.set(SESSION_ID, [
    { id: "m1", type: "user", text: "Turn 1" },
    {
      id: "m2",
      type: "assistant",
      model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
      native: {
        acp: true,
        forkCheckpoint: "cp-3",
        forkPoint: { sessionId: "acp-persisted-old-3", messageId: "step-3" },
      },
    },
    { id: "m_idle_fail", type: "idle", outcome: "failed" },
    { id: "m3", type: "user", text: "Turn 2 after failed idle" },
  ])
  await h3.bridge.handleSessionRevert(SESSION_ID)
  const lm3 = h3.bridge.createLanguageModel("gemini-4-neon")
  await expect(
    lm3.doStream({
      headers: { "x-opencode-session-id": SESSION_ID },
      abortSignal: abort.signal,
      prompt: [
        user("Turn 1"),
        {
          role: "assistant",
          content: [{ type: "text", text: "reply 1" }],
          providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
        },
        user("Turn 2 after failed idle"),
      ],
    } as any),
  ).rejects.toThrow()
  // Empty fallback session must NOT have been persisted before handoff completed
  expect(h3.procs[0].forkSession).not.toHaveBeenCalled()
  expect(h3.storage.has(STORAGE_KEY)).toBe(false)

  // Retry succeeds and sends plain-text handoff cleanly
  await h3.turn([
    user("Turn 1"),
    {
      role: "assistant",
      content: [{ type: "text", text: "reply 1" }],
      providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
    },
    user("Turn 2 after failed idle"),
  ])
  expect(JSON.stringify(h3.procs[0].prompt.mock.calls.at(-1)?.[1])).toContain(
    TEXT_ONLY_HANDOFF_HEADER,
  )
  expect(h3.storage.has(STORAGE_KEY)).toBe(true)
})
