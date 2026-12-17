import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Scope } from "effect"
import { extractAcpPlanTier, type AcpProcessOptions } from "../src/acp-client.js"
import pluginDef, { ACP_NOTICE_METADATA_SOURCE } from "../src/index.js"
import { formatQuotaPercent, formatResetCountdown, formatWindowLabel } from "../src/quota-format.js"
import {
  AgyQuotaError,
  AgyQuotaService,
  formatQuotaMarkdown,
  formatQuotaSummary,
  normalizeResetAt,
  parseAgyUsageOutput,
  parseWindowSeconds,
  renderQuotaBar,
  setQuotaRunnerForTests,
  type QuotaCommandRequest,
  type QuotaCommandResult,
} from "../src/quota.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

const SAMPLE_LIVE_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  conversation_id: "",
  num_turns: 0,
  duration_seconds: 0,
  response: "Gemini Models\tweekly\t98.6%\nGemini Models\t5h\t94.5%",
  command: {
    name: "usage",
    data: {
      description: "Current usage limits across model pools.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Argon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9855,
              reset_time: "2026-12-08T08:27:59Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9449,
              reset_time: "2026-12-01T13:27:59Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "2026-12-02T06:39:49Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
})

function makeFakeProc(overrides?: {
  readonly authResult?: unknown
  readonly newSessionResult?: unknown
}) {
  return {
    isClosed: false,
    async initialize() {
      return { protocolVersion: 1 }
    },
    async authenticate() {
      return overrides?.authResult ?? {}
    },
    async newSession() {
      return (
        overrides?.newSessionResult ?? {
          sessionId: "acp-tier-sess-1",
          models: { availableModels: [] },
        }
      )
    },
    async resumeSession() {
      throw new Error("not resumable")
    },
    async setMode() {
      return {}
    },
    async setModel() {
      return {}
    },
    async setConfigOption() {
      return {}
    },
    async prompt() {
      return { stopReason: "end_turn" }
    },
    async closeSession() {
      return {}
    },
    async dispose() {
      this.isClosed = true
    },
    killImmediate() {
      this.isClosed = true
    },
    notifyCancel() {},
    async cancel() {
      return true
    },
  } as any
}

function makePluginMockCtx() {
  const store = new Map<string, any>()
  const commands = new Map<
    string,
    { name: string; description?: string; execute: (input: any) => Effect.Effect<void, unknown> }
  >()
  const notices: Array<{
    sessionID: string
    text: string
    description?: string
    metadata?: Record<string, unknown>
    resume?: boolean
  }> = []
  let rpcHandlers: Record<string, (input: any) => Effect.Effect<any, any>> = {}

  const ctx: any = {
    location: { directory: "/tmp/acp-quota-test" },
    options: {},
    storage: {
      get: (key: string) => Effect.sync(() => store.get(key)),
      set: (key: string, val: any) =>
        Effect.sync(() => {
          store.set(key, val)
        }),
      remove: (key: string) =>
        Effect.sync(() => {
          store.delete(key)
        }),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-quota-test" } }),
      update: () => Effect.void,
      synthetic: (input: any) =>
        Effect.sync(() => {
          notices.push(input)
          return {}
        }),
      hook: () => Effect.sync(() => ({ dispose: Effect.void })),
    },
    permission: {
      assert: () => Effect.void,
    },
    provider: {
      transform: () => Effect.sync(() => ({ dispose: Effect.void })),
      reload: () => Effect.void,
    },
    aisdk: {
      hook: () => Effect.sync(() => ({ dispose: Effect.void })),
    },
    rpc: {
      register: (_def: any, handlers: Record<string, (input: any) => Effect.Effect<any, any>>) =>
        Effect.sync(() => {
          rpcHandlers = handlers
          return { dispose: Effect.void }
        }),
    },
    event: {
      subscribe: () => ({ pipe: () => Effect.void }),
    },
    mcp: {
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          cb({ list: () => [] })
          return { dispose: Effect.void }
        }),
    },
    command: {
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          cb({
            add: (cmd: any) => commands.set(cmd.name, cmd),
          })
          return { dispose: Effect.void }
        }),
    },
  }

  return {
    ctx,
    commands,
    notices,
    getRpcHandlers: () => rpcHandlers,
  }
}

afterEach(() => {
  setQuotaRunnerForTests(undefined)
})

