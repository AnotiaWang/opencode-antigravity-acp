import { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deferred, waitFor } from "./_helpers/async.js"
import { createFakeProc, type FakeProc, type FakeProcOverrides } from "./_helpers/fake-proc.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"
import { encodeCheckpointPayload } from "./_helpers/protobuf.js"
import { readAllParts } from "./_helpers/stream.js"
import {
  MIN_AGY_NATIVE_COMPACT_VERSION,
  extractAcpAgentVersion,
  isAgyVersionAtLeast,
  type AcpPromptResult,
} from "../src/acp-client.js"
import {
  decodeAgyCheckpointSummary,
  readAgyCheckpointStepBaseline,
  readAgyLatestCheckpointSummary,
} from "../src/agy-usage-db.js"
import { resolvePluginConfig } from "../src/config.js"
import { coversCompactionDraft } from "../src/checkpoint-reuse.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { capturePromptOrigins, compactionDraft } from "../src/prompt-input.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const sid = "ses-compaction"
const storageKey = `antigravity-acp:session:${sid}`
const model = { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }
const otherModel = { providerID: "another-provider", id: "other" }
const ok = { stopReason: "end_turn" }
const suppressed = { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }
const user = (text: string, id = "msg_user") => ({ id, role: "user", content: [{ type: "text", text }] })
const reply = { id: "msg_assistant", role: "assistant", content: [{ type: "text", text: "done" }] }
const transcript = [user("task"), reply]
const history = [
  { id: "msg_user", type: "user", text: "task" },
  { id: reply.id, type: "assistant", model, content: reply.content, finish: "stop",
    tokens: { input: 20, output: 10, reasoning: 5, cache: { read: 50, write: 0 } } },
]
const running = (id = "msg_compact", reason = "auto") => ({ type: "compaction", id, status: "running", reason })
const completed = (summary = "portable", id = "msg_compact", source = model) => ({
  ...running(id), status: "completed", summary, model: source,
})
const checkpoint = (summary = "portable", id = "msg_compact") => user(
  `<conversation-checkpoint>\n<summary>${summary}</summary>\n</conversation-checkpoint>`, id,
)
const result = (id: string, value: string) => ({ role: "tool", content: [
  { type: "tool-result", id, name: "execute", result: { type: "text", value } },
] })
const textOf = (blocks: readonly any[]) => blocks.map((b) => b.text ?? "").join("")
const sessions: SessionBridgeManager[] = []

afterEach(async () => {
  for (const bridge of sessions.splice(0)) await bridge.disposeAll()
  resetSharedCatalogForTests()
})

/** A real bridge with shared MCP/ACP fixtures. Host history and native
 * checkpoints advance independently, just as they do across the two APIs. */
function fixture(overrides: FakeProcOverrides = {}, mock = createMockCtx()) {
  const state = {
    context: [] as any[],
    checkpoint: -1 as number | undefined,
    writeCheckpoint: true,
    readAfter: [] as number[],
    native: "native summary",
  }
  mock.ctx.session.context = () => Effect.succeed(state.context)
  let proc!: FakeProc
  let emitText: (text: string) => void
  let step = 0
  const measurements: AcpPromptResult["usage"][] = []
  const bridge = new SessionBridgeManager(mock.ctx, "/tmp", undefined, {
    pluginConfig: resolvePluginConfig({ contextLimit: "500k" }, {}),
    discoverModels: async () => [],
    discoverAgyMcps: () => [],
    readPreamble: () => undefined,
    readUsageDbBaseline: () => step,
    readUsageDbDeltaWithCursor: (_sid, cursor) => {
      const usage = measurements[step - 1]
      if (usage && step > (cursor ?? 0)) return { usage, maxIdx: step }
    },
    readCheckpointStepBaseline: () => state.checkpoint,
    readLatestCheckpointSummary: (_sid, baseline) => {
      state.readAfter.push(baseline!)
      return state.native
    },
    createProc: (opts) => {
      proc = createFakeProc({
        opts, agentVersion: "1.5.31", ...overrides,
        onPrompt: async (id, blocks, options) => {
          const compact = textOf(blocks) === "/compact"
          const cancellations = proc.cancelCalls.length
          if (compact) {
            opts.onUpdate?.(id, { sessionUpdate: "usage_update", used: 490_000, size: 500_000 })
            opts.onUpdate?.(id, { sessionUpdate: "session_info_update", title: "compact title" })
          } else {
            emitText = text => opts.onUpdate?.(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
            emitText("ok")
          }
          const response = await (overrides.onPrompt?.(id, blocks, options) ?? ok)
          if (compact && response.stopReason === "end_turn" && proc.cancelCalls.length === cancellations &&
            state.writeCheckpoint && state.checkpoint !== undefined) {
            state.checkpoint++
          }
          return response
        },
      })
      return proc
    },
  })
  sessions.push(bridge)
  const lm = bridge.createLanguageModel(model.id)
  const send = async (...messages: any[]) => {
    const origins = capturePromptOrigins(messages, sid, bridge.needsHistoryOrigins(sid))
    // The SDK drops user IDs and translates tool results after the context hook.
    const prompt = messages.map(({ role, content }) => role === "tool" ? {
      role, content: content.map((p: any) => ({ type: p.type, toolCallId: p.id, toolName: p.name, output: p.result })),
    } : { role, content })
    const { stream } = await lm.doStream({
      headers: { "x-opencode-session-id": sid }, prompt,
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityAcpInput: origins } },
    })
    const parts = await readAllParts(stream)
    return { calls: parts.filter((p) => p.type === "tool-call"), finish: parts.find((p) => p.type === "finish"), parts }
  }
  const compact = (inputMessages: readonly unknown[] = transcript, extra = {}) => bridge.compactSession(sid, {
    modelID: model.id, fallbackSummary: "portable", inputMessages, ...extra,
  })
  const adopt = async (message = completed()) => {
    state.context = [message]
    await bridge.handleCompactionEnded(sid, message.summary, message.model)
  }
  return {
    ...mock, bridge, state, send, compact, adopt,
    emitText: (text: string) => emitText(text),
    get proc() { return proc },
    get session() { return bridge["sessions"].get(sid)! },
    async warm() {
      await bridge.warmSession(sid)
      await waitFor(() => !!this.session?.acpSessionId && !this.session.startLock)
    },
    prompts: () => proc.promptCalls.map((call) => textOf(call.blocks)),
    measure(used: number, outputTokens = 100, thoughtTokens = 30) {
      measurements.push({ inputTokens: 2_000, cachedReadTokens: used - 2_000, outputTokens, thoughtTokens })
      step++
    },
    enableRelay() {
      bridge.updateContextSnapshot(sid, { systemText: "", agent: "build", tools: {
        execute: { description: "Run", input: { type: "object" } },
      } })
    },
    relay: (code = "run") => bridge["handleIncomingMcpCall"](sid, "execute", { code }, new AbortController().signal),
  }
}

