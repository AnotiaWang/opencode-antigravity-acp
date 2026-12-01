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
  resolvePluginConfig,
  toAcpMcpServer,
} from "../src/config.js"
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
      defaultMode: "auto",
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
      defaultMode: "turbo",
    })

    const envOverride = resolvePluginConfig(
      { turbo: true, sandbox: true },
      {
        ANTIGRAVITY_ACP_TURBO: "0",
        ANTIGRAVITY_ACP_SANDBOX: "off",
        ANTIGRAVITY_ACP_ADD_DIRS: `/x${path.delimiter}/y`,
        ANTIGRAVITY_ACP_MCP_SERVERS: "linear, context7",
      },
    )
    expect(envOverride).toEqual({
      turbo: false,
      sandbox: false,
      extraDirs: ["/x", "/y"],
      passthroughMcpServers: ["linear", "context7"],
      defaultMode: "auto",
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
      expect(stateAfterEnable.passthroughMcpServers).toEqual(["context7"])
      expect(stateAfterEnable.availableMcpServers).toEqual([
        { name: "context7", type: "remote", disabled: false, enabled: true },
        { name: "disabledSrv", type: "remote", disabled: true, enabled: false },
        { name: "localfs", type: "local", disabled: false, enabled: false },
      ])
      expect(store.get("antigravity-acp:passthrough-mcp:v1")).toEqual(["context7"])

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
})
