import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import {
  buildModelCatalog,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpProcessOptions,
  type AcpPromptResult,
} from "../src/acp-client.js"
import { resolvePluginConfig } from "../src/config.js"
import { isNonRetryableAcpError } from "../src/history-sanitizer.js"
import pluginDef, {
  setModelDiscovererForTests,
} from "../src/index.js"
import {
  AgyQuotaError,
  parseAgyUsageOutput,
  setQuotaRunnerForTests,
} from "../src/quota.js"
import {
  SessionBridgeManager,
  formatNativeUsageMarkdown,
  formatNativeUsageSummary,
} from "../src/session-bridge.js"

function makeFakeCtx(cwd = "/tmp/agy-1-5-31-test"): any {
  const storage = new Map<string, unknown>()
  return {
    location: { directory: cwd },
    storage: {
      get: (k: string) => Effect.succeed(storage.get(k)),
      set: (k: string, v: unknown) =>
        Effect.sync(() => {
          storage.set(k, v)
        }),
      remove: (k: string) =>
        Effect.sync(() => {
          storage.delete(k)
        }),
    },
    session: {
      get: () => Effect.fail(new Error("not found")),
    },
    permission: {
      assert: () => Effect.void,
    },
    provider: {
      reload: () => Effect.void,
    },
  }
}

function makePluginMockCtx(cwd = "/tmp/agy-1-5-31-plugin-test") {
  const storage = new Map<string, unknown>()
  const commands = new Map<string, { name: string; description: string; execute: (input: any) => any }>()
  const notices: Array<{ sessionID: string; text: string; description?: string; metadata?: any; resume?: boolean }> = []
  let rpcHandlers: Record<string, (input: any) => any> = {}

  const ctx: any = {
    location: { directory: cwd },
    options: {},
    storage: {
      get: (k: string) => Effect.succeed(storage.get(k)),
      set: (k: string, v: unknown) =>
        Effect.sync(() => {
          storage.set(k, v)
        }),
      remove: (k: string) =>
        Effect.sync(() => {
          storage.delete(k)
        }),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: cwd } }),
      update: () => Effect.void,
      hook: () => Effect.sync(() => ({ dispose: Effect.void })),
      synthetic: (input: any) =>
        Effect.sync(() => {
          notices.push(input)
          return {}
        }),
    },
    provider: {
      transform: () => Effect.sync(() => ({ dispose: Effect.void })),
      reload: () => Effect.void,
    },
    aisdk: {
      hook: () => Effect.sync(() => ({ dispose: Effect.void })),
    },
    command: {
      transform: (fn: (editor: any) => void) =>
        Effect.sync(() => {
          fn({
            add: (cmd: any) => commands.set(cmd.name, cmd),
          })
          return { dispose: Effect.void }
        }),
    },
    rpc: {
      register: (_schema: any, handlers: Record<string, (input: any) => any>) =>
        Effect.sync(() => {
          rpcHandlers = handlers
          return { dispose: Effect.void, events: { emit: () => Effect.void } }
        }),
    },
    event: {
      subscribe: () => ({ pipe: () => Effect.void }),
    },
    permission: {
      assert: () => Effect.void,
    },
    logger: {
      info: () => Effect.void,
      warn: () => Effect.void,
      debug: () => Effect.void,
    },
  }

  return { ctx, commands, notices, getRpcHandlers: () => rpcHandlers }
}

