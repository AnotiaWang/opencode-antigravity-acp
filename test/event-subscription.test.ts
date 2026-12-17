import { expect, spyOn, test } from "bun:test"
import { Context, Deferred, Effect, Logger, Queue, Stream } from "effect"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import plugin from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { createFakeProc } from "./_helpers/fake-proc.js"

test("live question events carry the session hook's location and settle through the shared subscription", async () => {
  const location = Context.Reference("test/form-location", { defaultValue: () => "missing" })
  const directory = "/tmp/acp-form-event-test"
  const sessionID = "ses_form_event"
  let onContext!: (input: any) => Effect.Effect<void>
  let bridge!: SessionBridgeManager
  const load = spyOn(SessionBridgeManager.prototype, "loadCachedModels").mockImplementation(async function () {
    bridge = this
    return { stale: false, changed: false }
  })
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const events = yield* Queue.unbounded<any>()
      const noOp = () => Effect.void
      const locations: string[] = []
      const ctx = {
        location: { directory }, options: {},
        storage: { get: noOp, set: noOp, remove: noOp },
        aisdk: { hook: noOp }, provider: { transform: noOp, reload: noOp }, rpc: { register: noOp },
        permission: { assert: noOp },
        session: {
          get: () => Effect.succeed({ location: { directory } }),
          hook: (name: string, callback: typeof onContext) => {
            if (name === "context") onContext = callback
            return Effect.void
          },
          form: {
            create: ({ id }: { id: string }) => Effect.gen(function* () {
              locations.push(yield* location)
              yield* Queue.offer(events, { type: "form.replied", data: { sessionID, id, answer: { q0: "Blue" } } })
            }),
            cancel: noOp,
          },
        },
        event: { subscribe: ({ types }: { types: string[] }) => Stream.fromQueue(events).pipe(
          Stream.filter((event) => types.includes(event.type)),
        ) },
      }
      yield* plugin.effect(ctx as any)
      yield* onContext({
        sessionID, model: { providerID: ACP_PROVIDER_ID }, agent: "build", messages: [], system: [],
        tools: { question: { description: "Ask", input: {} } },
      }).pipe(Effect.provideService(location, directory))
      let result: unknown
      bridge["createProcFn"] = ({ onElicitation }) =>
        createFakeProc({
          sessionId: "acp-form-event",
          prompt: async () => {
            result = await onElicitation!({ requestedSchema: { properties: { q1_other: { type: "string", title: "Color?" } } } })
            return { stopReason: "end_turn" }
          },
        })
      yield* Effect.promise(async () => {
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          headers: { "x-opencode-session-id": sessionID },
          prompt: [{ role: "user", content: [{ type: "text", text: "ask" }] }],
        })
        await Array.fromAsync(stream)
      }).pipe(Effect.timeout("2 seconds"))
      expect(locations).toEqual([directory])
      expect(result).toEqual({ action: "accept", content: { q1_other: "Blue" } })
    })))
  } finally {
    load.mockRestore()
  }
})