describe("quota parser & helpers", () => {
  test("preserves counted, unknown and disabled balances without treating them as zero percent", () => {
    const buckets = [
      { window: "count", remaining_amount: 8 },
      { window: "empty", remainingAmount: "0" },
      { window: "missing" },
      { window: "invalid", remaining_amount: -1 },
      { window: "paused", disabled: true, remaining_fraction: 0, remaining_amount: 2, reset_time: "2030-01-01T00:00:00Z" },
      { window: "spent", remaining_fraction: 0, remaining_amount: 10 },
    ]
    const snapshot = parseAgyUsageOutput(JSON.stringify({
      status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Test", buckets }] } },
    }))
    const parsed = snapshot.groups[0].buckets
    expect(parsed).toHaveLength(6)
    expect(parsed[0]).toMatchObject({ remainingAmount: 8, remainingFraction: null, usedPercent: null })
    expect(parsed[4]).toMatchObject({ disabled: true, remainingPercent: null, resetAt: null })
    expect(parsed[5]).toMatchObject({ remainingFraction: 0, remainingPercent: 0, usedPercent: 100 })
    for (const text of [formatQuotaSummary(snapshot), formatQuotaMarkdown(snapshot)]) {
      expect(text).toContain("8 remaining")
      expect(text).toContain("0 remaining")
      expect(text.match(/Unavailable/g)).toHaveLength(2)
      expect(text).toContain("Disabled")
      expect(text).toContain("0% ⚠️")
      expect(text.match(/⚠️/g)).toHaveLength(1)
    }
    expect(formatQuotaMarkdown(snapshot)).toContain("| paused | Disabled | — | — |")
  })

  test("parseAgyUsageOutput normalizes groups, buckets, epoch-0 reset times, and window ordering", () => {
    const fetchedAt = Date.parse("2026-12-01T11:16:00Z")
    const snap = parseAgyUsageOutput(SAMPLE_LIVE_USAGE_JSON, {
      fetchedAt,
      planTier: "Google AI Ultra",
    })

    expect(snap.fetchedAt).toBe(fetchedAt)
    expect(snap.planTier).toBe("Google AI Ultra")
    expect(snap.groups).toHaveLength(2)

    const gemini = snap.groups[0]
    expect(gemini.name).toBe("Gemini Models")
    expect(gemini.description).toBe("Models within this group: Gemini 4 Neon, Gemini 4 Argon")
    expect(gemini.buckets).toHaveLength(2)
    // Shorter window (5h) sorted before weekly
    expect(gemini.buckets[0]).toEqual({
      id: "gemini-5h",
      name: "Five Hour Limit Remaining",
      window: "5h",
      windowSeconds: 18_000,
      remainingFraction: 0.9449,
      remainingPercent: 94.5,
      usedPercent: 5.5,
      resetAt: "2026-12-01T13:27:59Z",
    })
    expect(gemini.buckets[1]).toEqual({
      id: "gemini-weekly",
      name: "Weekly Limit Remaining",
      window: "weekly",
      windowSeconds: 604_800,
      remainingFraction: 0.9855,
      remainingPercent: 98.6,
      usedPercent: 1.4,
      resetAt: "2026-12-08T08:27:59Z",
    })

    const thirdParty = snap.groups[1]
    expect(thirdParty.name).toBe("Claude and GPT models")
    expect(thirdParty.description).toBeNull()
    expect(thirdParty.buckets).toHaveLength(2)
    // Untouched 5h bucket has 1970-01-01T00:00:00Z -> normalized to null, default name filled
    expect(thirdParty.buckets[0]).toEqual({
      id: "3p-5h",
      name: "Five Hour Limit Remaining",
      window: "5h",
      windowSeconds: 18_000,
      remainingFraction: 1,
      remainingPercent: 100,
      usedPercent: 0,
      resetAt: null,
    })
    expect(thirdParty.buckets[1]).toEqual({
      id: "3p-weekly",
      name: "Weekly Limit Remaining",
      window: "weekly",
      windowSeconds: 604_800,
      remainingFraction: 1,
      remainingPercent: 100,
      usedPercent: 0,
      resetAt: "2026-12-02T06:39:49Z",
    })
  })

  test("parseWindowSeconds, normalizeResetAt, clamping, and warning-prefixed JSON recovery", () => {
    expect(parseWindowSeconds("5h")).toBe(18_000)
    expect(parseWindowSeconds("weekly")).toBe(604_800)
    expect(parseWindowSeconds("daily")).toBe(86_400)
    expect(parseWindowSeconds("30m")).toBe(1_800)
    expect(parseWindowSeconds("2d")).toBe(172_800)
    expect(parseWindowSeconds("unknown")).toBeNull()

    expect(normalizeResetAt("1970-01-01T00:00:00Z")).toBeNull()
    expect(normalizeResetAt("1970-01-01T00:00:00.000Z")).toBeNull()
    expect(normalizeResetAt("1969-12-31T23:59:59Z")).toBeNull()
    expect(normalizeResetAt("")).toBeNull()
    expect(normalizeResetAt("not-a-date")).toBeNull()
    expect(normalizeResetAt("2026-12-08T08:27:59Z")).toBe("2026-12-08T08:27:59Z")

    const noisyStdout =
      "Warning: experimental flag\n" +
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            planTier: "Google AI Pro",
            groups: [
              {
                name: "Test Pool",
                buckets: [
                  {
                    window: "5h",
                    remaining_fraction: 1.5,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                  {
                    window: "weekly",
                    remaining_fraction: -0.2,
                    reset_time: "2026-12-08T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      })

    const snap = parseAgyUsageOutput(noisyStdout, { fetchedAt: 1000 })
    expect(snap.planTier).toBe("Google AI Pro")
    expect(snap.groups[0].buckets[0].remainingFraction).toBe(1)
    expect(snap.groups[0].buckets[0].remainingPercent).toBe(100)
    expect(snap.groups[0].buckets[0].usedPercent).toBe(0)
    expect(snap.groups[0].buckets[0].resetAt).toBeNull()
    expect(snap.groups[0].buckets[1].remainingFraction).toBe(0)
    expect(snap.groups[0].buckets[1].remainingPercent).toBe(0)
    expect(snap.groups[0].buckets[1].usedPercent).toBe(100)
  })

  test("parseAgyUsageOutput throws typed AgyQuotaError on malformed JSON, invalid payload, and error status", () => {
    expect(() => parseAgyUsageOutput("")).toThrow(AgyQuotaError)
    try {
      parseAgyUsageOutput("{truncated")
    } catch (err) {
      expect(err).toBeInstanceOf(AgyQuotaError)
      expect((err as AgyQuotaError).code).toBe("malformed_json")
    }

    try {
      parseAgyUsageOutput(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: {} } }))
    } catch (err) {
      expect(err).toBeInstanceOf(AgyQuotaError)
      expect((err as AgyQuotaError).code).toBe("invalid_payload")
    }

    try {
      parseAgyUsageOutput(
        JSON.stringify({
          status: "ERROR",
          error: "User is not authenticated. Please sign in with agy.",
        }),
      )
    } catch (err) {
      expect(err).toBeInstanceOf(AgyQuotaError)
      expect((err as AgyQuotaError).code).toBe("auth_required")
    }

    try {
      parseAgyUsageOutput(
        JSON.stringify({
          status: "ERROR",
          error: "context deadline exceeded (--print-timeout)",
        }),
      )
    } catch (err) {
      expect(err).toBeInstanceOf(AgyQuotaError)
      expect((err as AgyQuotaError).code).toBe("timeout")
    }
  })

  test("informational quota groups survive without metered buckets and alongside them", () => {
    const info = { name: "Workspace", description: "Usage is shared\nacross the organization." }
    const snap = parseAgyUsageOutput(JSON.stringify({ command: { data: { groups: [info] } } }))
    const note = "Workspace: Usage is shared across the organization."
    expect(formatQuotaSummary(snap)).toBe(`Antigravity Quota: ${note}`)
    expect(formatQuotaMarkdown(snap)).toContain(note)
    expect(formatQuotaMarkdown(snap)).not.toMatch(/No quota|Remaining|⚠️|0%/)

    const mixed = parseAgyUsageOutput(JSON.stringify({
      command: { data: { groups: [info, { name: "Extra", buckets: [{ window: "5h", remaining_amount: 3 }] }] } },
    }))
    for (const text of [formatQuotaSummary(mixed), formatQuotaMarkdown(mixed)]) {
      expect(text).toContain(note)
      expect(text).toContain("3 remaining")
    }
  })

  test("formatQuotaMarkdown renders plan tier, bars, low-quota warning, and reset countdowns", () => {
    const now = Date.parse("2026-12-01T11:16:00Z")
    const snap = parseAgyUsageOutput(SAMPLE_LIVE_USAGE_JSON, {
      fetchedAt: now - 30_000,
      planTier: "Google AI Ultra",
    })
    const lowSnap = {
      ...snap,
      groups: [
        {
          ...snap.groups[0],
          buckets: [
            {
              ...snap.groups[0].buckets[0],
              remainingFraction: 0.15,
              remainingPercent: 15,
              usedPercent: 85,
            },
            snap.groups[0].buckets[1],
          ],
        },
        snap.groups[1],
      ],
    }

    const md = formatQuotaMarkdown(lowSnap, { cached: true, now })
    expect(md).toContain("### Antigravity Quota (Google AI Ultra)")
    expect(md).toContain("| Gemini Models | 5h | 15% ⚠️ | `██░░░░░░░░` | in 2h 11m |")
    expect(md).toContain("| Gemini Models | Weekly | 98.6% | `██████████` | in 6d 21h |")
    expect(md).toContain("| Claude and GPT models | 5h | 100% | `██████████` | — |")
    expect(md).toContain("Cached 30s ago")
    expect(md).toContain("/agy-usage refresh")
    expect(renderQuotaBar(0.5, 10)).toBe("█████░░░░░")
  })

  test("quota-format helpers handle window aliases, percent clamping, and countdown wording", () => {
    for (const [value, standard, compact] of [
      ["  5H ", "5h", "5h"],
      [" weekly ", "Weekly", "wk"],
      ["7D", "Weekly", "wk"],
      ["1W", "Weekly", "wk"],
      ["Week", "Week", "wk"],
      ["Daily", "Daily", "day"],
      ["1D", "Daily", "day"],
      ["24H", "Daily", "day"],
      ["Day", "Day", "day"],
      [" Custom ", "Custom", "Custom"],
      [" ", "Limit", "Limit"],
    ]) {
      expect(formatWindowLabel(value)).toBe(standard)
      expect(formatWindowLabel(value, { compact: true })).toBe(compact)
    }

    for (const [value, label] of [
      [-1, "0%"],
      [0, "0%"],
      [94.49, "94.5%"],
      [99.99, "100%"],
      [110, "100%"],
      [NaN, "0%"],
      [Infinity, "0%"],
      [-Infinity, "0%"],
    ] as const) {
      expect(formatQuotaPercent(value)).toBe(label)
    }

    const now = Date.parse("2026-12-01T12:00:00Z")
    for (const [resetAt, markdown, gui, compact] of [
      ["2026-12-03T14:37:00Z", "in 2d 2h", "resets in 2d 2h", "2d 2h"],
      ["2026-12-02T12:00:00Z", "in 1d", "resets in 1d", "1d"],
      ["2026-12-01T14:30:00Z", "in 2h 30m", "resets in 2h 30m", "2h 30m"],
      ["2026-12-01T14:00:00Z", "in 2h", "resets in 2h", "2h"],
      ["2026-12-01T12:03:00Z", "in 3m", "resets in 3m", "3m"],
      ["2026-12-01T12:00:38Z", "in <1m", "resets in <1m", "<1m"],
      ["2026-12-01T12:00:00Z", "soon", "resets soon", "soon"],
      ["2026-12-01T11:59:00Z", "soon", "resets soon", "soon"],
      ["1970-01-01T00:00:00Z", null, null, null],
      ["invalid", null, null, null],
      [null, null, null, null],
    ] as const) {
      expect(formatResetCountdown(resetAt, now)).toBe(markdown)
      expect(formatResetCountdown(resetAt, now, { prefix: "resets " })).toBe(gui)
      expect(formatResetCountdown(resetAt, now, { compact: true })).toBe(compact)
    }
  })

  test("formatQuotaSummary renders crisp single-line quota numbers, countdowns, low-quota marker, and empty fallback", () => {
    const now = Date.parse("2026-12-01T11:16:00Z")
    const snap = parseAgyUsageOutput(SAMPLE_LIVE_USAGE_JSON, {
      fetchedAt: now,
      planTier: "Google AI Ultra",
    })

    const summary = formatQuotaSummary(snap, { now })
    expect(summary).not.toContain("\n")
    expect(summary).toBe(
      "Antigravity Quota (Google AI Ultra): Gemini 5h 94.5% (2h 11m), wk 98.6% (6d 21h) · Claude/GPT 5h 100%, wk 100% (19h 23m)",
    )

    // Without plan tier + low quota warning + custom pool name
    const lowCustom = formatQuotaSummary(
      {
        fetchedAt: now,
        planTier: null,
        groups: [
          {
            name: "Gemini Models",
            description: null,
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                windowSeconds: 18_000,
                remainingFraction: 0.15,
                remainingPercent: 15,
                usedPercent: 85,
                resetAt: "2026-12-01T15:51:00Z",
              },
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                windowSeconds: 604_800,
                remainingFraction: 0.83,
                remainingPercent: 83,
                usedPercent: 17,
                resetAt: null,
              },
            ],
          },
          {
            name: "Custom Pool",
            description: null,
            buckets: [
              {
                id: "custom-daily",
                name: "Daily Limit Remaining",
                window: "daily",
                windowSeconds: 86_400,
                remainingFraction: 0.5,
                remainingPercent: 50,
                usedPercent: 50,
                resetAt: "2026-12-01T11:10:00Z",
              },
            ],
          },
        ],
      },
      { now },
    )
    expect(lowCustom).toBe(
      "Antigravity Quota: Gemini 5h 15% ⚠️ (4h 35m), wk 83% · Custom Pool day 50% (soon)",
    )

    // Empty buckets fallback
    expect(
      formatQuotaSummary({ fetchedAt: now, planTier: "Google AI Pro", groups: [] }, { now }),
    ).toBe("Antigravity Quota (Google AI Pro): No quota buckets returned")
    expect(formatQuotaSummary({ fetchedAt: now, planTier: null, groups: [] }, { now })).toBe(
      "Antigravity Quota: No quota buckets returned",
    )
  })
})