async function readAllParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const out: any[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

function makeFakeProc(
  opts: AcpProcessOptions,
  config?: {
    readonly agentVersion?: string
    readonly planTier?: string | null
    readonly availableCommands?: ReadonlyArray<{ name: string; description?: string }>
    readonly failSetModelIds?: ReadonlySet<string>
    readonly failSetConfigModelIds?: ReadonlySet<string>
    readonly onPrompt?: (
      sid: string,
      blocks: readonly AcpContentBlock[],
      emit: (update: any) => void,
    ) => Promise<AcpPromptResult>
  },
) {
  let closed = false
  let sessionSeq = 0
  const setModelCalls: Array<{ sid: string; modelId: string }> = []
  const setConfigCalls: Array<{ sid: string; configId: string; value: string }> = []
  const promptCalls: Array<{ sid: string; blocks: readonly AcpContentBlock[] }> = []
  const cancelCalls: string[] = []

  const proc: any = {
    get isClosed() {
      return closed
    },
    get agentVersion() {
      return config?.agentVersion
    },
    get planTier() {
      return config?.planTier ?? null
    },
    get agentCapabilities() {
      return { mcpCapabilities: { http: true }, promptCapabilities: { image: true, audio: true, embeddedContext: true } }
    },
    supportsSystemPromptAppend: () => false,
    supportsAutoReview: () => false,
    supportsSessionFork: () => false,
    supportsHttpMcp: () => true,
    supportsAudioPrompt: () => true,
    supportsEmbeddedContextPrompt: () => true,
    supportsMultimodalResourcePrompt: () => true,
    initialize: async () => ({
      agentInfo: config?.agentVersion ? { version: config.agentVersion } : {},
      agentCapabilities: proc.agentCapabilities,
    }),
    authenticate: async () => undefined,
    newSession: async () => {
      const sid = `acp-ses-${++sessionSeq}`
      if (config?.availableCommands) {
        opts.onUpdate?.(sid, {
          sessionUpdate: "available_commands_update",
          availableCommands: config.availableCommands,
        })
      }
      return {
        sessionId: sid,
        ...(config?.planTier ? { _meta: { antigravity: { tier: { name: config.planTier } } } } : {}),
      }
    },
    resumeSession: async (p: { sessionId: string }) => {
      if (config?.availableCommands) {
        opts.onUpdate?.(p.sessionId, {
          sessionUpdate: "available_commands_update",
          availableCommands: config.availableCommands,
        })
      }
      return { sessionId: p.sessionId }
    },
    setModel: async (sid: string, modelId: string) => {
      setModelCalls.push({ sid, modelId })
      if (config?.failSetModelIds?.has(modelId)) {
        throw new Error(`Unsupported modelId: ${modelId}`)
      }
      return {}
    },
    setMode: async () => ({}),
    setConfigOption: async (sid: string, configId: string, value: string) => {
      setConfigCalls.push({ sid, configId, value })
      if (configId === "model" && config?.failSetConfigModelIds?.has(value)) {
        throw new Error(`Unsupported config model: ${value}`)
      }
      return {}
    },
    prompt: async (sid: string, blocks: readonly AcpContentBlock[]) => {
      promptCalls.push({ sid, blocks })
      if (config?.onPrompt) {
        return config.onPrompt(sid, blocks, (u) => opts.onUpdate?.(sid, u))
      }
      opts.onUpdate?.(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      })
      return { stopReason: "end_turn" }
    },
    notifyCancel: (sid: string) => {
      cancelCalls.push(sid)
    },
    closeSession: async () => undefined,
    dispose: async () => {
      closed = true
    },
    killImmediate: () => {
      closed = true
    },
    setModelCalls,
    setConfigCalls,
    promptCalls,
    cancelCalls,
  }
  return proc
}

afterEach(() => {
  setQuotaRunnerForTests(undefined)
  setModelDiscovererForTests(undefined)
})

