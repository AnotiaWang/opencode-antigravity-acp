import { afterEach, expect, mock, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import type { AcpContentBlock, AcpProcess } from "../src/acp-client.js"
import { AcpSessionLeaseManager } from "../src/acp-session-lease.js"
import { resolvePluginConfig } from "../src/config.js"
import { ACP_PROVIDER_ID, TEXT_ONLY_HANDOFF_HEADER } from "../src/history-sanitizer.js"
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

function fakeProc(seq: number) {
  let nextSession = 0
  return {
    isClosed: false,
    supportsSystemPromptAppend: () => true,
    initialize: async () => {},
    authenticate: async () => {},
    newSession: mock(async () => ({ sessionId: `acp-${seq}-${++nextSession}` })),
    resumeSession: mock(async () => {
      throw new Error("no session to resume")
    }),
    closeSession: mock(async (_id: string) => {}),
    setModel: async () => {},
    setMode: async () => {},
    setConfigOption: async () => {},
    prompt: mock(async (_id: string, _blocks: readonly AcpContentBlock[]) => ({ stopReason: "end_turn" })),
    async dispose() {
      this.isClosed = true
    },
  }
}

const fixtures: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of fixtures.splice(0)) await cleanup()
})

function setup(beforeStorageSet?: (id: string) => Promise<void> | undefined) {
  const cwd = mkdtempSync(join(tmpdir(), "acp-session-lifecycle-"))
  const lease = new AcpSessionLeaseManager({ leaseDir: join(cwd, "leases"), isPidAlive: () => true })
  const procs: ReturnType<typeof fakeProc>[] = []
  const storage = new Map<string, unknown>()
  const writes: string[] = []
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
      get: () => Effect.succeed({ location: { directory: cwd } }),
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
    readUsageDbDelta: () => undefined,
    createProc: () => {
      const proc = fakeProc(procs.length)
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
    bridge, lease, procs, storage, writes, listEntries,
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
    async turn(prompt: Prompt) {
      const { stream } = await lm.doStream({ prompt, headers: { "x-opencode-session-id": SESSION_ID } })
      for await (const _ of stream) {}
    },
  }
}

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