describe("AgyQuotaService caching, single-flight, env hygiene, and error handling", () => {
  test("passes exact args and scrubbed oauth env to runner", async () => {
    const calls: QuotaCommandRequest[] = []
    const svc = new AgyQuotaService({
      binaryPath: "/custom/bin/agy",
      cwd: "/tmp/work",
      env: {
        PATH: "/usr/bin",
        ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
        GEMINI_API_KEY: "stray-key-should-be-scrubbed",
        GOOGLE_API_KEY: "stray-google-key",
      },
      getPlanTier: () => "Google AI Ultra",
      runner: async (req) => {
        calls.push(req)
        return { stdout: SAMPLE_LIVE_USAGE_JSON, stderr: "", exitCode: 0 }
      },
    })

    const { snapshot, cached } = await svc.getSnapshot()
    expect(cached).toBe(false)
    expect(snapshot.planTier).toBe("Google AI Ultra")
    expect(calls).toHaveLength(1)
    expect(calls[0].binary).toBe("/custom/bin/agy")
    expect(calls[0].args).toEqual(["usage", "--json"])
    expect(calls[0].timeoutMs).toBe(20_000)
    expect(calls[0].cwd).toBe("/tmp/work")
    expect(calls[0].env.GEMINI_API_KEY).toBeUndefined()
    expect(calls[0].env.GOOGLE_API_KEY).toBeUndefined()
  })

  test("falls back to print-mode usage when an older agy rejects the subcommand", async () => {
    const calls: QuotaCommandRequest[] = []
    const svc = new AgyQuotaService({
      printTimeoutSeconds: 9,
      runner: async (req) => {
        calls.push(req)
        if (req.args[0] === "usage") {
          return {
            stdout: "",
            stderr: 'Error: unexpected argument "usage".\nPrompts are read only from -p/--print.',
            exitCode: 2,
          }
        }
        return { stdout: SAMPLE_LIVE_USAGE_JSON, stderr: "", exitCode: 0 }
      },
    })

    const { snapshot } = await svc.getSnapshot()
    expect(snapshot.groups).toHaveLength(2)
    expect(calls.map((call) => call.args)).toEqual([
      ["usage", "--json"],
      ["-p", "/usage", "--output-format", "json", "--print-timeout", "9s"],
    ])
    expect(calls[1].timeoutMs).toBe(14_000)
  })

  test("enforces TTL cache, force bypass, dynamic planTier upgrade, and single-flight deduplication", async () => {
    let clock = 1_000_000
    let tier: string | null = null
    let runnerCalls = 0
    let releaseFirst!: () => void

    const svc = new AgyQuotaService({
      ttlMs: 90_000,
      now: () => clock,
      getPlanTier: () => tier,
      runner: async () => {
        runnerCalls += 1
        if (runnerCalls === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r
          })
        }
        return { stdout: SAMPLE_LIVE_USAGE_JSON, stderr: "", exitCode: 0 }
      },
    })

    // Launch two concurrent calls -> single-flight coalesces them into 1 spawn
    const p1 = svc.getSnapshot()
    const p2 = svc.getSnapshot()
    expect(runnerCalls).toBe(1)
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.cached).toBe(false)
    expect(r2.cached).toBe(false)
    expect(r1.snapshot.planTier).toBeNull()

    // Within 90s TTL -> cached hit, and newly discovered planTier is surfaced immediately
    clock += 30_000
    tier = "Google AI Ultra"
    const r3 = await svc.getSnapshot()
    expect(r3.cached).toBe(true)
    expect(r3.snapshot.planTier).toBe("Google AI Ultra")
    expect(runnerCalls).toBe(1)

    // Force bypasses unexpired TTL cache
    const r4 = await svc.getSnapshot({ force: true })
    expect(r4.cached).toBe(false)
    expect(runnerCalls).toBe(2)

    // After TTL expires -> refetches automatically
    clock += 95_000
    const r5 = await svc.getSnapshot()
    expect(r5.cached).toBe(false)
    expect(runnerCalls).toBe(3)
  })

  test("maps ENOENT, timeout, auth errors, malformed JSON, and non-zero exits to clean AgyQuotaError codes", async () => {
    const cases: ReadonlyArray<{
      readonly name: string
      readonly result: QuotaCommandResult
      readonly expectedCode: AgyQuotaError["code"]
      readonly matchMessage: RegExp
    }> = [
      {
        name: "missing binary",
        result: { stdout: "", stderr: "", exitCode: null, errorCode: "ENOENT" },
        expectedCode: "missing_binary",
        matchMessage: /was not found.*AGY_BIN/i,
      },
      {
        name: "timeout",
        result: { stdout: "", stderr: "", exitCode: null, timedOut: true },
        expectedCode: "timeout",
        matchMessage: /timed out/i,
      },
      {
        name: "auth failure on stderr",
        result: {
          stdout: "",
          stderr: "Error: Not logged in. Please sign in with agy.",
          exitCode: 1,
        },
        expectedCode: "auth_required",
        matchMessage: /authentication required/i,
      },
      {
        name: "malformed JSON",
        result: { stdout: "not valid json", stderr: "", exitCode: 0 },
        expectedCode: "malformed_json",
        matchMessage: /parse JSON/i,
      },
      {
        name: "generic non-zero exit",
        result: { stdout: "", stderr: "unexpected backend failure", exitCode: 2 },
        expectedCode: "command_failed",
        matchMessage: /exited with code 2.*unexpected backend failure/i,
      },
      {
        name: "exitCode null spawn error (EACCES)",
        result: {
          stdout: "",
          stderr: "",
          exitCode: null,
          errorCode: "EACCES",
          errorMessage: "spawn /missing/agy EACCES",
        },
        expectedCode: "command_failed",
        matchMessage: /EACCES.*spawn \/missing\/agy EACCES/i,
      },
      {
        name: "exitCode null external signal error",
        result: {
          stdout: "",
          stderr: "",
          exitCode: null,
          errorMessage: "Command failed: killed by SIGKILL",
        },
        expectedCode: "command_failed",
        matchMessage: /Failed to run.*killed by SIGKILL/i,
      },
    ]

    for (const c of cases) {
      const calls: QuotaCommandRequest[] = []
      const svc = new AgyQuotaService({
        binaryPath: "/missing/agy",
        runner: async (req) => {
          calls.push(req)
          return c.result
        },
      })
      let caught: unknown
      try {
        await svc.getSnapshot()
      } catch (err) {
        caught = err
      }
      expect(caught, c.name).toBeInstanceOf(AgyQuotaError)
      expect((caught as AgyQuotaError).code, c.name).toBe(c.expectedCode)
      expect((caught as AgyQuotaError).message, c.name).toMatch(c.matchMessage)
      expect(calls.map((call) => call.args), c.name).toEqual([["usage", "--json"]])
    }
  })
})