describe("agy 1.5.31 model family default reasoning effort", () => {
  test("resolveAcpModelTarget distinguishes explicit variants from default selection", () => {
    const catalog = buildModelCatalog({
      configOptions: [
        {
          id: "model",
          currentValue: "gemini-4-carbon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          ],
        },
        {
          id: "thought_level",
          currentValue: "medium",
          options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
        },
      ],
      models: {
        currentModelId: "gemini-4-carbon-medium",
        availableModels: [
          { modelId: "gemini-4-neon-high" },
          { modelId: "gemini-4-neon-medium" },
          { modelId: "gemini-4-neon-low" },
          { modelId: "gemini-4-carbon-medium" },
          { modelId: "gemini-4-carbon-high" },
        ],
      },
    })

    expect(resolveAcpModelTarget(catalog, "gemini-4-neon")).toEqual({
      baseModelId: "gemini-4-neon",
      acpModelId: "gemini-4-neon-medium",
      thoughtLevel: "medium",
      explicitVariant: false,
    })
    expect(resolveAcpModelTarget(catalog, "gemini-4-neon", "")).toMatchObject({
      baseModelId: "gemini-4-neon",
      explicitVariant: false,
    })
    expect(resolveAcpModelTarget(catalog, "gemini-4-neon", "low")).toEqual({
      baseModelId: "gemini-4-neon",
      acpModelId: "gemini-4-neon-low",
      thoughtLevel: "low",
      explicitVariant: true,
    })
  })

  test("sends base model family ID on agy >= 1.5.31 when variant is unset, and explicit ID when selected", async () => {
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp/agy-1-5-31-effort", undefined, {
      pluginConfig: resolvePluginConfig({ defaultMode: "auto" }, {}),
      createProc: (opts) => {
        const p = makeFakeProc(opts, { agentVersion: "1.5.31" })
        procs.push(p)
        return p
      },
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      // 1. Default (no variant) -> sends base family ID `gemini-4-neon`
      const r1 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "ses-effort-1", "x-opencode-variant": "" },
      } as any)
      await readAllParts(r1.stream)
      expect(procs[0].setModelCalls.map((c: any) => c.modelId)).toEqual(["gemini-4-neon"])

      // 2. Same default model again -> cached, no redundant setModel call
      const r2 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi again" }] }],
        headers: { "x-opencode-session-id": "ses-effort-1", "x-opencode-variant": "" },
      } as any)
      await readAllParts(r2.stream)
      expect(procs[0].setModelCalls.map((c: any) => c.modelId)).toEqual(["gemini-4-neon"])

      // 3. Explicit variant -> sends `gemini-4-neon-low`
      const r3 = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "use low" }] }],
        headers: { "x-opencode-session-id": "ses-effort-1", "x-opencode-variant": "low" },
      } as any)
      await readAllParts(r3.stream)
      expect(procs[0].setModelCalls.map((c: any) => c.modelId)).toEqual([
        "gemini-4-neon",
        "gemini-4-neon-low",
      ])

      // 4. Switch to another model family without explicit variant -> sends `gemini-4-carbon`
      const lmCarbon = bridge.createLanguageModel("gemini-4-carbon")
      const r4 = await lmCarbon.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "switch" }] }],
        headers: { "x-opencode-session-id": "ses-effort-1", "x-opencode-variant": "" },
      } as any)
      await readAllParts(r4.stream)
      expect(procs[0].setModelCalls.map((c: any) => c.modelId)).toEqual([
        "gemini-4-neon",
        "gemini-4-neon-low",
        "gemini-4-carbon",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("falls back to setConfigOption(model) without forcing thought_level, then to defaultAcpModelId", async () => {
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp/agy-1-5-31-effort-fb", undefined, {
      pluginConfig: resolvePluginConfig({ defaultMode: "auto" }, {}),
      createProc: (opts) => {
        const p = makeFakeProc(opts, {
          agentVersion: "1.5.31",
          failSetModelIds: new Set(["gemini-4-neon"]),
        })
        procs.push(p)
        return p
      },
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-effort-fb", "x-opencode-variant": "" },
      } as any)
      await readAllParts(res.stream)
      expect(procs[0].setModelCalls.map((c: any) => c.modelId)).toEqual(["gemini-4-neon"])
      expect(procs[0].setConfigCalls).toEqual([
        { sid: "acp-ses-1", configId: "model", value: "gemini-4-neon" },
      ])
    } finally {
      await bridge.disposeAll()
    }

    // Legacy agy < 1.5.31 keeps sending defaultAcpModelId directly
    const legacyProcs: any[] = []
    const legacyBridge = new SessionBridgeManager(makeFakeCtx(), "/tmp/agy-1-5-30-effort", undefined, {
      pluginConfig: resolvePluginConfig({ defaultMode: "auto" }, {}),
      createProc: (opts) => {
        const p = makeFakeProc(opts, { agentVersion: "1.5.30" })
        legacyProcs.push(p)
        return p
      },
    })
    try {
      const lm = legacyBridge.createLanguageModel("gemini-4-carbon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-effort-legacy", "x-opencode-variant": "" },
      } as any)
      await readAllParts(res.stream)
      expect(legacyProcs[0].setModelCalls.map((c: any) => c.modelId)).toEqual(["gemini-4-carbon-medium"])
    } finally {
      await legacyBridge.disposeAll()
    }
  })
})

