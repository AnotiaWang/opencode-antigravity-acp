import { describe, expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import path from "node:path"
import {
  buildAgySpawnArgs,
  type AcpProcessOptions,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import {
  normalizeExtraDirs,
  parseAcpMode,
  parseMcpPassthroughMode,
  resolvePluginConfig,
  toAcpMcpServer,
} from "../src/config.js"
import {
  normalizeMcpServerName,
  normalizeMcpUrl,
  normalizeStdioSignature,
  type AgyMcpServerDescriptor,
} from "../src/agy-mcp-discovery.js"
import {
  ACP_PROVIDER_ID,
  TEXT_ONLY_HANDOFF_HEADER,
  buildLocalCompactionSummary,
  isNonRetryableAcpError,
} from "../src/history-sanitizer.js"
import pluginDef from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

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

function makeMockCtx(
  initialStorage: Record<string, any> = {},
  extra: {
    readonly options?: Record<string, unknown>
    readonly worktrees?: readonly string[]
  } = {},
) {
  const store = new Map<string, any>(Object.entries(initialStorage))
  const hooks = new Map<string, Array<(input: any) => Effect.Effect<void>>>()
  const commands = new Map<string, { name: string; description?: string; execute: (input: any) => Effect.Effect<void, unknown> }>()
  const notices: Array<{ sessionID: string; text: string; resume?: boolean }> = []
  let mcpEntries: Array<[string, any]> = []
  let mcpTransformCb: ((editor: any) => void) | undefined

  const ctx: any = {
    location: { directory: "/tmp/acp-enhancements-test" },
    options: extra.options ?? {},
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
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-enhancements-test" } }),
      update: () => Effect.void,
      synthetic: (input: any) =>
        Effect.sync(() => {
          notices.push(input)
          return {}
        }),
      hook: (name: string, cb: (input: any) => Effect.Effect<void>) =>
        Effect.sync(() => {
          const list = hooks.get(name) ?? []
          list.push(cb)
          hooks.set(name, list)
          return { dispose: Effect.void }
        }),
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
      register: () => Effect.sync(() => ({ dispose: Effect.void })),
    },
    event: {
      subscribe: () => ({ pipe: () => Effect.void }),
    },
    mcp: {
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          mcpTransformCb = cb
          cb({ list: () => mcpEntries })
          return { dispose: Effect.void }
        }),
    },
    command: {
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          cb({
            add: (def: any) => {
              commands.set(def.name, def)
            },
          })
          return { dispose: Effect.void }
        }),
    },
    worktree: extra.worktrees
      ? {
          list: () =>
            Effect.succeed({
              data: extra.worktrees!.map((dir) => ({ directory: dir })),
            }),
        }
      : undefined,
  }

  return {
    ctx,
    store,
    hooks,
    commands,
    notices,
    setMcps(entries: Array<[string, any]>) {
      mcpEntries = entries
      mcpTransformCb?.({ list: () => mcpEntries })
    },
  }
}

function makeFakeProc(overrides: {
  readonly onSetMode?: (sid: string, mode: string) => void
  readonly onNewSession?: (params: any) => any
  readonly onResumeSession?: (params: any) => any
  readonly onPrompt?: (sid: string, blocks: any[]) => Promise<any>
} = {}) {
  const setModeCalls: Array<{ sid: string; mode: string }> = []
  const newSessionCalls: any[] = []
  const resumeSessionCalls: any[] = []
  const promptCalls: Array<{ sid: string; blocks: any[] }> = []
  let seq = 0
  const proc: any = {
    isClosed: false,
    disposed: false,
    setModeCalls,
    newSessionCalls,
    resumeSessionCalls,
    promptCalls,
    initialize: async () => ({}),
    authenticate: async () => ({}),
    newSession: async (params: any) => {
      newSessionCalls.push(params)
      return overrides.onNewSession?.(params) ?? { sessionId: `acp-sess-${++seq}` }
    },
    resumeSession: async (params: any) => {
      resumeSessionCalls.push(params)
      if (overrides.onResumeSession) return overrides.onResumeSession(params)
      return { sessionId: params.sessionId }
    },
    setModel: async () => {},
    setConfigOption: async () => {},
    setMode: async (sid: string, mode: string) => {
      setModeCalls.push({ sid, mode })
      overrides.onSetMode?.(sid, mode)
    },
    prompt: async (sid: string, blocks: any[]) => {
      promptCalls.push({ sid, blocks })
      return overrides.onPrompt?.(sid, blocks) ?? { stopReason: "end_turn" }
    },
    closeSession: async () => {},
    cancel: async () => {},
    notifyCancel: () => {},
    dispose: async () => {
      proc.disposed = true
      proc.isClosed = true
    },
  }
  return proc
}