describe("plan tier capture in ACP client & SessionBridgeManager", () => {
  test("extractAcpPlanTier reads _meta.antigravity.tier.name cleanly", () => {
    expect(
      extractAcpPlanTier({
        _meta: {
          antigravity: {
            tier: { name: "Google AI Ultra", id: "g1-ultra-tier", upgradeUri: "" },
          },
        },
      }),
    ).toBe("Google AI Ultra")
    expect(extractAcpPlanTier({ _meta: { antigravity: { tier: { name: "   " } } } })).toBeNull()
    expect(extractAcpPlanTier({})).toBeNull()
    expect(extractAcpPlanTier(null)).toBeNull()
  })

  test("SessionBridgeManager captures planTier from authenticate and session/new responses", async () => {
    const mock = makePluginMockCtx()
    const bridge1 = new SessionBridgeManager(mock.ctx, "/tmp/acp-quota-test", undefined, {
      createProc: (_opts: AcpProcessOptions) =>
        makeFakeProc({
          authResult: {
            _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier" } } },
          },
        }),
    })
    try {
      expect(bridge1.getPlanTier()).toBeNull()
      expect(bridge1.getState("ses-tier-1").planTier).toBeNull()

      await bridge1.warmSession("ses-tier-1")
      // Wait briefly for background warm start to install session
      for (let i = 0; i < 40 && !bridge1.getPlanTier(); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(bridge1.getPlanTier()).toBe("Google AI Ultra")
      expect(bridge1.getState("ses-tier-1").planTier).toBe("Google AI Ultra")
    } finally {
      await bridge1.disposeAll()
    }

    // Fallback: when authenticate returns no tier, capture from session/new response
    const bridge2 = new SessionBridgeManager(mock.ctx, "/tmp/acp-quota-test", undefined, {
      createProc: (_opts: AcpProcessOptions) =>
        makeFakeProc({
          authResult: {},
          newSessionResult: {
            sessionId: "acp-tier-sess-2",
            _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } },
          },
        }),
    })
    try {
      await bridge2.warmSession("ses-tier-2")
      for (let i = 0; i < 40 && !bridge2.getPlanTier(); i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(bridge2.getPlanTier()).toBe("Google AI Pro")
      expect(bridge2.getState("ses-tier-2").planTier).toBe("Google AI Pro")
    } finally {
      await bridge2.disposeAll()
    }
  })
})