describe("agy 1.5.31 native ACP /usage command", () => {
  const SAMPLE_NATIVE_USAGE = [
    "### Session",
    "- Context: 12345 / 1048576 tokens (1%)",
    "- Total tokens: 24500",
    "",
    "### Quota",
    "- **Gemini Models**",
    "  - Weekly Limit Remaining: 76% (resets 2026-12-20 07:00 CST)",
    "  - Five Hour Limit Remaining: 96% (resets 2026-12-15 22:00 CST)",
    "- **Claude and GPT models**",
    "  - Weekly Limit Remaining: 100%",
    "  - Five Hour Limit Remaining: 100%",
  ].join("\n")

  test("formatNativeUsageMarkdown and formatNativeUsageSummary produce clean markdown and single-line summary", () => {
    const md = formatNativeUsageMarkdown(SAMPLE_NATIVE_USAGE, "Google AI Ultra")
    expect(md).toContain("### Antigravity Usage (Google AI Ultra)")
    expect(md).toContain("### Session")
    expect(md).toContain("12345 / 1048576 tokens (1%)")
    expect(md).toContain("`agy acp /usage`")

    const summary = formatNativeUsageSummary(SAMPLE_NATIVE_USAGE, "Google AI Ultra")
    expect(summary).not.toContain("\n")
    expect(summary).toContain("Antigravity Usage (Google AI Ultra):")
    expect(summary).toContain("Context 12345 / 1048576 tokens (1%)")
    expect(summary).toContain("Total 24500")
    expect(summary).toContain("Gemini wk 76%, 5h 96%")
    expect(summary).toContain("Claude/GPT wk 100%, 5h 100%")
  })

  test("queryNativeUsage runs /usage on idle live ACP session advertising usage and serializes against prompts", async () => {
    let releaseUsage!: () => void
    let triggerUsageStarted!: () => void
    const usageStarted = new Promise<void>((resolve) => {
      triggerUsageStarted = resolve
    })
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve
    })
    const order: string[] = []
    const procs: any[] = []

    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp/agy-1-5-31-usage", undefined, {
      pluginConfig: resolvePluginConfig({ defaultMode: "auto" }, {}),
      createProc: (opts) => {
        const p = makeFakeProc(opts, {
          agentVersion: "1.5.31",
          planTier: "Google AI Ultra",
          availableCommands: [
            { name: "compact", description: "Compact" },
            { name: "usage", description: "Show session token usage and account quota" },
          ],
          onPrompt: async (_sid, blocks, emit) => {
            const text = blocks[0]?.type === "text" ? blocks[0].text : ""
            if (text === "/usage") {
              order.push("usage:start")
              triggerUsageStarted()
              await usageGate
              emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: SAMPLE_NATIVE_USAGE },
              })
              order.push("usage:end")
              return { stopReason: "end_turn" }
            }
            order.push(`prompt:${text}`)
            emit({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "reply" },
            })
            return { stopReason: "end_turn" }
          },
        })
        procs.push(p)
        return p
      },
    })

    try {
      // No live session yet -> returns null so caller falls back to `agy usage --json`
      expect(await bridge.queryNativeUsage("ses-native-usage")).toBeNull()

      // Establish a live session with one turn
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const initTurn = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "seed" }] }],
        headers: { "x-opencode-session-id": "ses-native-usage" },
      } as any)
      await readAllParts(initTurn.stream)
      order.length = 0

      // Start /usage on the now-idle live session and concurrently dispatch a prompt;
      // the foreground prompt must wait for /usage to finish first.
      const usagePromise = bridge.queryNativeUsage("ses-native-usage")
      await usageStarted

      const nextTurnPromise = lm
        .doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "after-usage" }] }],
          headers: { "x-opencode-session-id": "ses-native-usage" },
        } as any)
        .then((r) => readAllParts(r.stream))

      await new Promise((r) => setTimeout(r, 20))
      expect(order).toEqual(["usage:start"])
      releaseUsage()

      const [usageResult] = await Promise.all([usagePromise, nextTurnPromise])
      expect(usageResult).not.toBeNull()
      expect(usageResult!.markdown).toContain("12345 / 1048576 tokens (1%)")
      expect(usageResult!.markdown).toContain("Google AI Ultra")
      expect(usageResult!.summary).not.toContain("\n")
      expect(usageResult!.summary).toContain("Gemini wk 76%, 5h 96%")
      expect(order).toEqual(["usage:start", "usage:end", "prompt:after-usage"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("queryNativeUsage returns null when usage command is not advertised on agy < 1.5.31", async () => {
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp/agy-1-5-30-no-usage", undefined, {
      pluginConfig: resolvePluginConfig({ defaultMode: "auto" }, {}),
      createProc: (opts) =>
        makeFakeProc(opts, {
          agentVersion: "1.5.30",
          availableCommands: [{ name: "compact", description: "Compact" }],
        }),
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const turn = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "seed" }] }],
        headers: { "x-opencode-session-id": "ses-no-usage" },
      } as any)
      await readAllParts(turn.stream)
      expect(await bridge.queryNativeUsage("ses-no-usage")).toBeNull()
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("agy 1.5.31 non-retryable media errors", () => {
  test("blocks outer OpenCode retries for invalid/unsupported/zero-duration media errors", () => {
    expect(isNonRetryableAcpError(new Error("INVALID_ARGUMENT: media payload rejected"))).toBe(true)
    expect(isNonRetryableAcpError(new Error("Rejected empty zero-duration MP4 video attachment"))).toBe(true)
    expect(isNonRetryableAcpError(new Error("Unsupported image format: image/bmp"))).toBe(true)
    expect(isNonRetryableAcpError(new Error("Video attachment exceeds maximum size limit"))).toBe(true)
    expect(isNonRetryableAcpError(new Error("Request failed with invalid-media error"))).toBe(true)
    expect(isNonRetryableAcpError({ statusCode: 400, message: "Bad Request" })).toBe(true)
    expect(isNonRetryableAcpError(new Error("API error (code 400): bad media"))).toBe(true)

    // Transient errors remain retryable
    expect(isNonRetryableAcpError(new Error("transient socket reset"))).toBe(false)
    expect(isNonRetryableAcpError({ statusCode: 503, message: "Service Unavailable" })).toBe(false)
    expect(isNonRetryableAcpError({ acpCode: -32603, message: "Session not found" })).toBe(false)
  })
})