describe("Plugin config, spawn args, and MCP conversion", () => {
  test("resolvePluginConfig keeps turbo and sandbox off by default and honors env precedence", () => {
    expect(resolvePluginConfig(undefined, {})).toEqual({
      turbo: false,
      sandbox: false,
      extraDirs: [],
      passthroughMcpServers: [],
      mcpPassthroughMode: "manual",
      defaultMode: "auto",
      steerEnabled: true,
    })

    const fromOptions = resolvePluginConfig(
      {
        turbo: true,
        sandbox: true,
        extraDirs: ["/repo/a", "/repo/b"],
        passthroughMcpServers: ["context7", "github"],
      },
      {},
    )
    expect(fromOptions).toEqual({
      turbo: true,
      sandbox: true,
      extraDirs: ["/repo/a", "/repo/b"],
      passthroughMcpServers: ["context7", "github"],
      mcpPassthroughMode: "manual",
      defaultMode: "turbo",
      steerEnabled: true,
    })

    const envOverride = resolvePluginConfig(
      { turbo: true, sandbox: true, mcpPassthroughMode: "all" },
      {
        ANTIGRAVITY_ACP_TURBO: "0",
        ANTIGRAVITY_ACP_SANDBOX: "off",
        ANTIGRAVITY_ACP_ADD_DIRS: `/x${path.delimiter}/y`,
        ANTIGRAVITY_ACP_MCP_SERVERS: "linear, context7",
        ANTIGRAVITY_ACP_MCP_MODE: "non-duplicate",
      },
    )
    expect(envOverride).toEqual({
      turbo: false,
      sandbox: false,
      extraDirs: ["/x", "/y"],
      passthroughMcpServers: ["linear", "context7"],
      mcpPassthroughMode: "dedup",
      defaultMode: "auto",
      steerEnabled: true,
    })
  })

  test("parseMcpPassthroughMode and resolvePluginConfig support friendly aliases and shorthands", () => {
    expect(parseMcpPassthroughMode("off")).toBe("off")
    expect(parseMcpPassthroughMode("none")).toBe("off")
    expect(parseMcpPassthroughMode("manual")).toBe("manual")
    expect(parseMcpPassthroughMode("selected")).toBe("manual")
    expect(parseMcpPassthroughMode("dedup")).toBe("dedup")
    expect(parseMcpPassthroughMode("non-duplicate")).toBe("dedup")
    expect(parseMcpPassthroughMode("unique")).toBe("dedup")
    expect(parseMcpPassthroughMode("auto")).toBe("dedup")
    expect(parseMcpPassthroughMode("all")).toBe("all")
    expect(parseMcpPassthroughMode("*")).toBe("all")
    expect(parseMcpPassthroughMode("bogus")).toBeUndefined()

    expect(resolvePluginConfig({ mcpMode: "unique" }, {}).mcpPassthroughMode).toBe("dedup")
    expect(resolvePluginConfig({ passthroughMcpServers: ["*"] }, {})).toMatchObject({
      mcpPassthroughMode: "all",
      passthroughMcpServers: [],
    })
    expect(resolvePluginConfig({}, { ANTIGRAVITY_ACP_MCP_SERVERS: "non-duplicate" })).toMatchObject({
      mcpPassthroughMode: "dedup",
      passthroughMcpServers: [],
    })
    expect(
      resolvePluginConfig(
        { passthroughMcpServers: ["all"] },
        { ANTIGRAVITY_ACP_MCP_MODE: "off" },
      ),
    ).toMatchObject({
      mcpPassthroughMode: "off",
      passthroughMcpServers: [],
    })
  })

  test("buildAgySpawnArgs includes --sandbox and --dangerously-skip-permissions only when requested", () => {
    expect(buildAgySpawnArgs()).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--disable-telemetry",
    ])
    expect(buildAgySpawnArgs({ sandbox: true })).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--disable-telemetry",
      "--sandbox",
    ])
    expect(
      buildAgySpawnArgs({
        dangerouslySkipPermissions: true,
        sandbox: false,
        extraDirs: ["/extra/one", "/extra/two"],
      }),
    ).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--disable-telemetry",
      "--dangerously-skip-permissions",
      "--add-dir",
      "/extra/one",
      "--add-dir",
      "/extra/two",
    ])
  })

  test("parseAcpMode and normalizeExtraDirs handle aliases and deduplication", () => {
    expect(parseAcpMode("turbo")).toBe("turbo")
    expect(parseAcpMode("YOLO")).toBe("turbo")
    expect(parseAcpMode("accept_edits")).toBe("accept-edits")
    expect(parseAcpMode("ask")).toBe("default")
    expect(parseAcpMode("")).toBe("default")
    expect(parseAcpMode("plan")).toBe("plan")
    expect(parseAcpMode("unknown")).toBeUndefined()

    expect(
      normalizeExtraDirs(["/repo/main", "/repo/extra", "/repo/extra/", "../sibling"], "/repo/main"),
    ).toEqual([path.resolve("/repo/extra"), path.resolve("/repo/sibling")])
  })

  test("toAcpMcpServer converts local stdio and remote HTTP OpenCode MCP configs", () => {
    expect(
      toAcpMcpServer("context7", {
        type: "remote",
        url: "https://mcp.context7.com/mcp",
        headers: { Authorization: "Bearer secret" },
      }),
    ).toEqual({
      type: "http",
      name: "context7",
      url: "https://mcp.context7.com/mcp",
      headers: [{ name: "Authorization", value: "Bearer secret" }],
    })

    expect(
      toAcpMcpServer("fs", {
        type: "local",
        command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        environment: { LOG_LEVEL: "warn" },
      }),
    ).toEqual({
      name: "fs",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      env: [{ name: "LOG_LEVEL", value: "warn" }],
    })

    expect(toAcpMcpServer("off", { type: "remote", url: "https://x.test", disabled: true })).toBeUndefined()
    expect(toAcpMcpServer("empty", { type: "local", command: [] })).toBeUndefined()
  })
})

