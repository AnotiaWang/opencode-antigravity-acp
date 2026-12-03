import { expect, spyOn, test } from "bun:test"
import { Deferred, Effect, Queue, Stream } from "effect"
import plugin from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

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
    const steer = spyOn(bridge, "handleSteer").mockResolvedValue(undefined)
    const deleteSession = spyOn(bridge, "deleteSession").mockImplementation(async (id) => {
      if (id === "A") throw error
      Effect.runSync(Deferred.succeed(finished, undefined))
    })
    const warn = spyOn(console, "warn").mockImplementation(() => {})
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

      await Effect.runPromise(Effect.scoped(run))
      expect(subscriptions).toBe(1)
      expect(streamStarts).toBe(1)
      expect(interrupt.mock.calls).toEqual([["B", "Interrupted by user"]])
      expect(steer.mock.calls).toEqual([["B"]])
      if (failure === "sync throw") expect(markDirty.mock.calls).toEqual([["A"]])
      expect(deleteSession.mock.calls).toEqual(
        failure === "async rejection" ? [["A"], ["B"]] : [["B"]],
      )
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("session event handler failed"),
        { type: failedEvent.type, sessionID: "A" },
        expect.stringContaining(error.message),
      )
    } finally {
      for (const spy of [
        refreshModels, hasSession, steerEnabled, markDirty, interrupt, steer, deleteSession, warn,
      ]) {
        spy.mockRestore()
      }
    }
  })
}