describe("agy 1.5.31 quota eligibility messages & cache invalidation", () => {
  test("parseAgyUsageOutput surfaces account eligibility messages and safe https links", () => {
    const failedWithAppeal = JSON.stringify({
      status: "ERROR",
      command: {
        name: "usage",
        data: {
          eligibilityMessage: "Account requires age verification before using Antigravity.",
          verificationUrl: "https://myaccount.google.com/age-verification",
        },
      },
    })
    expect(() => parseAgyUsageOutput(failedWithAppeal)).toThrow(AgyQuotaError)
    try {
      parseAgyUsageOutput(failedWithAppeal)
    } catch (err: any) {
      expect(err.code).toBe("command_failed")
      expect(err.message).toContain("Account requires age verification")
      expect(err.message).toContain("https://myaccount.google.com/age-verification")
    }

    // Empty groups array with eligibility info surfaces a descriptive bucketless group
    const emptyGroupsWithEligibility = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          eligibilityMessage: "Your workspace license is pending activation.",
          appealUrl: "https://antigravity.google/support",
          groups: [],
        },
      },
    })
    const snap = parseAgyUsageOutput(emptyGroupsWithEligibility)
    expect(snap.groups).toHaveLength(1)
    expect(snap.groups[0].name).toBe("Account Eligibility")
    expect(snap.groups[0].description).toBe(
      "Your workspace license is pending activation. (https://antigravity.google/support)",
    )
    expect(snap.groups[0].buckets).toEqual([])

    // Unsafe non-https links are ignored
    const unsafeLinkPayload = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          eligibilityMessage: "Verification needed.",
          verificationUrl: "javascript:alert(1)",
          groups: [],
        },
      },
    })
    const safeSnap = parseAgyUsageOutput(unsafeLinkPayload)
    expect(safeSnap.groups[0].description).toBe("Verification needed.")
  })

  test("resetSession and reloadModels clear cached quota snapshots", async () => {
    let quotaCalls = 0
    setQuotaRunnerForTests(async () => {
      quotaCalls++
      return {
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9 }],
                },
              ],
            },
          },
        }),
        stderr: "",
        exitCode: 0,
      }
    })
    setModelDiscovererForTests(async () => [])

    const mock = makePluginMockCtx()
    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Scope.provide(scope)))
      const handlers = mock.getRpcHandlers()

      const first = await Effect.runPromise(handlers.getUsage({}))
      expect(first.ok).toBe(true)
      expect(first.cached).toBe(false)
      expect(quotaCalls).toBe(1)

      // Cached hit before reset
      const second = await Effect.runPromise(handlers.getUsage({}))
      expect(second.cached).toBe(true)
      expect(quotaCalls).toBe(1)

      // resetSession clears quota cache
      await Effect.runPromise(handlers.resetSession({ sessionID: "ses-reset-cache" }))
      const afterReset = await Effect.runPromise(handlers.getUsage({}))
      expect(afterReset.cached).toBe(false)
      expect(quotaCalls).toBe(2)

      // reloadModels clears quota cache
      await Effect.runPromise(handlers.reloadModels({}))
      const afterReload = await Effect.runPromise(handlers.getUsage({}))
      expect(afterReload.cached).toBe(false)
      expect(quotaCalls).toBe(3)
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
    }
  })
})
