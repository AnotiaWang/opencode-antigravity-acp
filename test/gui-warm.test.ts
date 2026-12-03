// Bun resolves bare `solid-js` to its SSR build, where createEffect is inert.
// Inject the browser runtime into the GUI bundle so these effects really run.
import { afterEach, beforeAll, expect, test } from "bun:test"
import { isBuiltin } from "node:module"
import { resolve } from "node:path"
import * as guiSDK from "@opencode/plugin/gui"
import * as rpcSDK from "@opencode/plugin/rpc"
import { gui } from "@opencode/plugin/gui/vite"
import * as solid from "solid-js/dist/solid.js"
import { build } from "vite"
import type { AcpSessionState } from "../src/rpc.js"
import type { createPopoverActions } from "../src/gui-warm.js"

const ACP = "antigravity-acp"
const OTHER = "other-provider"
const START = Date.parse("2026-12-03T12:00:00Z")
const elapsedTurn = () => new Promise<void>((done) => setImmediate(done))

let bundle: string
let bundleImports: string[]
const cleanups: Array<() => void> = []

beforeAll(async () => {
  const entry = resolve("test/virtual-agy-gui-test.ts")
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: { write: false },
    plugins: [
      gui({ entry }),
      {
        name: "agy-gui-test-entry",
        enforce: "pre",
        resolveId: (id) => id === entry ? `\0${entry}` : undefined,
        load: (id) => id === `\0${entry}` ? [
          `export { default } from ${JSON.stringify(resolve("src/gui.tsx"))}`,
          `export { createPopoverActions } from ${JSON.stringify(resolve("src/gui-warm.ts"))}`,
        ].join("\n") : undefined,
      },
    ],
  })
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output)
  const chunk = outputs.find((output) => output.type === "chunk")
  if (!chunk || chunk.type !== "chunk") throw new Error("GUI build did not produce a bundle")
  bundle = chunk.code
  bundleImports = chunk.imports
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function makeClock() {
  let now = START
  let id = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  return {
    Date: class extends Date {
      static now() { return now }
    },
    setTimeout(run: () => void, delay: number) {
      timers.set(++id, { at: now + delay, run })
      return id
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next || next[1].at > end) break
        const [id, timer] = next
        timers.delete(id)
        now = timer.at
        timer.run()
        await elapsedTurn()
      }
      now = end
    },
  }
}

function loadGui(clock = makeClock()) {
  const externals = {
    "solid-js": solid,
    "solid-js/web": {
      template: () => () => { throw new Error("This test does not render the popover DOM") },
      delegateEvents: () => {},
    },
    "@opencode/plugin/gui": guiSDK,
    "@opencode/plugin/rpc": rpcSDK,
  }
  const exports = {} as {
    default: { setup(ctx: unknown): () => void }
    createPopoverActions: typeof createPopoverActions
  }
  new Function("require", "exports", "Date", "setTimeout", "clearTimeout", bundle)(
    (id: keyof typeof externals) => externals[id], exports, clock.Date, clock.setTimeout, clock.clearTimeout,
  )
  return exports
}