describe("Turbo mode, sandbox, --add-dir, and current_mode_update", () => {
  test("turbo config launches with --dangerously-skip-permissions, keeps sandbox off, and avoids setMode('auto')", async () => {
    const spawnOpts: AcpProcessOptions[] = []
    const procs: any[] = []
    const { ctx } = makeMockCtx({}, { worktrees: ["/tmp/wt-1", "/tmp/acp-enhancements-test"] })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig({
        turbo: true,
        extraDirs: ["/tmp/extra-lib"],
      }, {}),
      createProc: (opts) => {
        spawnOpts.push(opts)
        const p = makeFakeProc()
        procs.push(p)
        return p
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-turbo" },
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          } as any)
        ).stream,
      )

      expect(spawnOpts).toHaveLength(1)
      expect(spawnOpts[0].dangerouslySkipPermissions).toBe(true)
      expect(spawnOpts[0].sandbox).toBe(false)
      expect(spawnOpts[0].extraDirs).toEqual([
        path.resolve("/tmp/extra-lib"),
        path.resolve("/tmp/wt-1"),
      ])
      // Must send "default" rather than "auto" so agy does not auto-enable terminal sandbox.
      expect(procs[0].setModeCalls).toEqual([{ sid: "acp-sess-1", mode: "default" }])
      expect(bridge.getState("ses-turbo").mode).toBe("turbo")
      expect(bridge.getState("ses-turbo").sandboxEnabled).toBe(false)

      // Permission requests are auto-allowed in turbo mode without hitting ctx.permission.assert.
      const outcome = await spawnOpts[0].onPermissionRequest!({
        toolCall: { name: "run_command", kind: "execute" },
        options: [{ optionId: "allow-once", kind: "allow_once" }],
      })
      expect(outcome).toEqual({ outcome: "selected", optionId: "allow-once" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("switching into and out of turbo mode respawns with updated flag and hands off history", async () => {
    const spawnOpts: AcpProcessOptions[] = []
    const procs: any[] = []
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      createProc: (opts) => {
        spawnOpts.push(opts)
        const p = makeFakeProc()
        procs.push(p)
        return p
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "ses-switch-turbo" }
      const turn1Prompt = [{ role: "user", content: [{ type: "text", text: "first message" }] }]
      await readAllParts((await lm.doStream({ headers, prompt: turn1Prompt } as any)).stream)
      expect(spawnOpts[0].dangerouslySkipPermissions).toBe(false)

      await bridge.setMode("ses-switch-turbo", "turbo")
      expect(procs[0].disposed).toBe(true)

      const turn2Prompt = [
        ...turn1Prompt,
        {
          role: "assistant",
          content: [{ type: "text", text: "first answer" }],
          providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "second message" }] },
      ]
      await readAllParts((await lm.doStream({ headers, prompt: turn2Prompt } as any)).stream)

      expect(spawnOpts).toHaveLength(2)
      expect(spawnOpts[1].dangerouslySkipPermissions).toBe(true)
      expect(procs[1].promptCalls[0].blocks[0].text).toContain(TEXT_ONLY_HANDOFF_HEADER)
      expect(procs[1].promptCalls[0].blocks[0].text).toContain("first message")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("current_mode_update syncs mode back to session state while preserving turbo baseline", async () => {
    const callbacks: Array<(sid: string, update: AcpSessionUpdate) => void> = []
    const changed: string[] = []
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(
      ctx,
      "/tmp/acp-enhancements-test",
      (sid) => changed.push(sid),
      {
        pluginConfig: resolvePluginConfig({ turbo: true }, {}),
        createProc: (opts) => {
          callbacks.push(opts.onUpdate!)
          return makeFakeProc()
        },
      },
    )

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-mode-sync" },
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          } as any)
        ).stream,
      )
      expect(bridge.getState("ses-mode-sync").mode).toBe("turbo")

      // agy echoing baseline "default" while in turbo must not clobber turbo.
      callbacks[0]("acp-sess-1", { sessionUpdate: "current_mode_update", currentModeId: "default" })
      expect(bridge.getState("ses-mode-sync").mode).toBe("turbo")

      // Switching to "plan" updates mode and notifies listeners.
      callbacks[0]("acp-sess-1", { sessionUpdate: "current_mode_update", currentModeId: "plan" })
      expect(bridge.getState("ses-mode-sync").mode).toBe("plan")
      expect(changed).toContain("ses-mode-sync")

      // Switching to "accept-edits" syncs cleanly too.
      callbacks[0]("acp-sess-1", { sessionUpdate: "current_mode_update", modeId: "accept_edits" })
      expect(bridge.getState("ses-mode-sync").mode).toBe("accept-edits")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("leaving turbo after current_mode_update('plan') still respawns without --dangerously-skip-permissions", async () => {
    const callbacks: Array<(sid: string, update: AcpSessionUpdate) => void> = []
    const spawnOpts: AcpProcessOptions[] = []
    const procs: any[] = []
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig({ turbo: true }, {}),
      createProc: (opts) => {
        spawnOpts.push(opts)
        callbacks.push(opts.onUpdate!)
        const p = makeFakeProc()
        procs.push(p)
        return p
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "ses-turbo-plan-exit" }
      await readAllParts(
        (
          await lm.doStream({
            headers,
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
          } as any)
        ).stream,
      )
      expect(spawnOpts[0].dangerouslySkipPermissions).toBe(true)

      // agy switches to plan mode mid-session while still running the turbo proc.
      callbacks[0]("acp-sess-1", { sessionUpdate: "current_mode_update", currentModeId: "plan" })
      expect(bridge.getState("ses-turbo-plan-exit").mode).toBe("plan")

      // User explicitly switches to Ask (default): must dispose turbo proc and respawn safely.
      await bridge.setMode("ses-turbo-plan-exit", "default")
      expect(procs[0].disposed).toBe(true)

      await readAllParts(
        (
          await lm.doStream({
            headers,
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 2" }] }],
          } as any)
        ).stream,
      )
      expect(spawnOpts).toHaveLength(2)
      expect(spawnOpts[1].dangerouslySkipPermissions).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("Custom MCP passthrough and lifecycle hooks", () => {
  test("selectively forwards enabled OpenCode MCP servers to agy acp and persists allowlist", async () => {
    const procs: any[] = []
    const { ctx, store } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc()
        procs.push(p)
        return p
      },
    })

    try {
      bridge.updateAvailableMcpServers([
        ["context7", { type: "remote", url: "https://mcp.context7.com/mcp" }],
        ["localfs", { type: "local", command: ["mcp-fs", "--ro"] }],
        ["disabledSrv", { type: "remote", url: "https://off.test", disabled: true }],
      ])

      const stateAfterEnable = await bridge.setPassthroughMcp("ses-mcp", "context7", true)
      expect(stateAfterEnable.mcpPassthroughMode).toBe("manual")
      expect(stateAfterEnable.passthroughMcpServers).toEqual(["context7"])
      expect(stateAfterEnable.availableMcpServers).toEqual([
        { name: "context7", type: "remote", disabled: false, enabled: true },
        { name: "disabledSrv", type: "remote", disabled: true, enabled: false },
        { name: "localfs", type: "local", disabled: false, enabled: false },
      ])
      expect(store.get("antigravity-acp:passthrough-mcp:v2")).toEqual({
        mode: "manual",
        servers: ["context7"],
      })

      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-mcp" },
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          } as any)
        ).stream,
      )

      const firstMcps = procs[0].newSessionCalls[0].mcpServers
      expect(firstMcps.map((m: any) => m.name)).toEqual(["oc", "context7"])
      expect(firstMcps[1]).toEqual({
        type: "http",
        name: "context7",
        url: "https://mcp.context7.com/mcp",
      })

      // Enabling a second stdio MCP refreshes the ACP session on the same proc.
      await bridge.setPassthroughMcp("ses-mcp", "localfs", true)
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-mcp" },
            prompt: [
              { role: "user", content: [{ type: "text", text: "hi" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "reply" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "next" }] },
            ],
          } as any)
        ).stream,
      )

      // Same live proc reused via softResetForHandoff; new session has oc + context7 + localfs.
      expect(procs).toHaveLength(1)
      const secondMcps = procs[0].newSessionCalls[1].mcpServers
      expect(secondMcps.map((m: any) => m.name)).toEqual(["oc", "context7", "localfs"])
      expect(secondMcps[2]).toEqual({
        name: "localfs",
        command: "mcp-fs",
        args: ["--ro"],
        env: [],
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("compaction summary and non-retryable error detection behave cleanly", () => {
    const summary = buildLocalCompactionSummary([
      { role: "user", content: [{ type: "text", text: "Refactor auth module" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Antigravity ACP cooldown active" }],
        providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Updated auth.ts and added tests." }],
      },
    ])
    expect(summary).toContain("Refactor auth module")
    expect(summary).toContain("Updated auth.ts and added tests.")
    expect(summary).not.toContain("cooldown active")

    expect(isNonRetryableAcpError(new Error("RESOURCE_EXHAUSTED: quota exceeded"))).toBe(true)
    expect(isNonRetryableAcpError({ statusCode: 429, message: "Too Many Requests" })).toBe(true)
    expect(isNonRetryableAcpError({ name: "AgyNotFoundError", message: "missing" })).toBe(true)
    expect(isNonRetryableAcpError(new Error("transient socket reset"))).toBe(false)
  })

  test("index.ts registers compaction, retry, fork hooks and /agy-mode, /agy-codemode, /agy-mcp commands", async () => {
    const mock = makeMockCtx()
    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Scope.provide(scope)))

      mock.setMcps([["context7", { type: "remote", url: "https://mcp.context7.com/mcp" }]])

      // Compaction hook produces a deterministic local summary without calling ACP.
      const compactionInput: any = {
        sessionID: "ses-hook-1",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [{ role: "user", content: [{ type: "text", text: "Hello compaction" }] }],
      }
      for (const cb of mock.hooks.get("compaction") ?? []) {
        await Effect.runPromise(cb(compactionInput))
      }
      expect(compactionInput.result?.summary).toContain("Hello compaction")

      // Retry hook blocks retries on 429 / quota errors.
      const retryInput: any = {
        sessionID: "ses-hook-1",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        error: new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429)"),
        attempt: 1,
        decision: { retry: true, delay: 1000 },
      }
      for (const cb of mock.hooks.get("retry") ?? []) {
        await Effect.runPromise(cb(retryInput))
      }
      expect(retryInput.decision).toEqual({ retry: false })

      // Fork hook executes cleanly without throwing.
      for (const cb of mock.hooks.get("fork") ?? []) {
        await Effect.runPromise(cb({ sessionID: "ses-forked" }))
      }

      // Server-side slash commands work across OpenChamber, TUI, and Desktop.
      expect([...mock.commands.keys()].sort()).toEqual([
        "agy-codemode",
        "agy-mcp",
        "agy-mode",
        "agy-usage",
      ])

      await Effect.runPromise(
        mock.commands.get("agy-mode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-mode turbo" },
          delivery: "now",
        }),
      )
      expect(mock.notices.at(-1)?.text).toContain('mode set to "turbo"')
      expect(mock.notices.at(-1)?.resume).toBe(false)

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "toggle context7" },
          delivery: "now",
        }),
      )
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough for "context7": ON')
      expect(mock.notices.at(-1)?.text).toContain("context7 (remote): DIRECT ON")

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "dedup" },
          delivery: "now",
        }),
      )
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough mode set to "dedup"')
      expect(mock.notices.at(-1)?.text).toContain("mode: dedup")

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "mode all" },
          delivery: "now",
        }),
      )
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough mode set to "all"')

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "off" },
          delivery: "now",
        }),
      )
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough mode set to "off"')

      await Effect.runPromise(
        mock.commands.get("agy-codemode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "off" },
          delivery: "now",
        }),
      )
      expect(mock.notices.at(-1)?.text).toContain("Pure ACP")
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
    }
  })

  test("MCP passthrough modes (off | manual | dedup | all) deduplicate against active agy MCPs and react to live changes", async () => {
    const procs: any[] = []
    let activeAgyMcps: AgyMcpServerDescriptor[] = [
      {
        name: "Figma",
        normalizedName: normalizeMcpServerName("Figma"),
        transport: "http",
        normalizedUrl: normalizeMcpUrl("https://mcp.figma.com/mcp"),
        source: "global",
        sourcePath: "/mock/global/mcp_config.json",
      },
      {
        name: "fs-native",
        normalizedName: "fs-native",
        transport: "stdio",
        normalizedCommand: normalizeStdioSignature([
          "npx",
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/repo",
        ]),
        source: "workspace",
        sourcePath: "/mock/.agents/mcp_config.json",
      },
    ]

    const { ctx, store } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => activeAgyMcps,
      createProc: () => {
        const p = makeFakeProc()
        procs.push(p)
        return p
      },
    })

    try {
      bridge.updateAvailableMcpServers([
        ["figma", { type: "remote", url: "https://mcp.figma.com/mcp/" }],
        [
          "localfs",
          {
            type: "local",
            command: ["npx", "--yes", "@modelcontextprotocol/server-filesystem@latest", "/repo"],
          },
        ],
        ["context7", { type: "remote", url: "https://mcp.context7.com/mcp" }],
        ["disabledSrv", { type: "remote", url: "https://disabled.test/mcp", disabled: true }],
      ])

      // 1. manual mode (default): surfaces `duplicateOf` info without auto-attaching
      const manualState = bridge.getState("ses-modes")
      expect(manualState.mcpPassthroughMode).toBe("manual")
      expect(manualState.agyMcpCount).toBe(2)
      expect(manualState.passthroughMcpServers).toEqual([])
      expect(manualState.availableMcpServers.find((s) => s.name === "figma")).toEqual({
        name: "figma",
        type: "remote",
        disabled: false,
        enabled: false,
        duplicateOf: { agyName: "Figma", matchBy: "name", source: "global" },
      })
      expect(manualState.availableMcpServers.find((s) => s.name === "localfs")).toEqual({
        name: "localfs",
        type: "local",
        disabled: false,
        enabled: false,
        duplicateOf: { agyName: "fs-native", matchBy: "command", source: "workspace" },
      })

      // 2. dedup mode: auto-attaches only non-duplicate enabled OpenCode MCPs (`context7`)
      const dedupState = await bridge.setMcpPassthroughMode("ses-modes", "dedup")
      expect(dedupState.mcpPassthroughMode).toBe("dedup")
      expect(dedupState.passthroughMcpServers).toEqual(["context7"])
      expect(dedupState.availableMcpServers.find((s) => s.name === "figma")).toMatchObject({
        enabled: false,
        skippedByDedup: true,
        duplicateOf: { agyName: "Figma", matchBy: "name", source: "global" },
      })
      expect(dedupState.availableMcpServers.find((s) => s.name === "localfs")).toMatchObject({
        enabled: false,
        skippedByDedup: true,
        duplicateOf: { agyName: "fs-native", matchBy: "command", source: "workspace" },
      })
      expect(dedupState.availableMcpServers.find((s) => s.name === "context7")).toEqual({
        name: "context7",
        type: "remote",
        disabled: false,
        enabled: true,
      })
      expect(store.get("antigravity-acp:passthrough-mcp:v2")).toEqual({
        mode: "dedup",
        servers: [],
      })

      const lm = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": "ses-modes" }
      await readAllParts(
        (
          await lm.doStream({
            headers,
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls[0].mcpServers.map((m: any) => m.name)).toEqual([
        "oc",
        "context7",
      ])

      // Live change: user disables `Figma` in agy -> next turn refreshes session on same proc with `figma` added!
      activeAgyMcps = activeAgyMcps.filter((s) => s.name !== "Figma")
      await readAllParts(
        (
          await lm.doStream({
            headers,
            prompt: [
              { role: "user", content: [{ type: "text", text: "turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "ok" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "turn 2" }] },
            ],
          } as any)
        ).stream,
      )
      expect(procs).toHaveLength(1)
      expect(procs[0].newSessionCalls[1].mcpServers.map((m: any) => m.name)).toEqual([
        "oc",
        "context7",
        "figma",
      ])

      // 3. all mode: injects every enabled OpenCode MCP regardless of agy duplicates
      const allState = await bridge.setMcpPassthroughMode("ses-modes", "all")
      expect(allState.passthroughMcpServers).toEqual(["context7", "figma", "localfs"])
      await readAllParts(
        (
          await lm.doStream({
            headers,
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 3" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls[2].mcpServers.map((m: any) => m.name)).toEqual([
        "oc",
        "context7",
        "figma",
        "localfs",
      ])

      // 4. off mode: injects zero direct OpenCode MCPs (only `oc` relay in Code Mode)
      const offState = await bridge.setMcpPassthroughMode("ses-modes", "off")
      expect(offState.passthroughMcpServers).toEqual([])
      await readAllParts(
        (
          await lm.doStream({
            headers,
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 4" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls[3].mcpServers.map((m: any) => m.name)).toEqual(["oc"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("migrates legacy v1 string[] passthrough storage seamlessly into v2 { mode, servers }", async () => {
    const { ctx, store } = makeMockCtx({
      "antigravity-acp:passthrough-mcp:v1": ["context7", "linear"],
    })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
    })

    try {
      bridge.updateAvailableMcpServers([
        ["context7", { type: "remote", url: "https://mcp.context7.com/mcp" }],
        ["linear", { type: "remote", url: "https://mcp.linear.app/mcp" }],
      ])
      await bridge.loadPersistedPassthroughMcps()

      const st = bridge.getState("ses-migrate")
      expect(st.mcpPassthroughMode).toBe("manual")
      expect(st.passthroughMcpServers).toEqual(["context7", "linear"])

      // Switching mode writes v2 while preserving the migrated server allowlist
      await bridge.setMcpPassthroughMode("ses-migrate", "dedup")
      expect(store.get("antigravity-acp:passthrough-mcp:v2")).toEqual({
        mode: "dedup",
        servers: ["context7", "linear"],
      })

      // New bridge instance reads v2 directly
      const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
      })
      try {
        await bridge2.loadPersistedPassthroughMcps()
        expect(bridge2.getState("ses-migrate").mcpPassthroughMode).toBe("dedup")
        await bridge2.setMcpPassthroughMode("ses-migrate", "manual")
        expect(bridge2.getState("ses-migrate").passthroughMcpServers).toEqual([
          "context7",
          "linear",
        ])
      } finally {
        await bridge2.disposeAll()
      }
    } finally {
      await bridge.disposeAll()
    }
  })

  test("dedup mode filters duplicate <server>_* tools out of Code Mode oc relay while keeping core tools intact", async () => {
    const procs: any[] = []
    let activeAgyMcps: AgyMcpServerDescriptor[] = [
      {
        name: "github",
        normalizedName: "github",
        transport: "http",
        normalizedUrl: normalizeMcpUrl("https://api.githubcopilot.com/mcp"),
        source: "global",
        sourcePath: "/mock/mcp_config.json",
      },
    ]
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig({ mcpPassthroughMode: "dedup" }, {}),
      discoverAgyMcps: () => activeAgyMcps,
      createProc: () => {
        const p = makeFakeProc()
        procs.push(p)
        return p
      },
    })

    try {
      bridge.updateAvailableMcpServers([
        ["github", { type: "remote", url: "https://api.githubcopilot.com/mcp" }],
        ["linear", { type: "remote", url: "https://mcp.linear.app/mcp" }],
      ])

      const tools = {
        execute: { description: "Run code mode JS", input: { type: "object" } },
        search: { description: "Search tools", input: { type: "object" } },
        subagent: { description: "Delegate subagent", input: { type: "object" } },
        question: { description: "Ask user", input: { type: "object" } },
        github_create_issue: { description: "Create GH issue", input: { type: "object" } },
        github_list_prs: { description: "List GH PRs", input: { type: "object" } },
        linear_list_issues: { description: "List Linear issues", input: { type: "object" } },
      }
      bridge.updateContextSnapshot("ses-relay-dedup", {
        systemText: "",
        agent: "build",
        tools,
      })

      await bridge.mcpRelay.start()
      const relayUrl = bridge.mcpRelay.urlForSession("ses-relay-dedup")
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...Object.fromEntries(bridge.mcpRelay.authHeaders().map((h) => [h.name, h.value])),
      }
      const listTools = async (): Promise<string[]> => {
        const resp = await fetch(relayUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        })
        const json = (await resp.json()) as any
        return (json.result?.tools ?? []).map((t: any) => t.name).sort()
      }

      // In dedup mode: github_* excluded, execute/search/subagent and linear_list_issues preserved
      expect(await listTools()).toEqual(["execute", "linear_list_issues", "search", "subagent"])
      expect(bridge.getState("ses-relay-dedup").relayedToolCount).toBe(4)

      // Start turn 1 so ACP session records the dedup signature
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-relay-dedup" },
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls).toHaveLength(1)

      // Live change: github disabled in agy -> github_* tools return AND turn 2 refreshes ACP session!
      activeAgyMcps = []
      expect(await listTools()).toEqual([
        "execute",
        "github_create_issue",
        "github_list_prs",
        "linear_list_issues",
        "search",
        "subagent",
      ])
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-relay-dedup" },
            prompt: [
              { role: "user", content: [{ type: "text", text: "turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "done" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "turn 2" }] },
            ],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls).toHaveLength(2)

      // Switching to manual mode does NOT filter github_* even if github is active in agy
      activeAgyMcps = [
        {
          name: "github",
          normalizedName: "github",
          transport: "http",
          normalizedUrl: normalizeMcpUrl("https://api.githubcopilot.com/mcp"),
          source: "global",
          sourcePath: "/mock/mcp_config.json",
        },
      ]
      await bridge.setMcpPassthroughMode("ses-relay-dedup", "manual")
      expect(await listTools()).toEqual([
        "execute",
        "github_create_issue",
        "github_list_prs",
        "linear_list_issues",
        "search",
        "subagent",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })
})