for (const failure of ["async rejection", "sync throw"] as const) {
  test(`one session's event ${failure} does not stop the shared subscription`, async () => {
    const error = new Error(`forced event ${failure}`)
    const failedEvent =
      failure === "async rejection"
        ? { type: "session.deleted", data: { sessionID: "A" } }
        : {
            type: "session.instructions.updated",
            data: { sessionID: "A", delta: { "api/event-test": "changed" } },
          }
    const events = [
      failedEvent,
      { type: "session.tool.success", data: { sessionID: "B", id: "sent", content: [{ type: "text", text: "ok" }] } },
      { type: "session.tool.failed", data: { sessionID: "B", id: "denied", error: { message: "denied" } } },
      { type: "session.compaction.ended", data: { sessionID: "B", text: "adopted summary" } },
      {
        type: "session.compaction.ended",
        data: {
          sessionID: "B",
          text: "foreign summary",
          model: { providerID: "magpie", id: "group/gemini-4-neon" },
        },
      },
      { type: "session.execution.interrupted", data: { sessionID: "B" } },
      {
        type: "session.inbox.enqueued",
        data: {
          sessionID: "B",
          inboxID: "user-steer",
          item: { type: "user", delivery: "steer", payload: { text: "steer" } },
        },
      },
      { type: "session.deleted", data: { sessionID: "B" } },
    ]

    const finished = Deferred.makeUnsafe<void>()
    const bridge = SessionBridgeManager.prototype
    const refreshModels = spyOn(bridge, "refreshModelsInBackground").mockResolvedValue(false)
    const hasSession = spyOn(bridge, "hasSession").mockImplementation((id) => id === "A" || id === "B")
    const steerEnabled = spyOn(bridge, "isSteerEnabled").mockReturnValue(true)
    const markDirty = spyOn(bridge, "markApiInstructionsDirty").mockImplementation(() => {
      throw error
    })
    const interrupt = spyOn(bridge, "handleInterrupt").mockResolvedValue(undefined)
    const toolResult = spyOn(bridge, "handleToolResult").mockImplementation(() => {})
    const compactionEnded = spyOn(bridge, "handleCompactionEnded").mockImplementation(() => {})
    const steer = spyOn(bridge, "handleSteer").mockResolvedValue(undefined)
    const deleteSession = spyOn(bridge, "deleteSession").mockImplementation(async (id) => {
      if (id === "A") throw error
      Effect.runSync(Deferred.succeed(finished, undefined))
    })
    const consoleWarn = spyOn(console, "warn").mockImplementation(() => {})
    const warningLogs: Array<{ readonly level: string; readonly message: unknown }> = []
    const testLoggerLayer = Logger.layer([
      Logger.make((entry) => {
        if (entry.logLevel === "Warn") {
          warningLogs.push({ level: entry.logLevel, message: entry.message })
        }
      }),
    ])
    let subscriptions = 0
    let streamStarts = 0

    try {
      const run = Effect.gen(function* () {
        const queue = yield* Queue.unbounded<(typeof events)[number]>()
        const noOp = () => Effect.void
        const ctx = {
          location: { directory: "/tmp/acp-event-subscription-test" },
          options: {},
          storage: { get: noOp, set: noOp, remove: noOp },
          session: { hook: noOp },
          aisdk: { hook: noOp },
          provider: { transform: noOp, reload: noOp },
          rpc: { register: noOp },
          event: {
            subscribe: ({ types }: { readonly types: readonly string[] }) => {
              subscriptions++
              return Stream.suspend(() => {
                streamStarts++
                return Stream.fromQueue(queue).pipe(
                  Stream.filter((event) => types.includes(event.type)),
                )
              })
            },
          },
        } as unknown as Parameters<typeof plugin.effect>[0]

        yield* plugin.effect(ctx)
        yield* Queue.offerAll(queue, events)
        yield* Deferred.await(finished).pipe(Effect.timeout("1 second"))
      })

      await Effect.runPromise(Effect.scoped(run).pipe(Effect.provide(testLoggerLayer)))
      expect(subscriptions).toBe(1)
      expect(streamStarts).toBe(1)
      expect(toolResult.mock.calls).toEqual([
        ["B", "sent", events[1].data, false],
        ["B", "denied", events[2].data, true],
      ])
      expect(compactionEnded.mock.calls).toEqual([
        ["B", "adopted summary"],
        ["B", "foreign summary", { providerID: "magpie", id: "group/gemini-4-neon" }],
      ])
      expect(interrupt.mock.calls).toEqual([["B", "Interrupted by user"]])
      expect(steer.mock.calls).toEqual([["B", "user-steer"]])
      if (failure === "sync throw") expect(markDirty.mock.calls).toEqual([["A"]])
      expect(deleteSession.mock.calls).toEqual(
        failure === "async rejection" ? [["A"], ["B"]] : [["B"]],
      )
      expect(consoleWarn).not.toHaveBeenCalled()
      expect(warningLogs).toHaveLength(1)
      expect(warningLogs[0]?.message).toEqual([
        expect.stringContaining("session event handler failed"),
        {
          type: failedEvent.type,
          sessionID: "A",
          cause: expect.stringContaining(error.message),
        },
      ])
    } finally {
      for (const spy of [
        refreshModels, hasSession, steerEnabled, markDirty, interrupt, toolResult, compactionEnded, steer, deleteSession, consoleWarn,
      ]) {
        spy.mockRestore()
      }
    }
  })
}

test("P2-6: plugin routes SessionBridgeManager runtime warnings to host Effect logger via captured context", async () => {
  const warningLogs: unknown[] = []
  const testLoggerLayer = Logger.layer([
    Logger.make((entry) => {
      if (entry.logLevel === "Warn") warningLogs.push(entry.message)
    }),
  ])
  const consoleWarn = spyOn(console, "warn").mockImplementation(() => {})
  let bridge!: SessionBridgeManager
  const load = spyOn(SessionBridgeManager.prototype, "loadCachedModels").mockImplementation(async function () {
    bridge = this
    return { stale: false, changed: false }
  })

  try {
    const noOp = () => Effect.void
    const ctx = {
      location: { directory: "/tmp/acp-logger-test" },
      options: {},
      storage: { get: noOp, set: noOp, remove: noOp },
      session: { hook: noOp },
      aisdk: { hook: noOp },
      provider: { transform: noOp, reload: noOp },
      rpc: { register: noOp },
      event: { subscribe: () => Stream.empty },
    } as unknown as Parameters<typeof plugin.effect>[0]

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* plugin.effect(ctx)
          // Trigger bridge runtime warning outside any Effect fiber
          ;(bridge as any).diag({ sessionID: "ses-warn" }, "question bridge: test warning", undefined, {
            openNativeTools: 2,
          })
          yield* Effect.sleep("20 millis")
        }),
      ).pipe(Effect.provide(testLoggerLayer)),
    )

    expect(consoleWarn).not.toHaveBeenCalled()
    expect(warningLogs).toEqual([
      ['[antigravity-acp:ses-warn] question bridge: test warning {"openNativeTools":2}'],
    ])

    // Standalone SessionBridgeManager with injected warn sink routes warnings without touching console.warn
    const sink: string[] = []
    const standalone = new SessionBridgeManager(ctx, "/tmp/acp-logger-test", undefined, {
      warn: (msg) => sink.push(msg),
    })
    try {
      ;(standalone as any).diag({ sessionID: "ses-sink" }, "injected warning")
      expect(sink).toEqual(["[antigravity-acp:ses-sink] injected warning"])
      expect(consoleWarn).not.toHaveBeenCalled()
    } finally {
      await standalone.disposeAll()
    }
  } finally {
    load.mockRestore()
    consoleWarn.mockRestore()
  }
})