describe("native command and checkpoint compatibility", () => {
  test("version fallback gates /compact at 1.3.5, including prefixed versions and both initialize shapes", () => {
    for (const version of [undefined, "", "dev", "0.9.0", "1.2.99", "1.3.4"]) {
      expect(isAgyVersionAtLeast(version, MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(false)
    }
    for (const version of ["1.3.5", "v1.5.23", "1.5.23-rc.1", "2.0.0"]) {
      expect(isAgyVersionAtLeast(version, MIN_AGY_NATIVE_COMPACT_VERSION)).toBe(true)
    }
    expect(extractAcpAgentVersion({ agentInfo: { version: "1.5.23" } })).toBe("1.5.23")
    expect(extractAcpAgentVersion({ agent_info: { version: " 1.3.5 " } })).toBe("1.3.5")
    expect(extractAcpAgentVersion({ agentInfo: {} })).toBeUndefined()
    expect(extractAcpAgentVersion(null)).toBeUndefined()
  })

  test("reads only a checkpoint newer than a known baseline, including shifted protobuf fields", () => {
    const conversationsDir = mkdtempSync(join(tmpdir(), "agy-compact-db-"))
    const id = "5d34f4e6-f1e1-47d4-b945-6aae47d5a618"
    const db = new Database(join(conversationsDir, `${id}.db`))
    const read = (after?: number) => readAgyLatestCheckpointSummary(id, after, { conversationsDir })
    try {
      db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)")
      db.run("INSERT INTO steps VALUES (1,14,?)", [new Uint8Array([1, 2, 3])])
      expect(readAgyCheckpointStepBaseline(id, { conversationsDir })).toBe(-1)
      expect(read(-1)).toBeUndefined()
      const text = "[done] <summary> with a literal </summary> example and a final point."
      db.run("INSERT INTO steps VALUES (3,23,?)", [encodeCheckpointPayload(`<summary>\n${text}\n</summary>`)])
      expect(readAgyCheckpointStepBaseline(id, { conversationsDir })).toBe(3)
      expect(read(-1)).toBe(text)
      expect(read(3)).toBeUndefined()
      expect(read()).toBeUndefined()
      const shifted = encodeCheckpointPayload("<summary>Shifted summary</summary>", 42, 9)
      db.run("INSERT INTO steps VALUES (7,23,?)", [shifted])
      expect(decodeAgyCheckpointSummary(shifted)).toBe("Shifted summary")
      expect(read(3)).toBe("Shifted summary")
      db.run("ALTER TABLE steps ADD COLUMN status INTEGER DEFAULT 3")
      db.run("ALTER TABLE steps ADD COLUMN error_details BLOB")
      db.run("INSERT INTO steps VALUES (8,23,?,5,NULL),(9,23,?,1,NULL),(10,23,?,3,?), (11,23,NULL,3,NULL)",
        [shifted, shifted, shifted, new Uint8Array([1])])
      expect(readAgyCheckpointStepBaseline(id, { conversationsDir })).toBe(7)
      expect(read(7)).toBeUndefined()
      db.run("UPDATE steps SET status=3 WHERE idx=9")
      expect(readAgyCheckpointStepBaseline(id, { conversationsDir })).toBe(9)
      expect(read(7)).toBe("Shifted summary")
    } finally {
      db.close()
      rmSync(conversationsDir, { recursive: true, force: true })
    }
  })

  test.each(["manual", "auto"])("idle %s compaction returns the native summary once, without usage/title noise", async (reason) => {
    const f = fixture({ availableCommands: [{ name: "/compact" }], onPrompt: (_id, blocks) => {
      if (textOf(blocks) === "task") f.measure(475_000)
      return ok
    } })
    expect((await f.compact()).compactedNative).toBe(false)
    expect(f.proc).toBeUndefined()
    await f.send(user("task"))
    expect(f.bridge.getState(sid).contextUsage?.used).toBe(475_000)
    f.state.context = [...history, running("msg_compact", reason)]
    const first = await f.compact(transcript, { hasUnseenNonAcpHistory: true })
    expect(first).toEqual({ summary: "native summary", compactedNative: true })
    expect(f.state.readAfter).toEqual([-1])
    expect(f.bridge.getState(sid).contextUsage).toBeNull()
    expect(f.titleUpdates).not.toContain("compact title")
    await f.compact()
    await f.adopt(completed(first.summary))
    await f.send(checkpoint(first.summary), user("next"))
    await f.adopt(completed(first.summary))
    expect(f.prompts()).toEqual(["task", "/compact", "next"])
    f.state.context = [...history, running("msg_another", reason)]
    expect((await f.compact()).compactedNative).toBe(true)
    expect(f.state.readAfter).toEqual([-1, 0])
  })

  test("parked owner resumes for manual compaction but a fresh replacement receives no command", async () => {
    for (const failResume of [false, true]) {
      const f = fixture({ failResume })
      f.store.set(storageKey, "persisted")
      f.state.context = [...history, running("msg_compact", "manual")]
      const out = await f.compact()
      expect(f.proc.resumeSessionCalls).toHaveLength(1)
      expect(out.compactedNative).toBe(!failResume)
      expect(f.prompts()).toEqual(failResume ? [] : ["/compact"])
      if (failResume) {
        expect(f.store.get(storageKey)).not.toBe("acp-sess-1")
        await f.adopt()
        await f.send(checkpoint(), user("next"))
        expect(f.prompts()[0]).toContain("portable")
        expect(f.prompts()[0]).toContain("next")
      }
      await f.bridge.disposeAll()
    }
  })

  test.each(["legacy", "command removed"])("%s: rotate only after adoption and hand off the actual history", async (kind) => {
    const f = fixture(kind === "legacy" ? { agentVersion: "1.3.4" } : { availableCommands: [{ name: "usage" }] })
    await f.send(user("task"))
    f.state.context = [...history, running()]
    expect((await f.compact()).compactedNative).toBe(false)
    expect(f.proc.closeSessionCalls).toEqual([])
    await f.adopt()
    await f.send(checkpoint(), user("next"))
    expect(f.proc.closeSessionCalls).toEqual(["acp-sess-1"])
    expect(f.proc.newSessionCalls).toHaveLength(2)
    expect(f.prompts()).not.toContain("/compact")
    expect(f.prompts()[1]).toContain("portable")
    expect(f.prompts()[1]).toContain("next")
  })
})

describe("host precomputation and checkpoint adoption", () => {
  test.each(["idle", "starting", "active"])("%s precompute omits a measured reasoning-only assistant; leave the trajectory intact", async (mode) => {
    const finish = deferred<AcpPromptResult>()
    const configuring = deferred()
    const f = fixture({
      onSetModel: () => {
        configuring.resolve()
        if (mode === "starting") return finish.promise
      },
      onPrompt: () => mode === "active" ? finish.promise : ok,
    })
    if (mode === "starting") f.store.set(storageKey, "persisted")
    const sent = f.send(user("task"))
    if (mode === "starting") await configuring.promise
    else if (mode === "active") await waitFor(() => !!f.session?.activeTurn)
    else await sent
    f.state.context = [history[0], { ...history[1], content: [{ type: "reasoning", text: "work" }],
      tokens: { input: 0, output: 0, reasoning: 15, cache: { read: 120, write: 0 } } }]
    try {
      expect((await f.compact([transcript[0]])).abortedBackground).toBe(true)
      expect((await f.compact([transcript[0]], { hasExistingResult: true })).abortedBackground).toBeUndefined()
      expect((await f.compact([transcript[0]], { adoptedSummary: "external" })).abortedBackground).toBeUndefined()
      expect(f.session.activeTurn?.suppressContextOverflowUsage).toBeFalsy()
      expect(f.session.pendingNativeCompact).toBeFalsy()
      expect(f.prompts()).toEqual(mode === "starting" ? [] : ["task"])
      expect(f.proc.cancelCalls).toEqual([])
    } finally {
      finish.resolve(ok)
      await sent
    }
    await f.send(user("next"))
    expect(f.prompts()).toEqual(["task", "next"])
    expect(f.proc.closeSessionCalls).toEqual([])
    expect(f.proc.newSessionCalls).toHaveLength(mode === "starting" ? 0 : 1)
    expect(f.proc.resumeSessionCalls).toHaveLength(mode === "starting" ? 1 : 0)
  })

  test("an incomplete foreground transcript or missing context cannot authorize interruption or /compact", async () => {
    const f = fixture()
    await f.send(user("task"))
    for (const context of [[], [...history, running()], [history[0], { ...history[1],
      tokens: { input: 0, output: 50, cache: { read: 0, write: 0 } } }],
      [history[0], { ...history[1], model: otherModel }]]) {
      f.state.context = context
      for (const input of [[transcript[0]], [{ role: "assistant", content: [] }], []]) {
        const res = await f.compact(input)
        expect(res.abortedBackground).toBeUndefined()
        expect(res.compactedNative).toBe(false)
      }
    }
    expect(f.prompts()).toEqual(["task"])
    expect(f.proc.cancelCalls).toEqual([])
  })

  test("a foreground request starting during the precompute read cannot adopt a local prefix", async () => {
    const f = fixture()
    await f.send(user("task"))
    const read = deferred<any[]>()
    const context = f.ctx.session.context
    f.ctx.session.context = () => Effect.promise(() => read.promise)
    const now = Date.now()
    const clock = spyOn(Date, "now").mockReturnValueOnce(now - 1)
    const pending = f.compact([transcript[0]], { fallbackSummary: "" })
    clock.mockRestore()
    f.ctx.session.context = context
    // OpenCode publishes Started before joining the outstanding summary fiber.
    const marker = { ...running(), time: { created: { epochMilliseconds: now } } }
    f.state.context = [...history, marker]
    read.resolve(f.state.context)
    expect(await pending).toEqual({ compactedNative: false, summary: "", abortedBackground: true })
    expect(f.prompts()).toEqual(["task"])
    expect(f.session.compaction?.prepared).toBeUndefined()
    expect((await f.compact([transcript[0]])).abortedBackground).toBeUndefined()
    const foreground = await f.compact()
    expect(foreground.summary).toBe("native summary")
    await f.adopt(completed(foreground.summary))
    await f.send(checkpoint(foreground.summary), user("next"))
    expect(f.prompts()).toEqual(["task", "/compact", "next"])
    expect(f.proc.cancelCalls).toEqual([])
  })

  test("a matching ended text cannot adopt an unreadable, running or failed checkpoint", async () => {
    const f = fixture({ agentVersion: "1.2.0" })
    await f.send(user("task"))
    f.state.context = [...history, running()]
    await f.compact()
    const context = f.ctx.session.context
    f.ctx.session.context = () => Effect.fail(new Error("context unavailable"))
    await f.bridge.handleCompactionEnded(sid, "portable")
    expect(f.session.pendingCompactHandoff).toBeFalsy()
    f.ctx.session.context = context
    for (const status of ["running", "failed"]) {
      f.state.context = [completed("portable", "msg_older"), { ...running(), status }]
      await f.bridge.handleCompactionEnded(sid, "portable")
      expect(f.session.pendingCompactHandoff).toBeFalsy()
      expect(f.session.pendingNativeCompact).toBeFalsy()
    }
    await f.adopt()
    await f.send(checkpoint(), user("next"))
    expect(f.proc.newSessionCalls).toHaveLength(2)
    expect(f.prompts()[1]).toContain("portable")
  })

  test("a held summary adopted later via event or primary consumes one reset per completed ID", async () => {
    const f = fixture()
    await f.send(user("task"))
    f.state.context = history
    await f.compact([transcript[0]], { adoptedSummary: "shared" })
    await f.send(user("intervening"))
    expect(f.prompts()).toEqual(["task", "intervening"])
    const first = completed("shared", "msg_one", otherModel)
    f.state.context = [first]
    await f.send(checkpoint("shared", first.id), user("next"))
    await f.adopt(first)
    await f.adopt(first)
    expect(f.proc.newSessionCalls).toHaveLength(1)
    expect(f.prompts()).toEqual(["task", "intervening", "/compact", "next"])
    await f.adopt(completed("shared", "msg_two"))
    await f.session.compactingPromise
    expect(f.prompts().filter((t) => t === "/compact")).toHaveLength(2)
  })

  test("a cold checkpoint and an unrelated ended event do not compact a resumed trajectory", async () => {
    const f = fixture()
    f.store.set(storageKey, "parked")
    f.state.context = [completed("prior"), { type: "user", id: "msg_user", text: "next" }]
    await f.send(checkpoint("prior"), user("next"))
    await f.bridge.handleCompactionEnded("another-session", "prior")
    await f.bridge.handleCompactionEnded(sid, "unrelated", otherModel)
    await f.send(checkpoint("prior"), user("again"))
    expect(f.proc.resumeSessionCalls).toHaveLength(1)
    expect(f.prompts()).toEqual(["next", "again"])
  })

  test("an unreadable window cannot restore the serialized transcript or erase a partial example", async () => {
    const f = fixture()
    f.ctx.session.context = () => Effect.fail(new Error("context unavailable"))
    const wrapper = checkpoint("visible summary", "")
    wrapper.content[0].text = wrapper.content[0].text.replace("</conversation-checkpoint>",
      "<recent-context>[Tool result]: hidden</recent-context></conversation-checkpoint>")
    const example = "<conversation-checkpoint> is the opening tag"
    const { summary } = await f.compact([wrapper, user(example), reply], { fallbackSummary: "" })
    expect(summary).toContain("visible summary")
    expect(summary).not.toContain("hidden")
    expect(summary).toContain(example)
  })

  test("a failed resume carries the complete summary and reply before a long new report", async () => {
    const f = fixture({ failResume: true })
    f.store.set(storageKey, "parked")
    const summary = `Original objective\n\n\n${"long history ".repeat(1900)}\nNext action`
    const report = user("new report " + "a".repeat(17_000), "job")
    const acpReply = { ...reply, content: [{ ...reply.content[0], providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] }
    f.state.context = [completed(summary), history[1], { type: "synthetic", id: "job" }]
    await f.send(checkpoint(summary), acpReply, report)
    expect(f.proc.resumeSessionCalls).toHaveLength(1)
    const [prior, current] = f.proc.promptCalls[0].blocks.map(b => b.type === "text" ? b.text : "")
    expect(prior.includes(summary)).toBe(true)
    expect(prior).toContain("[Historical assistant]: done")
    expect(prior).not.toContain("new report")
    expect(current.trim()).toBe(report.content[0].text)
    await f.send(checkpoint(summary), acpReply, report, acpReply, user("continue"))
    expect(f.prompts().slice(1)).toEqual(["continue"])
  })

  test("fallback and cold handoff retain user constraints and quotes through a burst of background reports", async () => {
    const f = fixture()
    const prior = "Previous objective " + "p".repeat(21_000) + " previous progress"
    const quote = user("quoted decision", "quote")
    const reports = Array.from({ length: 12 }, (_, i) => user(`result ${i}: ${"r".repeat(3600)} end ${i}`, `job${i}`))
    f.state.context = [completed(prior, "old"), history[0], { type: "synthetic", id: quote.id },
      { type: "user", id: "empty", text: "" }, ...reports.map(({ id }) => ({ id, type: "synthetic" })),
      history[1], { type: "user", id: "pending", text: "not delivered" }, running()]
    const draft = [checkpoint(prior, "old"), user("visible constraint"), quote, ...reports, reply, user("not delivered", "pending")]
    const { summary } = await f.compact(draft, { fallbackSummary: "" })
    expect(summary.includes("[User]\nvisible constraint")).toBe(true)
    expect(summary.length).toBeLessThanOrEqual(24_000)
    expect(summary.includes("[User]\nresult")).toBe(false)
    expect(summary.includes("[User]\nquoted decision")).toBe(false)
    expect(summary.includes("not delivered")).toBe(false)
    f.state.context = [completed(summary), history[1], { type: "user", id: "next", text: "follow up" }]
    await f.send(checkpoint(summary), reply, user("follow up", "next"))
    const text = f.prompts()[0]
    expect(text.includes(summary)).toBe(true)
    for (const marker of ["Previous objective", "previous progress", "visible constraint", "quoted decision", "result 11:", "end 11", "done"]) {
      expect({ marker, present: text.includes(marker) }).toEqual({ marker, present: true })
    }
    expect(text.includes("not delivered")).toBe(false)
    expect(text.match(/follow up/g)).toHaveLength(1)
  })

  test("cold history budgets reports separately from a checkpoint, a real user and a recent reply", async () => {
    const f = fixture()
    const summary = `Scope ${"s".repeat(20_000)} pending checks`
    const reports = Array.from({ length: 20 }, (_, i) => user(`report-${i} ${"🟢".repeat(3000)}`, `notice-${i}`))
    f.state.context = [completed(summary), history[0], history[1],
      ...reports.map(({ id }) => ({ id, type: "synthetic" })), { ...history[1], id: "latest" }]
    await f.send(checkpoint(summary), user("human decision"), reply, ...reports,
      { ...reply, id: "latest", content: [{ type: "text", text: "latest reply" }] }, user("now", "new"))
    const [prior, current] = f.proc.promptCalls[0].blocks.map(b => b.type === "text" ? b.text : "")
    expect(Buffer.byteLength(prior + current)).toBeLessThanOrEqual(180_000)
    expect(Buffer.byteLength(prior)).toBeGreaterThan(170_000)
    expect(prior.includes("Scope")).toBe(true)
    expect(prior.includes("pending checks")).toBe(true)
    expect(prior.includes("[Historical user]: human decision")).toBe(true)
    expect(prior.includes("[Historical user]: report-")).toBe(false)
    expect(prior.includes("report-19")).toBe(true)
    expect(prior.includes("latest reply")).toBe(true)
    expect(prior.isWellFormed()).toBe(true)
    expect(prior.includes("�")).toBe(false)
    expect(current).toBe("now")
  })

  test.each(["cold", "warm", "ended first", "steered", "answered", "override"])("foreign checkpoint and a switch back to ACP: %s", async mode => {
    const f = fixture()
    f.store.set(storageKey, "stale")
    f.state.context = [completed("new history", "msg_compact", otherModel)]
    if (mode !== "cold") await f.warm()
    if (mode === "ended first") await f.adopt(f.state.context[0])
    if (mode !== "override") f.state.context.push({ type: "model-switched", id: "msg_switch", model, previous: otherModel })
    if (mode === "answered") f.state.context.push(history[1])
    if (mode === "steered") f.state.context.push({ ...history[1], content: [], rawFinish: "steered" })
    f.state.context.push({ type: "user", id: "msg_user", text: "return" },
      { type: "assistant", id: "msg_pending", model, content: [] })
    await f.send(checkpoint("new history"), user("return"))
    await f.send(checkpoint("new history"), user("next"))
    const reuse = mode === "answered" || mode === "override"
    expect(f.proc.resumeSessionCalls).toHaveLength(mode === "cold" ? 0 : 1)
    expect(f.proc.newSessionCalls).toHaveLength(reuse ? 0 : 1)
    expect(f.prompts()).toEqual([reuse ? "return" : expect.stringContaining("new history"), "next"])
    expect(f.prompts()[0]).toContain("return")
  })

  test.each(["cold", "warm", "warming", "ended first"])("manual compaction after a foreign checkpoint switch cannot summarize the stale %s owner", async mode => {
    const f = fixture()
    f.store.set(storageKey, "stale")
    f.state.context = [completed("external", "msg_old", otherModel)]
    if (mode === "warm" || mode === "ended first") await f.warm()
    if (mode === "ended first") await f.adopt(f.state.context[0])
    f.state.context.push({ type: "model-switched", id: "msg_switch", model, previous: otherModel }, running("msg_compact", "manual"))
    const read = deferred<any[]>()
    const context = f.ctx.session.context
    if (mode === "warming") f.ctx.session.context = () => Effect.promise(() => read.promise)
    const request = f.compact([checkpoint("external", "msg_old")])
    if (mode === "warming") {
      await f.warm()
      f.ctx.session.context = context
      read.resolve(f.state.context)
    }
    expect(await request).toEqual({ summary: "portable", compactedNative: false })
    await f.adopt()
    await f.send(checkpoint(), user("return"))
    expect(f.prompts()).toEqual([expect.stringContaining("portable")])
    expect(f.prompts()[0]).toContain("return")
    expect(f.store.get(storageKey)).not.toBe("stale")
  })

  test("an older event read settling after primary adoption cannot rewind the observed ID", async () => {
    const f = fixture()
    await f.send(user("task"))
    const delayed = deferred<any[]>()
    const context = f.ctx.session.context
    f.ctx.session.context = () => Effect.promise(() => delayed.promise)
    const ended = f.bridge.handleCompactionEnded(sid, "same")
    f.ctx.session.context = context
    f.state.context = [completed("same", "msg_current")]
    await f.send(checkpoint("same", "msg_current"), user("next"))
    delayed.resolve([completed("same", "msg_old")])
    await ended
    await f.session.compactingPromise
    await f.send(checkpoint("same", "msg_current"), user("again"))
    expect(f.prompts()).toEqual(["task", "/compact", "next", "again"])
  })

  test("a promoted user folded into the foreground checkpoint is delivered once even with no retained tail", async () => {
    const f = fixture()
    await f.send(user("task"))
    const text = "Please keep the literal [done] <summary> in this request."
    f.state.context = [...history, { id: "msg_promoted", type: "user", text }, running()]
    const out = await f.compact([...transcript, user(text, "msg_promoted")])
    await f.adopt(completed(out.summary))
    await f.send(checkpoint(out.summary))
    await f.send(checkpoint(out.summary), user("next"))
    expect(f.prompts()).toEqual(["task", "/compact", text, "next"])
  })

  test.each(["filtered", "removed", "prefix", "direct"])("a promoted batch respects the foreground draft and external adoption: %s", async mode => {
    const f = fixture()
    await f.send(user("task"))
    f.state.context = [...history, { type: "user", id: "keep", text: "original" },
      { type: "user", id: "drop", text: "removed", files: [{ mime: "image/png", data: "YWJj" }] }]
    await f.bridge.preparePromptInputs(sid)
    if (mode !== "direct") {
      f.state.context.push(running())
      const draft = mode === "filtered" ? [...transcript, user("edited", "keep")] : mode === "removed" ? transcript : [transcript[0]]
      expect((await f.compact(draft)).compactedNative).toBe(false)
      expect(f.prompts()).toEqual(["task"])
    }
    await f.adopt()
    await f.send(checkpoint(), user("next", "next"))
    const blocks = f.proc.promptCalls.at(-1)!.blocks
    const expected = mode === "filtered" ? ["edited"] : mode === "removed" ? [] : ["original", "removed", "image"]
    expect(blocks.map(b => b.type === "text" ? b.text.trim() : b.type)).toEqual([...expected, "next"])
  })

  test("a parked adopted checkpoint waits for resume; native advancement while parked satisfies it", async () => {
    const f = fixture()
    await f.send(user("task"))
    expect(await f.bridge.parkSessionProc(sid)).toBe(true)
    await f.adopt()
    expect(f.session.pendingNativeCompact).toBe(f.proc.promptCalls[0].sessionId)
    expect(f.prompts()).toEqual(["task"])
    f.state.checkpoint = 25
    await f.send(checkpoint(), user("return"))
    expect(f.proc.resumeSessionCalls).toHaveLength(1)
    expect(f.prompts()).toEqual(["return"])
    expect(f.session.lastCheckpointStepIdx).toBe(25)
    expect(f.session.pendingNativeCompact).toBeFalsy()
  })

  test("actual foreign work before an ACP summary forces handoff even if no foreign assistant survives", async () => {
    const f = fixture()
    await f.send(user("task"))
    f.state.context = [...history, { ...history[1], id: "msg_foreign", model: otherModel }, running()]
    await f.compact([...transcript, { ...reply, id: "msg_foreign" }])
    expect(f.proc.closeSessionCalls).toEqual([])
    await f.adopt(completed("foreign work"))
    await f.send(checkpoint("foreign work"), user("return"))
    expect(f.proc.newSessionCalls).toHaveLength(2)
    expect(f.prompts()[1]).toContain("foreign work")
    expect(f.prompts()[1]).toContain("return")
    expect(f.prompts()).not.toContain("/compact")
  })

  test.each(["stale", "warm", "replaced"])("cold handoff after foreign work retires only the adopted owner before reload: %s", async mode => {
    const mock = createMockCtx({ initialStorage: { [storageKey]: "old-acp" } })
    const f = fixture({}, mock)
    f.state.context = [history[0], { ...history[1], model: otherModel }, running()]
    const summary = "foreign-work-marker"
    expect((await f.compact(transcript, { fallbackSummary: summary })).compactedNative).toBe(false)
    expect(f.proc).toBeUndefined()
    expect(f.store.get(storageKey)).toBe("old-acp")
    if (mode === "replaced") f.store.set(storageKey, "new-owner")
    const remove = mock.ctx.storage.remove
    mock.ctx.storage.remove = (key: string) => Effect.andThen(Effect.yieldNow, remove(key))
    await f.adopt(completed(summary))
    expect(f.store.get(storageKey)).toBe(mode === "replaced" ? "new-owner" : undefined)
    await f.bridge.disposeAll()
    const g = fixture({}, mock)
    g.state.context = f.state.context
    if (mode === "warm") {
      await g.warm()
      expect(g.store.has(storageKey)).toBe(false)
    }
    await g.send(checkpoint(summary), user("next-request-marker"))
    await g.send(checkpoint(summary), user("after"))
    if (mode === "replaced") {
      expect(g.proc.resumeSessionCalls.map(p => p.sessionId)).toEqual(["new-owner"])
      expect(g.prompts()).toEqual(["next-request-marker", "after"])
      expect(g.store.get(storageKey)).toBe("new-owner")
    } else {
      expect(g.proc.resumeSessionCalls.map(p => p.sessionId)).toEqual([])
      expect(g.proc.newSessionCalls).toHaveLength(1)
      expect(g.prompts()).toEqual([expect.stringContaining(summary), "after"])
      expect(g.prompts()[0].split(summary)).toHaveLength(2)
      expect(g.prompts()[0].split("next-request-marker")).toHaveLength(2)
      expect(g.store.get(storageKey)).toBe("acp-sess-1")
    }
  })

  test.each(["foreign", "ACP"])("adoption during warm resume only permits the owner of the %s history", async origin => {
    const entered = deferred()
    const release = deferred()
    const f = fixture({ onResumeSession: () => { entered.resolve(); return release.promise } })
    f.store.set(storageKey, "old-acp")
    const foreign = origin === "foreign"
    f.state.context = [history[0], { ...history[1], model: foreign ? otherModel : model }, running()]
    if (foreign) await f.compact()
    await f.bridge.warmSession(sid)
    await entered.promise
    const start = f.session.startLock!
    if (!foreign) expect((await f.compact()).deferred).toBe(true)
    await f.adopt()
    release.resolve()
    await Promise.allSettled([start])
    expect(f.store.get(storageKey)).toBe(foreign ? undefined : "old-acp")
    await f.send(checkpoint(), user("return"))
    expect(f.prompts()).toEqual(foreign ? [expect.stringContaining("portable")] : ["/compact", "return"])
    expect(f.prompts().at(-1)).toContain("return")
    expect(f.store.get(storageKey)).toBe(foreign ? "acp-sess-1" : "old-acp")
  })

  test.each(["park before", "park after", "live", "exit", "legacy"])("a retired owner cannot erase a newer mapping: %s", async when => {
    const f = fixture(when === "legacy" ? { agentVersion: "1.3.4" } : {})
    await f.send(user("task"))
    if (when !== "legacy") {
      f.state.context = [history[0], { ...history[1], model: otherModel }, running()]
      await f.compact()
    }
    if (when === "park before") expect(await f.bridge.parkSessionProc(sid)).toBe(true)
    f.store.set(storageKey, "new-owner")
    const set = spyOn(f.ctx.storage, "set")
    const remove = spyOn(f.ctx.storage, "remove")
    if (when === "legacy") f.state.context = [completed()] // primary discovers adoption
    else await f.adopt()
    if (when === "park after") expect(await f.bridge.parkSessionProc(sid)).toBe(true)
    if (when === "exit") f.bridge["handleProcExit"](f.session, f.proc, 1, null, "")
    expect(f.store.get(storageKey)).toBe("new-owner")
    await f.send(checkpoint(), user("return"))
    expect(f.proc.resumeSessionCalls.map(p => p.sessionId)).toEqual(["new-owner"])
    expect(f.prompts()).toEqual(when === "live" || when === "legacy" ? ["task", "return"] : ["return"])
    expect(remove).not.toHaveBeenCalledWith(storageKey)
    expect(set).not.toHaveBeenCalledWith(storageKey, expect.anything())
    expect(f.store.get(storageKey)).toBe("new-owner")
  })

  test("a known native checkpoint that landed first satisfies adoption without replaying an old summary", async () => {
    const f = fixture()
    await f.send(user("task"))
    f.state.checkpoint = 15
    f.state.context = [...history, running()]
    expect((await f.compact()).summary).toBe("portable")
    await f.adopt()
    await f.send(checkpoint(), user("next"))
    expect(f.prompts()).toEqual(["task", "next"])
    expect(f.state.readAfter).toEqual([])
    expect(f.session.lastCheckpointStepIdx).toBe(15)
  })
})

describe("continued ACP work across host checkpoints", () => {
  test("deferred reuse requires all original text and tool results in the draft", () => {
    const tool = { id: "call", name: "execute", input: { code: "run" } }
    const context = [history[0], { ...history[1], content: [...reply.content, { ...tool, type: "tool",
      state: { status: "completed", input: tool.input, content: user("output").content } }] }, running()] as any
    const assistant = { ...reply, content: [...reply.content, { ...tool, type: "tool-call" }] }
    const draft = [transcript[0], assistant, result(tool.id, "output")]
    expect(coversCompactionDraft(context, draft)).toBe(true)
    expect(coversCompactionDraft(context, draft.slice(1))).toBe(false)
    expect(coversCompactionDraft(context, draft.slice(0, 2))).toBe(false)
    expect(coversCompactionDraft(context, [user("redacted"), ...draft.slice(1)])).toBe(false)
    expect(coversCompactionDraft(context, [draft[0], assistant, result(tool.id, "redacted")])).toBe(false)
  })

  test.each(["handoff", "compact", "local", "edited", "filtered", "edited reply", "intervening user", "different turn", "changed step", "changed body", "external", "reset"])(
    "deferred native summary covers only the verified local checkpoint and finishing reply: %s", async mode => {
      const release = deferred<AcpPromptResult>()
      const f = fixture({ onPrompt: (_id, blocks) => textOf(blocks) === "task" ? release.promise : ok })
      const work = f.send(user("task"))
      await waitFor(() => !!f.proc?.promptCalls.length)
      f.state.context = [...history, running()]
      const draft = { messages: [...transcript] as any[] }
      const { summary } = await f.compact(compactionDraft(draft), { fallbackSummary: "" })
      expect(summary).toContain("[User]\ntask")
      if (mode === "filtered") draft.messages = [reply]
      const installed = mode === "external" ? "plugin replacement" : summary
      await f.adopt(completed(installed))
      expect(f.bridge.contextDiagnostics(sid)).toContain("Native compaction: pending")
      release.resolve(ok)
      const { finish } = await work
      await waitFor(() => f.state.checkpoint === 0 && !f.session.compactingPromise)
      if (mode === "handoff") {
        const diagnostics = f.bridge.contextDiagnostics(sid)
        expect(diagnostics).toContain("OpenCode summary: local")
        expect(diagnostics).toContain("Native checkpoint: #0 · verified")
        expect(diagnostics).toContain("linked to #0")
        expect(diagnostics).not.toMatch(/native summary|task|\[User\]/)
      }
      const native = finish.providerMetadata[ACP_PROVIDER_ID]
      expect(typeof native.forkCheckpoint).toBe("string")
      const tail = { ...reply, id: "final", content: [{ type: "text", text: "finishing reply",
        providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] }
      const stored = { ...history[1], id: tail.id, content: tail.content,
        native: mode === "different turn" ? { forkCheckpoint: "unrelated" } : native }
      f.state.context = [completed(installed), stored]
      if (mode === "compact" || mode === "local") {
        const extra = mode === "local" ? [user("newer request", "later"), { ...reply, id: "later-reply" }] : []
        if (extra.length) {
          f.state.context.push({ type: "user", id: "later", text: "newer request" }, { ...history[1], id: "later-reply", model: otherModel })
        }
        f.state.context.push(running("second", "manual"))
        const next = await f.compact([checkpoint(installed), tail, ...extra], { fallbackSummary: "" })
        expect(next.summary).toContain("native summary")
        expect(next.summary).not.toContain("finishing reply")
        if (extra.length) expect(next.summary).toContain("newer request")
        else expect(next.summary).toBe("native summary")
        expect(f.prompts()).toEqual(["task", "/compact"])
        return
      }
      if (mode === "reset") await f.bridge.resetSession(sid)
      else spyOn(f.proc, "prompt").mockRejectedValueOnce(Object.assign(new Error("Session not found"), { acpCode: -32002 }))
      if (mode === "changed step") f.state.checkpoint = 1
      if (mode === "changed body") f.state.native = "stale native body"
      if (mode === "intervening user") f.state.context.splice(1, 0, { type: "user", id: "other", text: "different input" })
      f.state.context.push({ type: "user", id: "follow", text: "follow up" })
      const visible = mode === "edited" ? "redacted" : installed
      const final = mode === "edited reply" ? { ...tail, content: [{ ...tail.content[0], text: "edited reply" }] } : tail
      await f.send(checkpoint(visible), final, user("follow up", "follow"))
      const sent = f.prompts().at(-1)!
      if (mode === "handoff") expect(f.prompts().slice(0, -1)).toEqual(["task", "/compact"])
      expect(sent.includes("native summary")).toBe(mode === "handoff")
      expect(sent).not.toContain("stale native body")
      expect(sent.includes("finishing reply")).toBe(mode !== "handoff" && mode !== "edited reply")
      if (mode === "edited reply") expect(sent).toContain("edited reply")
      if (mode !== "handoff") expect(sent).toContain(visible)
      expect(sent.match(/follow up/g)).toHaveLength(1)
      expect(f.bridge.contextDiagnostics(sid)).not.toMatch(/finishing reply|native summary|follow up|redacted/)
      expect(f.bridge.contextDiagnostics(sid)).toContain("0 trimmed")
    },
  )

  test("an oversized continuation still completes the tool batch without steering or cancelling", async () => {
    let resultText: string | undefined
    const f = fixture({ onPrompt: async () => {
      resultText = (await f.relay()).content[0].text
      return ok
    } })
    f.enableRelay()
    const call = (await f.send(user("task"))).calls[0]
    const end = await f.send(result(call.toolCallId, "returned"), user("大".repeat(64_000), "large"))
    expect(resultText).toBe("returned")
    expect(f.prompts()).toEqual(["task"])
    expect(f.proc.cancelCalls).toBeEmpty()
    expect(end.parts.some(p => p.type === "text-delta" && p.delta.includes("UTF-8"))).toBe(true)
    expect(f.bridge.contextDiagnostics(sid)).toContain("192000 bytes · blocked")
  })

  test.each(["native", "legacy"] as const)("a real steer after adoption delivers both tool response and steer cleanly (%s)", async mode => {
    const settled = deferred<AcpPromptResult>()
    const order: string[] = []
    const f = fixture({
      agentVersion: mode === "legacy" ? "1.4.9" : "1.5.31",
      onPrompt: async (_sid, blocks) => {
        const text = textOf(blocks)
        order.push(text)
        if (text !== "task") return ok
        const output = await f.relay()
        order.push(output.content[0].text)
        return settled.promise
      },
      onCancel: () => { order.push("cancel"); settled.resolve({ stopReason: "cancelled" }) },
    })
    f.enableRelay()
    const id = (await f.send(user("task"))).calls[0].toolCallId
    f.state.context = [...history, running()]
    await f.compact([...transcript, { role: "tool", content: [
      { type: "tool-result", id, result: { type: "text", value: "delivered" } },
    ] }])
    await f.adopt()
    expect(order).toEqual(["task"])
    f.state.context.push({ type: "user", id: "msg_steer", text: "steer" })
    await f.send(checkpoint(), user("steer", "msg_steer"))
    if (mode === "native") {
      // Pre-dispatch sends the follow-up prompt before releasing the held MCP
      // HTTP response so agy ingests both before launching the next step.
      expect(order).toEqual(["task", "steer", "delivered"])
      settled.resolve(ok)
      await waitFor(() => order.includes("/compact"))
      expect(order).toEqual(["task", "steer", "delivered", "/compact"])
    } else {
      expect(order).toEqual(["task", "delivered", "cancel", "/compact", "steer"])
    }
    expect(f.proc.newSessionCalls).toHaveLength(1)
  })

  test("foreground relay stays live, restores parallel results and waits for natural completion before compacting", async () => {
    const compacting = deferred()
    const release = deferred<AcpPromptResult>()
    const delivered: any[] = []
    const f = fixture({ onPrompt: async (_sid, blocks) => {
      if (textOf(blocks) === "/compact") {
        compacting.resolve()
        return release.promise
      }
      if (textOf(blocks) === "task") {
        f.measure(473_000)
        delivered.push(...await Promise.all(["image", "error", "data", "extra", "failed"].map(f.relay)))
        f.measure(481_000, 150, 30)
      }
      return ok
    } })
    f.enableRelay()
    const first = await f.send(user("task"))
    expect(first.finish.usage.inputTokens).toMatchObject({ total: 473_000, cacheRead: 471_000 })
    const [image, error, data, extra, failed] = first.calls.map((p) => p.toolCallId)
    expect(first.calls).toHaveLength(5)
    const file = { type: "file", mime: "image/png", uri: "data:image/png;base64,YWJj" }
    f.bridge.handleToolResult(sid, image, { content: [file] }, false)
    f.state.context = [history[0], { ...history[1], content: [
      { id: image, type: "tool", state: { status: "completed", content: [{ type: "text", text: "placeholder" }] } },
      { id: error, type: "tool", state: { status: "error", error: { message: "access denied" } } },
    ] }, running()]
    const turn = f.session.activeTurn!
    const res = await f.compact([...transcript, { role: "tool", content: [
      { type: "tool-result", id: image, result: { type: "text", value: "flattened" } },
      { type: "tool-result", id: data, result: { type: "json", value: { ok: true } } },
      { type: "tool-result", id: extra, result: { type: "content", value: [file,
        { type: "file", mime: "image/png", uri: "media:abc", name: "shot.png" }] } },
      { type: "tool-result", id: failed, result: { type: "error", value: { error: { message: "failed" } } } },
    ] }])
    expect(res).toMatchObject({ compactedNative: false, summary: "portable", deferred: true })
    expect(f.session.activeTurn).toBe(turn)
    expect(delivered).toEqual([])
    expect(f.proc.cancelCalls).toEqual([])
    expect(f.prompts()).toEqual(["task"])
    expect(turn.suppressContextOverflowUsage).toBeFalsy()
    await f.adopt()
    const end = await f.send(checkpoint())
    expect(delivered).toEqual([
      { content: [{ type: "image", mimeType: "image/png", data: "YWJj" }], isError: false },
      { content: [{ type: "text", text: "access denied" }], isError: true },
      { content: [{ type: "text", text: '{"ok":true}' }], isError: false },
      { content: [{ type: "image", mimeType: "image/png", data: "YWJj" },
        { type: "text", text: "[Attachment image/png: shot.png]" }], isError: false },
      { content: [{ type: "text", text: "failed" }], isError: true },
    ])
    expect(end.finish.usage.inputTokens).toEqual(suppressed)
    expect(end.finish.usage.outputTokens).toMatchObject({ total: 150, reasoning: 30 })
    await compacting.promise
    const next = f.send(checkpoint(), user("next"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.prompts()).toEqual(["task", "/compact"])
    release.resolve(ok)
    await next
    expect(f.prompts()).toEqual(["task", "/compact", "next"])
    expect(f.proc.cancelCalls).toEqual([])
  })

  test.each(["active", "idle"])("a cached %s summary can be adopted at a later tool batch without another hook", async (mode) => {
    const delivered: any[] = []
    const f = fixture({ onPrompt: async (_sid, blocks) => {
      if (textOf(blocks) === "prepare" && mode === "active") delivered.push(await f.relay())
      if (textOf(blocks) === "dispatch") delivered.push(...await Promise.all([f.relay("a"), f.relay("b")]))
      return { ...ok, usage: { inputTokens: 490_000, outputTokens: 125 } }
    } })
    f.enableRelay()
    const first = await f.send(user("prepare"))
    f.state.context = history
    await f.compact([transcript[0]], { adoptedSummary: "held" })
    if (mode === "active") {
      const id = first.calls[0].toolCallId
      f.bridge.handleToolResult(sid, id, { content: [{ type: "text", text: "earlier" }] }, false)
      expect((await f.send(user("prepare"), result(id, "direct"))).finish.usage.inputTokens.total).toBe(490_000)
      expect(delivered[0].content[0].text).toBe("direct")
    }
    await f.send(user("intervening"))
    const [a, b] = (await f.send(user("dispatch"))).calls.map((p) => p.toolCallId)
    f.bridge.handleToolResult("unrelated", a, { error: { message: "wrong session" } }, true)
    f.bridge.handleToolResult(sid, b, { error: { message: "denied" } }, true)
    f.bridge.handleToolResult(sid, a, { content: [{ type: "text", text: "once" }] }, false)
    f.state.context = [completed("held")]
    const done = await f.send(checkpoint("held"))
    expect(delivered.slice(-2)).toEqual([
      { content: [{ type: "text", text: "once" }], isError: false },
      { content: [{ type: "text", text: "denied" }], isError: true },
    ])
    expect(done.finish.usage.inputTokens.total).toBe(0)
    await f.adopt(completed("held"))
    await f.send(checkpoint("held"), user("next"))
    expect(f.prompts()).toEqual(["prepare", "intervening", "dispatch", "/compact", "next"])
    expect(f.proc.cancelCalls).toEqual([])
  })

  test.each(["defer", "advance", "baseline", "legacy"])("500k relay usage protects only the adopted old window: %s", async (mode) => {
    const delivered: string[] = []
    const f = fixture({ agentVersion: mode === "legacy" ? "1.2.0" : "1.5.30", onPrompt: async (_sid, blocks) => {
      if (textOf(blocks) !== "task") return { ...ok, usage: { inputTokens: 27_000, outputTokens: 20 } }
      for (const used of [412_000, 473_000, 482_000]) {
        f.measure(used)
        delivered.push((await f.relay(String(used))).content[0].text)
      }
      f.emitText("finished all three")
      return { ...ok, usage: { inputTokens: 8_000, cachedReadTokens: 1_850_000, cachedWriteTokens: 1_000,
        outputTokens: 340, thoughtTokens: 110 } }
    } })
    f.enableRelay()
    const first = await f.send(user("task"))
    expect(first.finish.usage.inputTokens.total).toBe(412_000)
    f.state.context = [...history, running()]
    await f.compact(transcript, { adoptedSummary: "external" })
    const second = await f.send(result(first.calls[0].toolCallId, "first"))
    expect(second.finish.usage.inputTokens).toMatchObject({ total: 473_000, cacheRead: 471_000 })
    if (mode === "baseline") f.session.lastCheckpointStepIdx = undefined
    await f.adopt(completed("external"))
    if (mode === "advance" || mode === "baseline") f.state.checkpoint = 11
    const third = await f.send(checkpoint("external"), result(second.calls[0].toolCallId, "second"))
    expect(third.finish.usage.inputTokens).toMatchObject(mode === "advance"
      ? { total: 482_000, noCache: 2_000, cacheRead: 480_000 } : suppressed)
    expect(third.finish.usage.outputTokens).toMatchObject({ total: 100, reasoning: 30 })
    expect(f.bridge.getState(sid).contextUsage).toMatchObject({ used: 482_000, generationIndex: 3 })
    expect(f.prompts()).toEqual(["task"])
    const end = await f.send(checkpoint("external"), result(third.calls[0].toolCallId, "third"))
    expect(delivered).toEqual(["first", "second", "third"])
    expect(end.parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")).toBe("finished all three")
    expect(end.finish.usage.inputTokens).toEqual(mode === "advance"
      ? { total: 492_000, noCache: 2_000, cacheRead: 489_000, cacheWrite: 1_000 } : suppressed)
    expect(end.finish.usage.outputTokens).toMatchObject({ total: 40, reasoning: 20 })
    const next = await f.send(checkpoint("external"), user("next"))
    expect(next.finish.usage.inputTokens.total).toBe(27_000)
    expect(f.prompts().filter((t) => t === "/compact")).toHaveLength(mode === "legacy" || mode === "advance" ? 0 : 1)
    if (mode === "legacy") {
      expect(f.proc.newSessionCalls).toHaveLength(2)
      expect(f.prompts().at(-1)).toContain("external")
    }
    expect(f.proc.cancelCalls).toEqual([])
  })

  test("without adoption a newer generation still reports a full high window on stop", async () => {
    const f = fixture({ onPrompt: async () => {
      f.measure(475_000)
      await f.relay()
      f.measure(492_000, 140, 40)
      return ok // Only the second generation row can supply the final measurement.
    } })
    f.enableRelay()
    const relay = await f.send(user("task"))
    expect(relay.finish.usage.inputTokens).toMatchObject({ total: 475_000, cacheRead: 473_000 })
    const end = await f.send(result(relay.calls[0].toolCallId, "ok"))
    expect(end.finish.usage.inputTokens).toMatchObject({ total: 492_000, noCache: 2_000, cacheRead: 490_000 })
    expect(end.finish.usage.outputTokens).toMatchObject({ total: 140, reasoning: 40 })
    expect(f.prompts()).toEqual(["task"])
  })

  test.each([0, 28_000, 485_000])("a high relay keeps measured input, reporting only the RPC tail (%i) on stop", async (tail) => {
    const f = fixture({ onPrompt: async () => {
      f.measure(485_000, 1_200, 300)
      await f.relay()
      return { ...ok, usage: { inputTokens: 2_000 + tail, cachedReadTokens: 483_000, outputTokens: 1_350, thoughtTokens: 340 } }
    } })
    f.enableRelay()
    const first = await f.send(user("task"))
    expect(first.finish.usage.inputTokens.total).toBe(485_000)
    expect(first.finish.usage.outputTokens.total).toBe(1_200)
    const last = await f.send(result(first.calls[0].toolCallId, "ok"))
    expect(last.finish.usage.inputTokens.total).toBe(tail)
    expect(last.finish.usage.outputTokens).toMatchObject({ total: 150, reasoning: 40 })
    expect(f.prompts()).toEqual(["task"])
  })

  test("pending forms, permission checks and native tools keep running; internal checkpoint on stop clears suppression", async () => {
    const release = deferred<AcpPromptResult>()
    const f = fixture({ onPrompt: () => release.promise })
    const sent = f.send(user("task"))
    await waitFor(() => !!f.session?.activeTurn)
    const turn = f.session.activeTurn!
    let cancelled = 0
    turn.pendingPermissionCancels.add(() => { cancelled++ })
    turn.pendingForms = new Map([["form", () => { cancelled++ }]])
    turn.activeNativeTools.set("native", "read")
    f.state.context = [...history, running()]
    const out = await f.compact()
    expect(out.deferred).toBe(true)
    await f.adopt()
    expect(f.session.pendingNativeCompact).toBe(turn.acpSessionId)
    expect(turn.suppressContextOverflowUsage).toBe(true)
    expect(f.proc.cancelCalls).toEqual([])
    expect(cancelled).toBe(0)
    turn.pendingPermissionCancels.clear()
    turn.pendingForms.clear()
    turn.activeNativeTools.clear()
    f.state.checkpoint = 5
    release.resolve({ ...ok, usage: { inputTokens: 22_000, outputTokens: 40 } })
    expect((await sent).finish.usage.inputTokens.total).toBe(22_000)
    expect(f.session.pendingNativeCompact).toBe(false)
    expect(f.prompts()).toEqual(["task"])
  })
})

describe("native compaction cancellation and failure boundaries", () => {
  test("end_turn without checkpoint advancement preserves usage and does not repeat the command", async () => {
    const f = fixture({ onPrompt: (_id, blocks) => {
      if (textOf(blocks) === "task") f.measure(474_000)
      return ok
    } })
    f.state.writeCheckpoint = false
    await f.send(user("task"))
    f.state.context = [...history, running()]
    expect(await f.compact()).toEqual({ summary: "portable", compactedNative: false })
    await f.compact()
    expect(f.prompts()).toEqual(["task", "/compact"])
    expect(f.bridge.getState(sid).contextUsage?.used).toBe(474_000)
    expect(f.state.readAfter).toBeEmpty()
    expect(f.session.hasPromptSinceLastCompact).toBe(true)
  })

  test("concurrent requests share a single native result, and a later quota block prevents another command", async () => {
    const release = deferred<AcpPromptResult>()
    const f = fixture({ onPrompt: (_id, blocks) => textOf(blocks) === "/compact" ? release.promise : ok })
    await f.send(user("task"))
    f.state.context = [...history, running()]
    const requests = [f.compact(), f.compact()]
    await waitFor(() => f.prompts().includes("/compact"))
    release.resolve(ok)
    for (const out of await Promise.all(requests)) {
      expect(out).toEqual({ compactedNative: true, summary: "native summary" })
    }
    expect(f.state.readAfter).toEqual([-1])
    await f.send(user("next"))
    f.bridge["tripCircuitBreaker"]("quota")
    f.state.context = [...history, running("msg_other")]
    expect((await f.compact()).compactedNative).toBe(false)
    await f.adopt(completed("portable", "msg_other"))
    expect(f.prompts()).toEqual(["task", "/compact", "next"])
  })

  test.each(["cancelled", "refusal", "max_tokens", "timeout", "failed"])("%s never commits a native reset or stale summary", async (reason) => {
    let attempts = 0
    const f = fixture({ onPrompt: (_id, blocks) => {
      if (textOf(blocks) !== "/compact") {
        f.measure(475_000)
        return ok
      }
      if (++attempts > 1) return ok
      if (reason === "timeout") throw Object.assign(new Error("timeout"), { acpTimeout: true })
      if (reason === "failed") throw new Error("failed")
      return { stopReason: reason }
    } })
    await f.send(user("task"))
    f.state.context = [...history, running()]
    expect(await f.compact()).toEqual({ summary: "portable", compactedNative: false })
    expect(f.bridge.getState(sid).contextUsage?.used).toBe(475_000)
    expect(f.state.checkpoint).toBe(-1)
    expect(f.state.readAfter).toEqual([])
    await f.adopt()
    f.state.context = [completed(), running("msg_retry", "manual")]
    const retry = await f.compact([checkpoint()], { fallbackSummary: "retry fallback" })
    const cancelled = reason === "cancelled"
    expect(f.prompts()).toEqual(cancelled ? ["task", "/compact", "/compact"] : ["task", "/compact"])
    expect(retry).toEqual({ compactedNative: cancelled, summary: cancelled ? "native summary" : "retry fallback" })
    expect(f.state.readAfter).toEqual(cancelled ? [-1] : [])
    expect(f.proc.cancelCalls.length).toBe(reason === "timeout" ? 1 : 0)
  })

  test("Stop keeps delivered instructions, waits for the shared command and allows an immediate retry", async () => {
    const release = deferred<AcpPromptResult>()
    let instruction = "initial policy"
    const mock = createMockCtx({ liveEntries: () => [{ key: "openchamber.lead", value: instruction }] })
    const f = fixture({ supportsAppend: true, onPrompt: (_id, blocks) => textOf(blocks) === "/compact" ? release.promise : ok }, mock)
    await f.send(user("task"))
    instruction = "updated policy"
    f.bridge.markApiInstructionsDirty(sid)
    await f.send(user("update"))
    expect(f.prompts()[1]).toContain(instruction)
    f.state.context = [...history, running()]
    const requests = [f.compact(), f.compact()]
    await waitFor(() => f.prompts().includes("/compact"))
    await f.bridge.handleInterrupt(sid)
    const next = f.send(user("next"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.proc.cancelCalls).toEqual(["acp-sess-1"])
    expect(f.prompts().slice(2)).toEqual(["/compact"])
    release.resolve(ok)
    for (const out of await Promise.all(requests)) expect(out.compactedNative).toBe(false)
    await next
    expect(f.prompts().slice(2)).toEqual(["/compact", "next"])
    f.state.context = [...history, running("msg_restart", "manual")]
    expect((await f.compact()).compactedNative).toBe(true)
    expect(f.prompts().slice(2)).toEqual(["/compact", "next", "/compact"])
    expect(f.session.compactingPromise).toBeUndefined()
  })

  test("a settling timeout never dispatches a competing command or cancels the prior prompt", async () => {
    const f = fixture()
    await f.send(user("task"))
    f.state.context = [...history, running()]
    f.session.settlingPrompt = new Promise(() => {})
    try {
      expect((await f.compact()).compactedNative).toBe(false)
      expect(f.prompts()).toEqual(["task"])
      expect(f.proc.cancelCalls).toEqual([])
    } finally { f.session.settlingPrompt = undefined }
  })

  test.each(["fresh", "previous failed"])("a reset during the context read cannot compact a replacement session: %s", async mode => {
    const f = fixture()
    await f.send(user("task"))
    if (mode === "previous failed") {
      f.state.context = [...history, running("msg_abandoned")]
      await f.compact()
      f.state.context.at(-1).status = "failed"
    }
    const read = deferred<any[]>()
    const context = f.ctx.session.context
    f.ctx.session.context = () => Effect.promise(() => read.promise)
    const pending = f.compact()
    await f.bridge.resetSession(sid)
    f.ctx.session.context = context
    await f.send(user("replacement"))
    read.resolve([...history, running()])
    expect((await pending).compactedNative).toBe(false)
    await f.adopt()
    await f.session.compactingPromise
    expect(f.prompts()).toEqual(["replacement"])
  })

  test("a missing ACP session replay restores normal usage and retires its old deferred command", async () => {
    const first = deferred<AcpPromptResult>()
    const calls: string[] = []
    const f = fixture({ prompt: async (id, blocks) => {
      calls.push(`${id}:${textOf(blocks)}`)
      if (calls.length === 1) return first.promise
      return { ...ok, usage: { inputTokens: 4_200, outputTokens: 30 } }
    } })
    const sent = f.send(user("task"))
    await waitFor(() => calls.length === 1)
    f.state.context = [...history, running()]
    expect((await f.compact()).deferred).toBe(true)
    await f.adopt()
    first.reject(Object.assign(new Error("Session not found"), { acpCode: -32002 }))
    const { finish } = await sent
    await f.session.compactingPromise
    expect({ calls, used: finish.usage.inputTokens.total }).toEqual({
      calls: ["acp-sess-1:task", "acp-sess-2:task"], used: 4_200,
    })
  })

  test("adoption after a reset cannot apply the prior owner's request to its replacement", async () => {
    const f = fixture()
    await f.send(user("task"))
    f.state.context = [...history, running()]
    const out = await f.compact()
    expect(f.prompts()).toEqual(["task", "/compact"])
    await f.bridge.resetSession(sid)
    await f.send(user("replacement"))
    await f.adopt(completed(out.summary))
    await f.session.compactingPromise
    expect(f.prompts()).toEqual(["replacement"])
  })

  test("unknown baseline never reuses an earlier summary; normal completion still restores host deltas", async () => {
    const f = fixture()
    f.state.checkpoint = undefined
    await f.send(user("task"))
    f.state.context = [...history, running()]
    expect(await f.compact()).toEqual({ compactedNative: true, summary: "portable" })
    expect(f.state.readAfter).toEqual([])
    expect(f.session.hasPromptSinceLastCompact).toBe(false)
  })
})