describe("/agy-usage slash command & getUsage RPC integration", () => {
  test("index.ts wires /agy-usage and getUsage RPC sharing single-flight TTL cache", async () => {
    let runnerCalls = 0
    setQuotaRunnerForTests(async () => {
      runnerCalls += 1
      return { stdout: SAMPLE_LIVE_USAGE_JSON, stderr: "", exitCode: 0 }
    })

    const mock = makePluginMockCtx()
    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Scope.provide(scope)))

      const usageCmd = mock.commands.get("agy-usage")
      expect(usageCmd).toBeDefined()

      // First /agy-usage call runs live fetch
      await Effect.runPromise(
        usageCmd!.execute({
          sessionID: "ses-usage-1",
          prompt: { text: "/agy-usage" },
          delivery: "now",
        }),
      )
      expect(runnerCalls).toBe(1)
      const firstNotice = mock.notices.at(-1)
      expect(firstNotice?.resume).toBe(false)
      expect(firstNotice?.metadata).toEqual({ source: ACP_NOTICE_METADATA_SOURCE })
      expect(firstNotice?.description).toBeTruthy()
      expect(firstNotice?.description).not.toContain("\n")
      expect(firstNotice?.description).toContain("Antigravity Quota:")
      expect(firstNotice?.description).toContain("Gemini 5h 94.5%")
      expect(firstNotice?.description).toContain("wk 98.6%")
      expect(firstNotice?.description).toContain("Claude/GPT 5h 100%")
      expect(firstNotice?.text).toContain("### Antigravity Quota")
      expect(firstNotice?.text).toContain("Gemini Models")
      expect(firstNotice?.text).toContain("94.5%")
      expect(firstNotice?.text).toContain("Claude and GPT models")

      // RPC getUsage without force hits the shared 90s cache
      const handlers = mock.getRpcHandlers()
      const rpcCached = await Effect.runPromise(handlers.getUsage({}))
      expect(runnerCalls).toBe(1)
      expect(rpcCached.ok).toBe(true)
      expect(rpcCached.cached).toBe(true)
      expect(rpcCached.error).toBeNull()
      expect(rpcCached.snapshot?.groups).toHaveLength(2)

      // `/agy-usage refresh` bypasses cache
      await Effect.runPromise(
        usageCmd!.execute({
          sessionID: "ses-usage-1",
          prompt: { text: "/agy-usage refresh" },
          delivery: "now",
        }),
      )
      expect(runnerCalls).toBe(2)

      // RPC getUsage({ force: true }) bypasses cache
      const rpcForced = await Effect.runPromise(handlers.getUsage({ force: true }))
      expect(runnerCalls).toBe(3)
      expect(rpcForced.ok).toBe(true)
      expect(rpcForced.cached).toBe(false)

      // Invalid arg produces clean usage hint without spawning runner
      await Effect.runPromise(
        usageCmd!.execute({
          sessionID: "ses-usage-1",
          prompt: { text: "/agy-usage unknown" },
          delivery: "now",
        }),
      )
      expect(runnerCalls).toBe(3)
      const invalidNotice = mock.notices.at(-1)
      expect(invalidNotice?.text).toContain("Usage: /agy-usage [refresh | force]")
      expect(invalidNotice?.description).toContain("Usage: /agy-usage [refresh | force]")
      expect(invalidNotice?.metadata).toEqual({ source: ACP_NOTICE_METADATA_SOURCE })

      // Runner failure surfaces clean error in both /agy-usage and getUsage RPC
      setQuotaRunnerForTests(async () => ({
        stdout: "",
        stderr: "Not signed in. Run agy to authenticate.",
        exitCode: 1,
      }))
      const rpcErr = await Effect.runPromise(handlers.getUsage({ force: true }))
      expect(rpcErr.ok).toBe(false)
      expect(rpcErr.snapshot).toBeNull()
      expect(rpcErr.error).toMatch(/authentication required/i)

      await Effect.runPromise(
        usageCmd!.execute({
          sessionID: "ses-usage-1",
          prompt: { text: "/agy-usage force" },
          delivery: "now",
        }),
      )
      const errNotice = mock.notices.at(-1)
      expect(errNotice?.text).toContain("Antigravity quota check failed:")
      expect(errNotice?.text).toMatch(/authentication required/i)
      expect(errNotice?.description).toContain("Antigravity quota check failed:")
      expect(errNotice?.description).toMatch(/authentication required/i)
      expect(errNotice?.metadata).toEqual({ source: ACP_NOTICE_METADATA_SOURCE })
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
    }
  })

  test.skipIf(process.platform === "win32")("quota times out a child that ignores SIGTERM and can refresh again", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agy-quota-timeout-"))
    const binaryPath = join(directory, "agy")
    const pidFile = join(directory, "first.pid")
    let watchdog: ReturnType<typeof setTimeout> | undefined
    let firstSettled = false
    try {
      await writeFile(binaryPath, `#!/bin/sh
if [ ! -f first.pid ]; then
  trap '' TERM
  printf '%s\\n' "$$" > first.pid
  while :; do :; done
fi
printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"window":"5h","remaining_fraction":0.5}]}]}}}'
`)
      await chmod(binaryPath, 0o700)

      const service = new AgyQuotaService({ binaryPath, cwd: directory, processTimeoutMs: 500 })
      const first = service.getSnapshot().finally(() => { firstSettled = true })
      const deadline = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("quota process did not settle before the watchdog")), 2500)
      })
      await expect(Promise.race([first, deadline])).rejects.toMatchObject({ name: "AgyQuotaError", code: "timeout" })
      expect(await readFile(pidFile, "utf8")).toMatch(/^\d+\n$/)

      const next = await Promise.race([service.getSnapshot({ force: true }), deadline])
      expect(next.cached).toBe(false)
      expect(next.snapshot.groups[0]?.buckets[0]?.remainingPercent).toBe(50)
    } finally {
      clearTimeout(watchdog)
      try {
        if (!firstSettled) {
          const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim())
          if (pid > 0) {
            try {
              process.kill(pid, "SIGKILL")
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
            }
          }
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })
})