function state(sessionID: string, overrides: Partial<AcpSessionState> = {}): AcpSessionState {
  return {
    sessionID, mode: "auto", codeModeEnabled: true, starting: false, acpSessionId: null,
    connected: false, busy: false, modelCount: 9, relayedToolCount: 0, lastError: null,
    cooldownUntil: null, sandboxEnabled: true, extraDirs: [], mcpPassthroughMode: "manual",
    agyMcpCount: 0, passthroughMcpServers: [], availableMcpServers: [], planTier: null,
    contextUsage: null,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function mountGui(handlers: {
  getState?: (sessionID: string) => Promise<AcpSessionState>
  warmSession?: (sessionID: string) => Promise<AcpSessionState>
  resetSession?: (sessionID: string) => Promise<AcpSessionState>
  reloadModels?: () => Promise<{ modelCount: number }>
  enableEvents?: boolean
} = {}) {
  const clock = makeClock()
  const { default: gui } = loadGui(clock)
  return solid.createRoot((dispose: () => void) => {
    const [session, setSession] = solid.createSignal({ id: "a", directory: "/work/a" })
    const [model, setModel] = solid.createSignal({ providerID: OTHER, modelID: "model" })
    const [delivery, setDelivery] = solid.createSignal<string | undefined>("send")
    const screen = { composer: { model, delivery } }
    const controller = new AbortController()
    const commands = new Map<string, { run(): Promise<void> }>()
    const toasts: Array<{ variant: string; description?: string }> = []
    const calls: Array<{ method: string; sessionID?: string; directory?: string }> = []
    const eventListeners = new Set<(evt: { readonly data?: AcpSessionState }) => void>()
    let pill!: guiSDK.ComposerPill
    let label: string | undefined
    let tone: guiSDK.ComposerPillTone | undefined
    let renders = 0

    const record = <T>(method: string, respond: (sessionID: string) => Promise<T>) =>
      (input: { sessionID: string }, options?: { location?: { directory?: string } }) => {
        calls.push({ method, sessionID: input.sessionID, directory: options?.location?.directory })
        return respond(input.sessionID)
      }
    const rpcObj: Record<string, unknown> = {
      getState: record("getState", handlers.getState ?? (async (id) => state(id))),
      warmSession: record("warmSession", handlers.warmSession ?? (async (id) => state(id))),
      resetSession: record("resetSession", handlers.resetSession ?? (async (id) => state(id))),
      reloadModels: record("reloadModels", handlers.reloadModels ?? (async () => ({ modelCount: 9 }))),
    }
    if (handlers.enableEvents) {
      rpcObj.events = {
        on: (
          name: string,
          handler: (evt: { readonly data?: AcpSessionState }) => void,
          options?: { readonly signal?: AbortSignal },
        ) => {
          if (name === "stateChanged") {
            eventListeners.add(handler)
            options?.signal?.addEventListener("abort", () => eventListeners.delete(handler), { once: true })
          }
          return () => {
            eventListeners.delete(handler)
          }
        },
      }
    }
    const cleanup = gui.setup({
      add(registry: unknown, contribution: unknown) {
        if (registry === guiSDK.ComposerPill) pill = contribution as guiSDK.ComposerPill
        if (registry === guiSDK.Command) {
          const command = (contribution as () => { id: string; run(): Promise<void> })()
          commands.set(command.id, command)
        }
      },
      client: {
        rpc: () => rpcObj,
      },
      screen: { current: () => screen },
      sessions: { current: session },
      toast: { show: (toast: typeof toasts[number]) => toasts.push(toast) },
      signal: controller.signal,
    })
    solid.createEffect(() => {
      renders += 1
      const input = { get session() { return session() }, screen }
      const view = pill.show(input as guiSDK.ComposerPillProps)
      label = view?.label
      tone = view?.tone
    })
    let open = true
    const close = () => {
      if (!open) return
      open = false
      controller.abort()
      dispose()
      cleanup()
    }
    cleanups.push(close)
    return {
      clock, calls, toasts, close, setSession, setDelivery,
      label: () => label,
      tone: () => tone,
      renders: () => renders,
      pushState: (next: AcpSessionState) => {
        for (const fn of eventListeners) fn({ data: next })
      },
      pick: (providerID: string, modelID = "model") => setModel({ providerID, modelID }),
      count: (method: string) => calls.filter((call) => call.method === method).length,
      run: (id: string) => commands.get(id)!.run(),
    }
  })
}

test("the GUI bundle has no Node builtin imports", () => {
  expect(bundleImports.filter(isBuiltin)).toEqual([])
})

test("a circuit-open warm reply cannot trigger another warm through pill reactivity", async () => {
  let warmCalls = 0
  const app = mountGui({
    warmSession: async (id) => {
      if (++warmCalls > 10) throw new Error("warm loop")
      return state(id, { cooldownUntil: START + 60_000 })
    },
  })
  app.pick(ACP)
  await elapsedTurn()
  expect(app.label()).toBe("ACP · Cooldown")
  const renders = app.renders()
  for (let i = 0; i < 4; i += 1) app.pick(ACP, `model-${i}`)
  expect(app.renders()).toBeGreaterThan(renders)
  await app.clock.advance(59_000)
  app.pick(OTHER)
  app.pick(ACP)
  await elapsedTurn()
  await app.clock.advance(1000)
  expect(app.count("warmSession")).toBe(1)
  expect(app.count("getState")).toBe(2)
})

test.each(["quiet no-op", "rejection"])("pre-warm backs off for 10 seconds after %s", async (failure) => {
  const app = mountGui({
    warmSession: async (id) => {
      if (failure === "rejection") throw new Error("RPC unavailable")
      return state(id)
    },
  })
  app.pick(ACP)
  await elapsedTurn()
  await app.clock.advance(9_999)
  app.pick(OTHER)
  app.pick(ACP)
  await elapsedTurn()
  expect(app.count("warmSession")).toBe(1)

  await app.clock.advance(1)
  app.pick(OTHER)
  app.pick(ACP)
  await elapsedTurn()
  expect(app.count("warmSession")).toBe(2)
})

test("failed startup polls preserve exponential backoff until a connection succeeds", async () => {
  let connected = false
  const app = mountGui({
    getState: async (id) => state(id, { connected }),
    warmSession: async (id) => state(id, { starting: true }),
  })
  app.pick(ACP)
  await elapsedTurn()

  for (const delay of [1500, 3000, 6000, 12000, 12000]) {
    const before = app.count("getState")
    await app.clock.advance(delay - 1)
    expect(app.count("getState")).toBe(before)
    await app.clock.advance(1)
    expect(app.count("getState")).toBe(before + 1)
    const warmCount = app.count("warmSession")
    app.pick(OTHER)
    app.pick(ACP)
    expect(app.count("warmSession")).toBe(warmCount)
    await app.clock.advance(10_000)
    expect(app.count("warmSession")).toBe(warmCount)
    app.pick(OTHER)
    app.pick(ACP)
    await elapsedTurn()
  }

  connected = true
  await app.clock.advance(12000)
  expect(app.label()).toContain("Connected")
  await app.run("reset")
  connected = false
  app.pick(OTHER)
  app.pick(ACP)
  await elapsedTurn()
  const before = app.count("getState")
  await app.clock.advance(1500)
  expect(app.count("getState")).toBe(before + 1)
})

test.each([true, false])("warm wins over the initial Standby reply (warm returns first: %s)", async (warmFirst) => {
  const initial = deferred<AcpSessionState>()
  const warm = deferred<AcpSessionState>()
  const app = mountGui({
    getState: async (id) => id === "a" ? initial.promise : state(id),
    warmSession: async (id) => id === "a" ? warm.promise : state(id),
  })
  expect(app.calls).toHaveLength(0)
  app.pick(ACP)
  expect(app.calls.map((call) => call.method)).toEqual(["getState", "warmSession"])
  if (warmFirst) warm.resolve(state("a", { connected: true }))
  else initial.resolve(state("a"))
  await elapsedTurn()
  if (warmFirst) initial.resolve(state("a"))
  else warm.resolve(state("a", { connected: true }))
  await elapsedTurn()
  expect(app.label()).toContain("Connected")
  expect(app.count("warmSession")).toBe(1)

  app.setSession({ id: "b", directory: "/work/b" })
  expect(app.calls.slice(-2).map(({ method, directory }) => [method, directory])).toEqual([
    ["getState", "/work/b"], ["warmSession", "/work/b"],
  ])
  await elapsedTurn()
})

test.each([true, false])("cooldown expires without a popover even when refresh fails (connected: %s)", async (connected) => {
  let reads = 0
  const app = mountGui({
    getState: async (id) => {
      if (++reads > 1) throw new Error("RPC unavailable at expiry")
      return state(id, { connected, cooldownUntil: START + 5000 })
    },
    warmSession: async (id) => state(id, { connected, cooldownUntil: START + 5000 }),
  })
  app.pick(ACP)
  await elapsedTurn()
  await app.clock.advance(4999)
  expect(app.label()).toBe("ACP · Cooldown")
  await app.clock.advance(1)
  expect(app.label()).toBe(connected ? "ACP · Auto · Connected" : "ACP · Auto")
  await app.clock.advance(10000)
  expect(app.count("getState")).toBe(2)
  expect(app.calls.at(-1)?.directory).toBe("/work/a")
  expect(app.count("warmSession")).toBe(1)
})

test("moving the cooldown deadline, changing sessions, or unloading cancels the previous timeout", async () => {
  let resetDeadline = START + 9000
  const app = mountGui({
    warmSession: async (id) => state(id, { cooldownUntil: START + 5000 }),
    resetSession: async (id) => state(id, { cooldownUntil: resetDeadline }),
  })
  app.pick(ACP)
  await elapsedTurn()
  await app.run("reset")
  await app.clock.advance(5000)
  expect(app.label()).toBe("ACP · Cooldown")
  expect(app.count("getState")).toBe(1)

  app.setSession({ id: "b", directory: "/work/b" })
  await elapsedTurn()
  await app.run("reset")
  await app.clock.advance(4000)
  expect(app.calls.filter((call) => call.method === "getState").map((call) => call.sessionID)).toEqual(["a", "b", "b"])

  resetDeadline += 4000
  await app.run("reset")
  expect(app.clock.pending()).toBe(1)
  app.close()
  expect(app.clock.pending()).toBe(0)
  await app.clock.advance(10_000)
  expect(app.count("getState")).toBe(3)
})

test("starting polls from warm and reset keep the originating workspace", async () => {
  const app = mountGui({
    warmSession: async (id) => state(id, { starting: id === "b" }),
    resetSession: async (id) => state(id, { starting: true }),
  })
  app.pick(ACP)
  await elapsedTurn()
  app.setSession({ id: "b", directory: "/work/b" })
  await elapsedTurn()
  await app.clock.advance(1500)
  expect(app.calls.at(-1)).toMatchObject({ method: "getState", sessionID: "b", directory: "/work/b" })

  app.setSession({ id: "a", directory: "/work/a" })
  await elapsedTurn()
  await app.run("reset")
  await app.clock.advance(1500)
  expect(app.calls.at(-1)).toMatchObject({ method: "getState", sessionID: "a", directory: "/work/a" })
})

test("popover actions reset on a new visit and old completions cannot affect it", async () => {
  const { createPopoverActions } = loadGui()
  const oldFailure = deferred<void>()
  const oldSuccess = deferred<void>()
  const current = deferred<void>()
  const [visit, setVisit] = solid.createSignal({ sessionID: "a" })
  const [saving, setSaving] = solid.createSignal(false)
  const [error, setError] = solid.createSignal<unknown>()
  const success: string[] = []
  const run = solid.createRoot((dispose: () => void) => {
    cleanups.push(dispose)
    return createPopoverActions(visit, new AbortController().signal, () => {
      setSaving(false)
      setError(undefined)
    }, setError)
  })
  const start = (reply: Promise<void>) => {
    setSaving(true)
    return run(async (isCurrentVisit) => {
      await reply
      if (isCurrentVisit()) success.push(visit().sessionID)
    }, () => setSaving(false))
  }

  setError(new Error("previous error"))
  const first = start(oldFailure.promise)
  setVisit({ sessionID: "b" })
  expect(saving()).toBe(false)
  expect(error()).toBeUndefined()
  const second = start(oldSuccess.promise)
  setVisit({ sessionID: "a" })
  const third = start(current.promise)
  oldFailure.reject(new Error("first visit failed"))
  oldSuccess.resolve()
  await Promise.all([first, second])
  expect(saving()).toBe(true)
  expect(error()).toBeUndefined()
  expect(success).toEqual([])

  current.resolve()
  await third
  expect(saving()).toBe(false)
  expect(success).toEqual(["a"])
  const currentError = new Error("current visit failed")
  await start(Promise.reject(currentError))
  expect(error()).toBe(currentError)
  expect(saving()).toBe(false)
})

test("reset and reload handle failures with error toasts", async () => {
  const app = mountGui({
    resetSession: async () => { throw new Error("reset refused") },
    reloadModels: async () => { throw new Error("reload unavailable") },
  })
  await app.run("reset")
  await app.run("reload")
  expect(app.toasts).toMatchObject([
    { variant: "error", description: "reset refused" },
    { variant: "error", description: "reload unavailable" },
  ])
  expect(app.count("getState")).toBe(0)
})

test("reset and reload retain success toasts and reload refreshes the selected directory", async () => {
  const app = mountGui({ resetSession: async (id) => state(id, { connected: true }) })
  await app.run("reset")
  app.pick(ACP)
  expect(app.label()).toBe("ACP · Auto · Connected")
  await app.run("reload")
  await elapsedTurn()
  expect(app.toasts).toMatchObject([{ variant: "success" }, { variant: "success" }])
  expect(app.calls.at(-1)).toMatchObject({ method: "getState", sessionID: "a", directory: "/work/a" })
})

test("stateChanged RPC push updates ComposerPill context usage and tone in real time without fallback polling", async () => {
  const app = mountGui({
    enableEvents: true,
    getState: async (id) => state(id, { connected: true }),
    warmSession: async (id) => state(id, { connected: true }),
  })
  app.pick(ACP)
  await elapsedTurn()
  expect(app.label()).toBe("ACP · Auto · Connected")
  expect(app.tone()).toBe("success")
  const initialReads = app.count("getState")

  // Mid-turn live push from usage_update
  app.pushState(state("a", {
    connected: true,
    busy: true,
    contextUsage: { used: 142_000, size: 1_048_576, source: "usage_update", updatedAt: START + 500 },
  }))
  expect(app.label()).toBe("ACP · Auto · Running · 142k/1M (14%)")
  expect(app.tone()).toBe("success")

  // Advancing 2.5s while pushes stay fresh must NOT trigger fallback getState polling
  await app.clock.advance(2_000)
  app.pushState(state("a", {
    connected: true,
    busy: true,
    contextUsage: { used: 800_000, size: 1_048_576, source: "usage_update", updatedAt: START + 2_500 },
  }))
  expect(app.label()).toBe("ACP · Auto · Running · 800k/1M (76%)")
  expect(app.tone()).toBe("warning")
  await app.clock.advance(2_000)
  expect(app.count("getState")).toBe(initialReads)

  // Critical threshold (>= 90%) shifts tone to danger, and idle preserves latest context readout
  app.pushState(state("a", {
    connected: true,
    busy: false,
    contextUsage: {
      used: 960_000,
      size: 1_048_576,
      inputTokens: 10_000,
      cachedReadTokens: 950_000,
      outputTokens: 1_200,
      source: "gen_metadata",
      updatedAt: START + 4_500,
    },
  }))
  expect(app.label()).toBe("ACP · Auto · 960k/1M (92%)")
  expect(app.tone()).toBe("danger")
})

test("falls back to polling getState while working when RPC push events are absent, and stops when idle", async () => {
  let pollStep = 0
  const app = mountGui({
    getState: async (id) => {
      pollStep += 1
      return state(id, {
        connected: true,
        busy: pollStep < 3,
        contextUsage: pollStep >= 2
          ? { used: pollStep * 100_000, size: 1_048_576, source: "usage_update", updatedAt: START + pollStep * 1000 }
          : null,
      })
    },
    warmSession: async (id) => state(id, { connected: true, busy: true }),
  })
  app.pick(ACP)
  await elapsedTurn()
  expect(app.label()).toBe("ACP · Auto · Running")
  const readsAtStart = app.count("getState")

  await app.clock.advance(2_500)
  expect(app.count("getState")).toBe(readsAtStart + 1)
  expect(app.label()).toBe("ACP · Auto · Running · 200k/1M (19%)")

  await app.clock.advance(2_500)
  expect(app.count("getState")).toBe(readsAtStart + 2)
  expect(app.label()).toBe("ACP · Auto · 300k/1M (29%)")

  // Once idle (busy: false, delivery: "send"), no further fallback polls fire
  const readsWhenIdle = app.count("getState")
  await app.clock.advance(10_000)
  expect(app.count("getState")).toBe(readsWhenIdle)
})
