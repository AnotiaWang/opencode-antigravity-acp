import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import type { AcpDiscoveredModel } from "../src/acp-client.js"
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  parseTokenLimit,
  resolveModelLimits,
  resolvePluginConfig,
} from "../src/config.js"
import pluginDef, { buildModelEntries } from "../src/index.js"
import { resetSharedCatalogForTests } from "../src/session-bridge.js"

const LIMIT_ENV_KEYS = [
  "ANTIGRAVITY_ACP_CONTEXT_LIMIT",
  "ANTIGRAVITY_ACP_CONTEXT_LIMITS",
  "ANTIGRAVITY_ACP_OUTPUT_LIMIT",
  "ANTIGRAVITY_ACP_OUTPUT_LIMITS",
] as const

describe("parseTokenLimit", () => {
  test("parses positive integers and human-friendly string formats", () => {
    expect(parseTokenLimit(200000)).toBe(200_000)
    expect(parseTokenLimit(1048576)).toBe(1_048_576)
    expect(parseTokenLimit("200000")).toBe(200_000)
    expect(parseTokenLimit(" 200000 ")).toBe(200_000)
    expect(parseTokenLimit("200k")).toBe(200_000)
    expect(parseTokenLimit("200K")).toBe(200_000)
    expect(parseTokenLimit("200 k")).toBe(200_000)
    expect(parseTokenLimit("1m")).toBe(1_000_000)
    expect(parseTokenLimit("1M")).toBe(1_000_000)
    expect(parseTokenLimit("1.5m")).toBe(1_500_000)
    expect(parseTokenLimit("1.5M")).toBe(1_500_000)
    expect(parseTokenLimit("0.5m")).toBe(500_000)
    expect(parseTokenLimit("128.5k")).toBe(128_500)
    expect(parseTokenLimit("128_000")).toBe(128_000)
    expect(parseTokenLimit("1_048_576")).toBe(1_048_576)
    expect(parseTokenLimit("1_000k")).toBe(1_000_000)
  })

  test("rejects zero, negative, non-finite, fractional bare numbers, and malformed values", () => {
    expect(parseTokenLimit(0)).toBeUndefined()
    expect(parseTokenLimit(-1)).toBeUndefined()
    expect(parseTokenLimit(-200_000)).toBeUndefined()
    expect(parseTokenLimit(Number.NaN)).toBeUndefined()
    expect(parseTokenLimit(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(parseTokenLimit(Number.NEGATIVE_INFINITY)).toBeUndefined()
    expect(parseTokenLimit(200.5)).toBeUndefined()
    expect(parseTokenLimit(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined()

    expect(parseTokenLimit("")).toBeUndefined()
    expect(parseTokenLimit("   ")).toBeUndefined()
    expect(parseTokenLimit("0")).toBeUndefined()
    expect(parseTokenLimit("0k")).toBeUndefined()
    expect(parseTokenLimit("-200k")).toBeUndefined()
    expect(parseTokenLimit("-1")).toBeUndefined()
    expect(parseTokenLimit("NaN")).toBeUndefined()
    expect(parseTokenLimit("Infinity")).toBeUndefined()
    expect(parseTokenLimit("-Infinity")).toBeUndefined()
    expect(parseTokenLimit("200.5")).toBeUndefined()
    expect(parseTokenLimit("200g")).toBeUndefined()
    expect(parseTokenLimit("200kb")).toBeUndefined()
    expect(parseTokenLimit("k")).toBeUndefined()
    expect(parseTokenLimit("m")).toBeUndefined()
    expect(parseTokenLimit(".5m")).toBeUndefined()
    expect(parseTokenLimit("128__000")).toBeUndefined()
    expect(parseTokenLimit("99999999999999999m")).toBeUndefined()
    expect(parseTokenLimit("0.0001k")).toBeUndefined()

    expect(parseTokenLimit(null)).toBeUndefined()
    expect(parseTokenLimit(undefined)).toBeUndefined()
    expect(parseTokenLimit(true)).toBeUndefined()
    expect(parseTokenLimit({})).toBeUndefined()
    expect(parseTokenLimit([200000])).toBeUndefined()
  })
})

describe("resolvePluginConfig token limits", () => {
  test("parses options and aliases for context and output limits", () => {
    const cfgPrimary = resolvePluginConfig(
      {
        contextLimit: "256k",
        modelContextLimit: "128k",
        contextLimits: {
          "claude-*": "200k",
          "gemini-*": 1_000_000,
          bad: "not-a-limit",
        },
        modelContextLimits: {
          "claude-*": "150k",
          "gpt-*": "128_000",
        },
        outputLimit: "32k",
        modelOutputLimit: "16k",
        outputLimits: {
          "claude-*": "16k",
        },
        modelOutputLimits: {
          "claude-*": "8k",
          "gemini-*": "64k",
        },
      },
      {},
    )

    expect(cfgPrimary.contextLimit).toBe(256_000)
    expect(cfgPrimary.contextLimits).toEqual({
      "claude-*": 200_000,
      "gemini-*": 1_000_000,
      "gpt-*": 128_000,
    })
    expect(cfgPrimary.outputLimit).toBe(32_000)
    expect(cfgPrimary.outputLimits).toEqual({
      "claude-*": 16_000,
      "gemini-*": 64_000,
    })

    const cfgAlias = resolvePluginConfig(
      {
        modelContextLimit: "512k",
        modelOutputLimit: "16384",
      },
      {},
    )
    expect(cfgAlias.contextLimit).toBe(512_000)
    expect(cfgAlias.outputLimit).toBe(16_384)
  })

  test("parses env vars in both JSON object and comma-separated pattern=value formats with env-over-options precedence", () => {
    const fromCsv = resolvePluginConfig(
      {
        contextLimit: "500k",
        contextLimits: {
          "Claude-*": "180k",
          "gpt-*": "128k",
        },
        outputLimit: "32k",
        outputLimits: {
          "claude-*": "16k",
          "gpt-*": "8k",
        },
      },
      {
        ANTIGRAVITY_ACP_CONTEXT_LIMIT: "400k",
        ANTIGRAVITY_ACP_CONTEXT_LIMITS: "claude-*=200k, gemini-*=1m, invalid_entry, foo=-10",
        ANTIGRAVITY_ACP_OUTPUT_LIMIT: "64k",
        ANTIGRAVITY_ACP_OUTPUT_LIMITS: "claude-*=24k,gemini-*-pro=32k",
      },
    )

    expect(fromCsv.contextLimit).toBe(400_000)
    // Env overrides `Claude-*` (case-insensitively) and merges with option `gpt-*`.
    expect(fromCsv.contextLimits).toEqual({
      "gpt-*": 128_000,
      "claude-*": 200_000,
      "gemini-*": 1_000_000,
    })
    expect(fromCsv.outputLimit).toBe(64_000)
    expect(fromCsv.outputLimits).toEqual({
      "claude-*": 24_000,
      "gpt-*": 8_000,
      "gemini-*-pro": 32_000,
    })

    const fromJson = resolvePluginConfig(
      {
        contextLimits: {
          "claude-*": "100k",
          "gpt-*": "128k",
        },
      },
      {
        ANTIGRAVITY_ACP_CONTEXT_LIMITS: JSON.stringify({
          "claude-*": "200k",
          "gemini-*": 1_500_000,
          __proto__: 999,
          constructor: 999,
        }),
        ANTIGRAVITY_ACP_OUTPUT_LIMITS: JSON.stringify({
          "gemini-*": "65_536",
        }),
      },
    )

    expect(fromJson.contextLimits).toEqual({
      "claude-*": 200_000,
      "gpt-*": 128_000,
      "gemini-*": 1_500_000,
    })
    expect(Object.prototype.hasOwnProperty.call(fromJson.contextLimits, "constructor")).toBe(false)
    expect(fromJson.outputLimits).toEqual({
      "gemini-*": 65_536,
    })
  })

  test("falls back gracefully when env values are invalid", () => {
    const cfg = resolvePluginConfig(
      {
        contextLimit: "200k",
        contextLimits: { "claude-*": "200k" },
        outputLimit: "16k",
      },
      {
        ANTIGRAVITY_ACP_CONTEXT_LIMIT: "not-valid",
        ANTIGRAVITY_ACP_CONTEXT_LIMITS: "{broken json",
        ANTIGRAVITY_ACP_OUTPUT_LIMIT: "0",
        ANTIGRAVITY_ACP_OUTPUT_LIMITS: "badpair,=100,foo=bar",
      },
    )

    expect(cfg.contextLimit).toBe(200_000)
    expect(cfg.contextLimits).toEqual({ "claude-*": 200_000 })
    expect(cfg.outputLimit).toBe(16_000)
    expect(cfg.outputLimits).toEqual({})
  })
})

describe("resolveModelLimits", () => {
  test("applies exact > more-specific wildcard > less-specific wildcard > global > built-in default", () => {
    const config = resolvePluginConfig(
      {
        contextLimit: "300k",
        contextLimits: {
          "*": "250k",
          "claude-*": "200k",
          "claude-opus-*": "500k",
          "claude-opus-5-5": "1m",
          "gemini-*": "1m",
          "gemini-*-pro": "1.5m",
        },
        outputLimit: "16k",
        outputLimits: {
          "claude-*": "32k",
          "claude-opus-5-5": "64k",
        },
      },
      {},
    )

    // 1. Exact match on model.id beats all wildcards
    expect(resolveModelLimits({ id: "claude-opus-5-5" }, config)).toEqual({
      context: 1_000_000,
      output: 64_000,
    })

    // Case-insensitive exact match fallback
    expect(resolveModelLimits({ id: "CLAUDE-OPUS-5-5" }, config)).toEqual({
      context: 1_000_000,
      output: 64_000,
    })

    // 2. More-specific wildcard (`claude-opus-*`, 12 literal chars) beats `claude-*` (7) and `*` (0)
    expect(resolveModelLimits({ id: "claude-opus-4-6" }, config)).toEqual({
      context: 500_000,
      output: 32_000,
    })

    // Less-specific wildcard (`claude-*`) beats `*`
    expect(resolveModelLimits({ id: "claude-sonnet-5-5" }, config)).toEqual({
      context: 200_000,
      output: 32_000,
    })

    // `gemini-*-pro` (11 literal chars) beats `gemini-*` (7)
    expect(resolveModelLimits({ id: "gemini-3-pro" }, config)).toEqual({
      context: 1_500_000,
      output: 16_000,
    })

    // `gemini-*` matches flash; output falls back to global outputLimit (16k)
    expect(resolveModelLimits({ id: "gemini-3.8-flash" }, config)).toEqual({
      context: 1_000_000,
      output: 16_000,
    })

    // Catch-all `*` matches unmatched model
    expect(resolveModelLimits({ id: "gpt-oss-120b-medium" }, config)).toEqual({
      context: 250_000,
      output: 16_000,
    })
  })

  test("prefers exact case match over case-insensitive match when both exist", () => {
    const config = {
      ...resolvePluginConfig(undefined, {}),
      contextLimits: {
        "claude-opus": 100_000,
        "Claude-Opus": 200_000,
      },
    }
    expect(resolveModelLimits({ id: "Claude-Opus" }, config).context).toBe(200_000)
    expect(resolveModelLimits({ id: "claude-opus" }, config).context).toBe(100_000)
  })

  test("matches wildcards against model.family when model.id does not match, and breaks ties cleanly", () => {
    const config = resolvePluginConfig(
      {
        contextLimits: {
          "claude-*": "200k",
          "claude-opus-*": "400k",
          "*custom*": "128k",
          "custom-*": "256k",
        },
      },
      {},
    )

    // Family fallback: id doesn't match `claude-*`, family does
    expect(
      resolveModelLimits({ id: "alias-model", family: "claude-opus-5-5" }, config).context,
    ).toBe(400_000)

    // Equal literal count (7 chars vs 6 chars, wait: test exact equal literal count!)
    const tieConfig = resolvePluginConfig(
      {
        contextLimits: {
          "*alpha*": "100k",
          "alpha*": "200k",
        },
      },
      {},
    )
    // Both have 5 literal chars (`alpha`); `alpha*` has fewer wildcards (1 vs 2)
    expect(resolveModelLimits({ id: "alpha-1" }, tieConfig).context).toBe(200_000)

    // Equal literal count: id match beats family-only match
    const idVsFamilyConfig = resolvePluginConfig(
      {
        contextLimits: {
          "fam-*": "150k",
          "mod-*": "250k",
        },
      },
      {},
    )
    expect(resolveModelLimits({ id: "mod-x", family: "fam-x" }, idVsFamilyConfig).context).toBe(
      250_000,
    )
  })

  test("falls back to global limits and built-in defaults (1048576 / 65536)", () => {
    const emptyConfig = resolvePluginConfig(undefined, {})
    expect(resolveModelLimits({ id: "any-model" }, emptyConfig)).toEqual({
      context: DEFAULT_CONTEXT_LIMIT,
      output: DEFAULT_OUTPUT_LIMIT,
    })
    expect(DEFAULT_CONTEXT_LIMIT).toBe(1_048_576)
    expect(DEFAULT_OUTPUT_LIMIT).toBe(65_536)

    const globalOnly = resolvePluginConfig({ contextLimit: "200k", outputLimit: "16k" }, {})
    expect(resolveModelLimits({ id: "any-model" }, globalOnly)).toEqual({
      context: 200_000,
      output: 16_000,
    })
  })
})

describe("buildModelEntries and ctx.provider.transform integration", () => {
  let savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    resetSharedCatalogForTests()
    savedEnv = {}
    for (const key of LIMIT_ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    resetSharedCatalogForTests()
    for (const key of LIMIT_ENV_KEYS) {
      const prev = savedEnv[key]
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  })

  test("buildModelEntries applies resolved limits per discovered model", () => {
    const models: AcpDiscoveredModel[] = [
      {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        family: "claude-opus-5-5",
        defaultAcpModelId: "claude-opus-5-5-medium",
        variants: [{ id: "medium", acpModelId: "claude-opus-5-5-medium" }],
      },
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        family: "gemini-4-neon",
        defaultAcpModelId: "gemini-4-neon-high",
        variants: [],
      },
      {
        id: "gpt-oss-120b-medium",
        name: "GPT-OSS 120B",
        family: "gpt-oss-120b-medium",
        defaultAcpModelId: "gpt-oss-120b-medium",
        variants: [],
      },
    ]

    const config = resolvePluginConfig(
      {
        contextLimit: "256k",
        contextLimits: {
          "claude-*": "200k",
          "gemini-*": "1m",
        },
        outputLimits: {
          "claude-*": "32k",
        },
      },
      {},
    )

    const entries = buildModelEntries(models, "gen-1", config)
    const byId = new Map(entries.map((e) => [e.id, e]))

    expect(byId.get("claude-opus-5-5")?.limit).toEqual({
      context: 200_000,
      output: 32_000,
    })
    expect(byId.get("gemini-4-neon")?.limit).toEqual({
      context: 1_000_000,
      output: 65_536,
    })
    expect(byId.get("gpt-oss-120b-medium")?.limit).toEqual({
      context: 256_000,
      output: 65_536,
    })
  })

  test("plugin ctx.provider.transform registers configured per-model context and output limits", async () => {
    const cachedModels: AcpDiscoveredModel[] = [
      {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        family: "claude-sonnet-5-5",
        defaultAcpModelId: "claude-sonnet-5-5-medium",
        variants: [],
      },
      {
        id: "gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        family: "gemini-4-hydrogen",
        defaultAcpModelId: "gemini-4-hydrogen-high",
        variants: [],
      },
      {
        id: "gpt-oss-120b-medium",
        name: "GPT-OSS 120B",
        family: "gpt-oss-120b-medium",
        defaultAcpModelId: "gpt-oss-120b-medium",
        variants: [],
      },
    ]

    const store = new Map<string, unknown>([
      [
        "antigravity-acp:model-catalog:v1",
        {
          updatedAt: Date.now(),
          models: cachedModels,
        },
      ],
    ])

    process.env.ANTIGRAVITY_ACP_CONTEXT_LIMITS = "gemini-*=1.5m"

    let registeredProvider: any
    let transformFn: ((editor: any) => void) | undefined

    const runTransform = () => {
      transformFn?.({
        get: () => registeredProvider,
        remove: () => {
          registeredProvider = undefined
        },
        add: (provider: any) => {
          registeredProvider = provider
        },
      })
    }

    const ctx: any = {
      location: { directory: "/tmp/acp-context-limit-test" },
      options: {
        contextLimit: "300k",
        contextLimits: {
          "claude-*": "200k",
          "gemini-*": "1m",
        },
        outputLimit: "16k",
        outputLimits: {
          "claude-sonnet-5-5": "32k",
        },
      },
      storage: {
        get: (key: string) => Effect.sync(() => store.get(key)),
        set: (key: string, val: unknown) =>
          Effect.sync(() => {
            store.set(key, val)
          }),
        remove: (key: string) =>
          Effect.sync(() => {
            store.delete(key)
          }),
      },
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-context-limit-test" } }),
        update: () => Effect.void,
        synthetic: () => Effect.succeed({}),
        hook: () => Effect.sync(() => ({ dispose: Effect.void })),
      },
      permission: { assert: () => Effect.void },
      provider: {
        transform: (cb: (editor: any) => void) =>
          Effect.sync(() => {
            transformFn = cb
            runTransform()
            return { dispose: Effect.void }
          }),
        reload: () =>
          Effect.sync(() => {
            runTransform()
          }),
      },
      aisdk: { hook: () => Effect.sync(() => ({ dispose: Effect.void })) },
      rpc: { register: () => Effect.sync(() => ({ dispose: Effect.void })) },
      event: { subscribe: () => ({ pipe: () => Effect.void }) },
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
            cb({ add: () => {} })
            return { dispose: Effect.void }
          }),
      },
    }

    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(pluginDef.effect(ctx).pipe(Scope.provide(scope)))

      expect(registeredProvider).toBeDefined()
      expect(registeredProvider.models).toHaveLength(3)
      const byId = new Map<string, any>(registeredProvider.models.map((m: any) => [m.id, m]))

      expect(byId.get("claude-sonnet-5-5")?.limit).toEqual({
        context: 200_000,
        output: 32_000,
      })
      // Env `gemini-*=1.5m` overrode option `gemini-*=1m`
      expect(byId.get("gemini-4-hydrogen")?.limit).toEqual({
        context: 1_500_000,
        output: 16_000,
      })
      // Global fallback from options (`contextLimit: "300k"`, `outputLimit: "16k"`)
      expect(byId.get("gpt-oss-120b-medium")?.limit).toEqual({
        context: 300_000,
        output: 16_000,
      })

      // Re-running provider.reload() (as onCatalogChanged does) keeps configured limits applied.
      await Effect.runPromise(ctx.provider.reload())
      const reloadedById = new Map<string, any>(
        registeredProvider.models.map((m: any) => [m.id, m]),
      )
      expect(reloadedById.get("claude-sonnet-5-5")?.limit).toEqual({
        context: 200_000,
        output: 32_000,
      })
      expect(reloadedById.get("gemini-4-hydrogen")?.limit).toEqual({
        context: 1_500_000,
        output: 16_000,
      })
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
    }
  })
})
