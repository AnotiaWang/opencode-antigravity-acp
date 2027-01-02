import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Effect, Scope } from "effect"
import http from "node:http"
import path from "node:path"
import { createFakeProc } from "./_helpers/fake-proc.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"
import { readAllParts } from "./_helpers/stream.js"
import {
  buildAgySpawnArgs,
  setModelDiscovererForTests,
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
import pluginDef, {
  ACP_NOTICE_METADATA_SOURCE,
  formatMcpStatusNotice,
  formatMcpStatusSummary,
} from "../src/index.js"
import {
  SessionBridgeManager,
  enrichMcpToolDescription,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"

afterEach(() => {
  setModelDiscovererForTests(undefined)
  resetSharedCatalogForTests()
})

function makeMockCtx(
  initialStorage: Record<string, any> = {},
  extra: {
    readonly options?: Record<string, unknown>
    readonly worktrees?: readonly string[]
  } = {},
) {
  return createMockCtx({
    directory: "/tmp/acp-enhancements-test",
    initialStorage,
    options: extra.options,
    worktrees: extra.worktrees,
  })
}

function makeFakeProc(overrides: {
  readonly onSetMode?: (sid: string, mode: string) => void
  readonly onNewSession?: (params: any) => any
  readonly onResumeSession?: (params: any) => any
  readonly onPrompt?: (sid: string, blocks: any[]) => Promise<any>
} = {}) {
  return createFakeProc({
    onSetMode: overrides.onSetMode,
    onNewSession: overrides.onNewSession,
    onResumeSession: overrides.onResumeSession,
    onPrompt: overrides.onPrompt
      ? (sid, blocks) => overrides.onPrompt!(sid, blocks as any[])
      : undefined,
  })
}

describe("Plugin config, spawn args, and MCP conversion", () => {
  test("resolvePluginConfig keeps turbo and sandbox off by default and honors env precedence", () => {
    expect(resolvePluginConfig(undefined, {})).toEqual({
      turbo: false,
      sandbox: false,
      processPerSession: false,
      extraDirs: [],
      passthroughMcpServers: [],
      eagerMcpServers: [],
      forceAllToolsEager: false,
      mcpPassthroughMode: "manual",
      defaultMode: "auto",
      steerEnabled: true,
      nativeForms: true,
      contextLimits: {},
      outputLimits: {},
    })

    const fromOptions = resolvePluginConfig(
      {
        turbo: true,
        sandbox: true,
        nativeForms: false,
        extraDirs: ["/repo/a", "/repo/b"],
        passthroughMcpServers: ["context7", "github"],
      },
      {},
    )
    expect(fromOptions).toEqual({
      turbo: true,
      sandbox: true,
      processPerSession: false,
      extraDirs: ["/repo/a", "/repo/b"],
      passthroughMcpServers: ["context7", "github"],
      eagerMcpServers: [],
      forceAllToolsEager: false,
      mcpPassthroughMode: "manual",
      defaultMode: "turbo",
      steerEnabled: true,
      nativeForms: false,
      contextLimits: {},
      outputLimits: {},
    })

    const envOverride = resolvePluginConfig(
      { turbo: true, sandbox: true, mcpPassthroughMode: "all", nativeForms: true },
      {
        ANTIGRAVITY_ACP_TURBO: "0",
        ANTIGRAVITY_ACP_SANDBOX: "off",
        ANTIGRAVITY_ACP_NATIVE_FORMS: "0",
        ANTIGRAVITY_ACP_ADD_DIRS: `/x${path.delimiter}/y`,
        ANTIGRAVITY_ACP_MCP_SERVERS: "linear, context7",
        ANTIGRAVITY_ACP_MCP_MODE: "non-duplicate",
      },
    )
    expect(envOverride).toEqual({
      turbo: false,
      sandbox: false,
      processPerSession: false,
      extraDirs: ["/x", "/y"],
      passthroughMcpServers: ["linear", "context7"],
      eagerMcpServers: [],
      forceAllToolsEager: false,
      mcpPassthroughMode: "dedup",
      defaultMode: "auto",
      steerEnabled: true,
      nativeForms: false,
      contextLimits: {},
      outputLimits: {},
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

  test("buildAgySpawnArgs includes --process-per-session, --sandbox, and --dangerously-skip-permissions only when requested", () => {
    expect(buildAgySpawnArgs()).toEqual([
      "acp",
      "--stdio",
      "--disable-telemetry",
    ])
    expect(buildAgySpawnArgs({ sandbox: true })).toEqual([
      "acp",
      "--stdio",
      "--disable-telemetry",
      "--sandbox",
    ])
    expect(
      buildAgySpawnArgs({
        processPerSession: true,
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

  test("negotiated additionalDirectories enables warmSpare subset reuse, preserves new worktrees across refreshAcpSession and resume, and rejects shrunk extraDirs", async () => {
    let liveWorktrees = ["/tmp/wt-initial"]
    const spawnOpts: AcpProcessOptions[] = []
    const procs: ReturnType<typeof createFakeProc>[] = []
    const { ctx } = createMockCtx({
      directory: "/tmp/acp-enhancements-test",
      initialStorage: { "antigravity-acp:session:ses-resume-dirs": "acp-resumed-1" },
    })
    ;(ctx as any).worktree = {
      list: () => Effect.succeed(liveWorktrees.map((directory) => ({ directory }))),
    }

    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig({ extraDirs: ["/tmp/static-lib"] }, {}),
      createProc: (opts) => {
        spawnOpts.push(opts)
        const p = createFakeProc({
          opts,
          agentCapabilities: { sessionCapabilities: { additionalDirectories: {} } },
        })
        procs.push(p)
        return p
      },
    })

    try {
      // 1. Pre-warm unassigned spare with ["/tmp/static-lib", "/tmp/wt-initial"].
      await bridge.warmSession()
      await new Promise((r) => setTimeout(r, 20))
      expect(spawnOpts).toHaveLength(1)
      expect(spawnOpts[0].extraDirs).toEqual([
        path.resolve("/tmp/static-lib"),
        path.resolve("/tmp/wt-initial"),
      ])

      // 2. A new worktree `/tmp/wt-added` appears BEFORE `warmSession("ses-warm-refresh")`
      //    claims the spare (no contextSnapshot yet), and then Turn 1 attaches Code Mode
      //    tools, forcing `refreshAcpSession` on the SAME proc: both `session/new` calls
      //    must carry the full `additionalDirectories` without spawning a second proc!
      liveWorktrees = ["/tmp/wt-initial", "/tmp/wt-added"]
      await bridge.warmSession("ses-warm-refresh")
      await new Promise((r) => setTimeout(r, 30))
      expect(spawnOpts).toHaveLength(1)
      expect(procs[0].newSessionCalls).toHaveLength(1)
      expect(procs[0].newSessionCalls[0].additionalDirectories).toEqual([
        path.resolve("/tmp/static-lib"),
        path.resolve("/tmp/wt-initial"),
        path.resolve("/tmp/wt-added"),
      ])

      // Populate live Code Mode tool snapshot so Turn 1 triggers `refreshAcpSession`.
      bridge.updateContextSnapshot("ses-warm-refresh", {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Run JS", input: { type: "object", properties: {} } },
        },
        codeModeCatalog: "# Code Mode\n- tools.demo",
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-warm-refresh" },
            prompt: [{ role: "user", content: [{ type: "text", text: "after refresh" }] }],
          } as any)
        ).stream,
      )
      expect(spawnOpts).toHaveLength(1)
      expect(procs[0].newSessionCalls).toHaveLength(2)
      expect(procs[0].newSessionCalls[1].additionalDirectories).toEqual([
        path.resolve("/tmp/static-lib"),
        path.resolve("/tmp/wt-initial"),
        path.resolve("/tmp/wt-added"),
      ])

      // 3. `session/resume` also receives `additionalDirectories`.
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-resume-dirs" },
            prompt: [{ role: "user", content: [{ type: "text", text: "resumed turn" }] }],
          } as any)
        ).stream,
      )
      expect(procs[1].resumeSessionCalls).toHaveLength(1)
      expect(procs[1].resumeSessionCalls[0].additionalDirectories).toEqual([
        path.resolve("/tmp/static-lib"),
        path.resolve("/tmp/wt-initial"),
        path.resolve("/tmp/wt-added"),
      ])

      // 4. Shrinking worktrees AFTER warming a spare must NOT reuse the spare
      //    (prevents removed `--add-dir` permissions from leaking).
      await bridge.warmSession()
      await new Promise((r) => setTimeout(r, 20))
      expect(spawnOpts).toHaveLength(3)
      liveWorktrees = []
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-shrunk-dirs" },
            prompt: [{ role: "user", content: [{ type: "text", text: "shrunk" }] }],
          } as any)
        ).stream,
      )
      expect(spawnOpts).toHaveLength(4)
      expect(spawnOpts[3].extraDirs).toEqual([path.resolve("/tmp/static-lib")])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("legacy agy without additionalDirectories capability rejects warmSpare reuse when extraDirs grows and omits wire field", async () => {
    let liveWorktrees = ["/tmp/wt-1"]
    const spawnOpts: AcpProcessOptions[] = []
    const procs: ReturnType<typeof createFakeProc>[] = []
    const { ctx } = createMockCtx({ directory: "/tmp/acp-enhancements-test" })
    ;(ctx as any).worktree = {
      list: () => Effect.succeed(liveWorktrees.map((directory) => ({ directory }))),
    }
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      createProc: (opts) => {
        spawnOpts.push(opts)
        const p = createFakeProc({ opts, agentCapabilities: { sessionCapabilities: {} } })
        procs.push(p)
        return p
      },
    })
    try {
      await bridge.warmSession()
      await new Promise((r) => setTimeout(r, 20))
      expect(spawnOpts).toHaveLength(1)
      expect(spawnOpts[0].extraDirs).toEqual([path.resolve("/tmp/wt-1")])

      liveWorktrees = ["/tmp/wt-1", "/tmp/wt-2"]
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": "ses-legacy-grow" },
            prompt: [{ role: "user", content: [{ type: "text", text: "grow" }] }],
          } as any)
        ).stream,
      )
      expect(spawnOpts).toHaveLength(2)
      expect(spawnOpts[1].extraDirs).toEqual([
        path.resolve("/tmp/wt-1"),
        path.resolve("/tmp/wt-2"),
      ])
      expect(procs[1].newSessionCalls[0].additionalDirectories).toBeUndefined()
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
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/proxy\/context7$/),
        headers: bridge.mcpRelay.authHeaders(),
      })
      expect(bridge.mcpRelay.getHttpProxyTarget("context7")).toEqual({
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
      expect(secondMcps.map((m: any) => m.name)).toEqual(["oc2", "context7", "localfs"])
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
        "agy-reload",
        "agy-reset",
        "agy-usage",
      ])

      const assertValidNotice = (notice: (typeof mock.notices)[number] | undefined) => {
        expect(notice).toBeDefined()
        expect(notice?.resume).toBe(false)
        expect(notice?.description?.trim().length).toBeGreaterThan(0)
        expect(notice?.description).not.toContain("\n")
        expect(notice?.metadata).toEqual({ source: ACP_NOTICE_METADATA_SOURCE })
      }

      // /agy-mode status + set + invalid
      await Effect.runPromise(
        mock.commands.get("agy-mode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-mode" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Antigravity ACP mode:")

      await Effect.runPromise(
        mock.commands.get("agy-mode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-mode invalid-mode" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain('Unknown Antigravity mode "invalid-mode"')

      await Effect.runPromise(
        mock.commands.get("agy-mode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-mode turbo" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.text).toContain('mode set to "turbo"')
      expect(mock.notices.at(-1)?.description).toContain('mode set to "turbo"')

      // /agy-mcp list + toggle + dedup + mode all + off + clear
      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-mcp" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Antigravity MCP passthrough:")

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "toggle context7" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough for "context7": ON')
      expect(mock.notices.at(-1)?.text).toContain("context7 (remote): DIRECT ON")
      expect(mock.notices.at(-1)?.description).toContain('Direct MCP passthrough for "context7": ON')

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "dedup" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough mode set to "dedup"')
      expect(mock.notices.at(-1)?.text).toContain("mode: dedup")
      expect(mock.notices.at(-1)?.description).toContain('Direct MCP passthrough mode set to "dedup"')
      expect(mock.notices.at(-1)?.description).toContain("direct: context7")

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "mode all" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough mode set to "all"')
      expect(mock.notices.at(-1)?.description).toContain('Direct MCP passthrough mode set to "all"')

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "off" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.text).toContain('Direct MCP passthrough mode set to "off"')
      expect(mock.notices.at(-1)?.description).toContain('Direct MCP passthrough mode set to "off"')

      await Effect.runPromise(
        mock.commands.get("agy-mcp")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "clear" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Cleared all direct MCP passthrough servers")

      // /agy-codemode status + off
      await Effect.runPromise(
        mock.commands.get("agy-codemode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-codemode" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Antigravity ACP Code Mode is currently")

      await Effect.runPromise(
        mock.commands.get("agy-codemode")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "off" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.text).toContain("Pure ACP")
      expect(mock.notices.at(-1)?.description).toContain("Pure ACP")

      // /agy-reset resets the current session and posts a visible notice
      await Effect.runPromise(
        mock.commands.get("agy-reset")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-reset" },
          delivery: "now",
        }),
      )
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Antigravity ACP session reset")
      expect(mock.notices.at(-1)?.description).toContain("mode: turbo")

      // /agy-reload refreshes discovered models and triggers ctx.provider.reload()
      let discoverCalls = 0
      setModelDiscovererForTests(async () => {
        discoverCalls += 1
        return [
          {
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            family: "gemini",
            variants: [],
          },
          {
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            family: "claude",
            variants: [],
          },
        ]
      })
      const reloadsBefore = mock.getProviderReloadCount()
      await Effect.runPromise(
        mock.commands.get("agy-reload")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-reload" },
          delivery: "now",
        }),
      )
      expect(discoverCalls).toBe(1)
      expect(mock.getProviderReloadCount()).toBe(reloadsBefore + 1)
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Antigravity models refreshed: 2 models available")
      expect(mock.notices.at(-1)?.text).toContain("Gemini 4 Neon (`gemini-4-neon`)")
      expect(mock.notices.at(-1)?.text).toContain("Claude Sonnet 4.6 (`claude-sonnet-4-6`)")

      // /agy-reload surfaces discovery failure cleanly without calling provider.reload()
      setModelDiscovererForTests(async () => {
        throw new Error("agy binary unavailable")
      })
      const reloadsBeforeFail = mock.getProviderReloadCount()
      await Effect.runPromise(
        mock.commands.get("agy-reload")!.execute({
          sessionID: "ses-cmd",
          prompt: { text: "/agy-reload" },
          delivery: "now",
        }),
      )
      expect(mock.getProviderReloadCount()).toBe(reloadsBeforeFail)
      assertValidNotice(mock.notices.at(-1))
      expect(mock.notices.at(-1)?.description).toContain("Antigravity model reload failed: agy binary unavailable")
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
    }
  })

  test("index.ts context, title, and compaction hooks strip antigravity-acp-notice messages for both ACP and non-ACP models", async () => {
    const mock = makeMockCtx()
    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Scope.provide(scope)))

      const ctxHook = mock.hooks.get("context")?.[0]
      expect(ctxHook).toBeDefined()

      const makeNoticeMsg = (text: string) => ({
        role: "user",
        content: [{ type: "text", text }],
        metadata: { source: ACP_NOTICE_METADATA_SOURCE },
      })
      const realUserMsg = {
        role: "user",
        content: [{ type: "text", text: "Fix the failing build" }],
      }
      const otherSyntheticMsg = {
        role: "user",
        content: [{ type: "text", text: "Other plugin note" }],
        metadata: { source: "other-plugin" },
      }

      // 1. ACP model: strips antigravity-acp-notice while keeping real & other synthetic messages
      const acpInput: any = {
        sessionID: "ses-strip-acp",
        agent: "build",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [makeNoticeMsg("### Antigravity Quota"), realUserMsg, otherSyntheticMsg],
        system: ["outer"],
        tools: {},
      }
      await Effect.runPromise(ctxHook!(acpInput))
      expect(acpInput.messages).toHaveLength(2)
      expect(acpInput.messages[0]).toEqual(realUserMsg)
      expect(acpInput.messages[1]).toEqual(otherSyntheticMsg)

      // 2. Non-ACP model: also strips antigravity-acp-notice while sanitizing ACP-hosted tool parts
      const nonAcpInput: any = {
        sessionID: "ses-strip-non-acp",
        agent: "build",
        model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
        messages: [
          makeNoticeMsg("Antigravity ACP mode: turbo"),
          realUserMsg,
          makeNoticeMsg("### Antigravity Quota"),
        ],
        system: ["outer"],
        tools: {},
      }
      await Effect.runPromise(ctxHook!(nonAcpInput))
      expect(nonAcpInput.messages).toHaveLength(1)
      expect(nonAcpInput.messages[0]).toEqual(realUserMsg)

      // 3. Only notice messages present: preserves non-empty input.messages for both ACP and non-ACP
      const onlyNoticeAcp: any = {
        sessionID: "ses-strip-only-acp",
        agent: "build",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [makeNoticeMsg("### Antigravity Quota")],
        system: [],
        tools: {},
      }
      await Effect.runPromise(ctxHook!(onlyNoticeAcp))
      expect(onlyNoticeAcp.messages).toHaveLength(1)

      const onlyNoticeNonAcp: any = {
        sessionID: "ses-strip-only-non-acp",
        agent: "build",
        model: { providerID: "openai", id: "gpt-5" },
        messages: [makeNoticeMsg("Antigravity ACP mode: auto")],
        system: [],
        tools: {},
      }
      await Effect.runPromise(ctxHook!(onlyNoticeNonAcp))
      expect(onlyNoticeNonAcp.messages).toHaveLength(1)

      // 4. Title hook skips notice messages and picks the real user prompt
      const titleInput: any = {
        sessionID: "ses-strip-title",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [makeNoticeMsg("### Antigravity Quota"), realUserMsg],
      }
      for (const cb of mock.hooks.get("title") ?? []) {
        await Effect.runPromise(cb(titleInput))
      }
      expect(titleInput.result).toBe("Fix the failing build")

      // 5. Compaction hook omits notice messages from local summary
      const compactionInput: any = {
        sessionID: "ses-strip-compact",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [makeNoticeMsg("SECRET_QUOTA_NOTICE_ONLY"), realUserMsg],
      }
      for (const cb of mock.hooks.get("compaction") ?? []) {
        await Effect.runPromise(cb(compactionInput))
      }
      expect(compactionInput.result?.summary).toContain("Fix the failing build")
      expect(compactionInput.result?.summary).not.toContain("SECRET_QUOTA_NOTICE_ONLY")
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

      // Live change: user disables `Figma` in agy -> the live Code Mode session
      // keeps its native ACP trajectory instead of being recreated mid-conversation.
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
      expect(procs[0].newSessionCalls).toHaveLength(1)
      expect(procs[0].promptCalls).toHaveLength(2)
      expect(procs[0].promptCalls[1].sid).toBe(procs[0].promptCalls[0].sid)

      // 3. all mode: explicit user change rotates the session (handoff) and injects
      // every enabled OpenCode MCP regardless of agy duplicates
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
      expect(procs[0].newSessionCalls[1].mcpServers.map((m: any) => m.name)).toEqual([
        "oc2",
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
      expect(procs[0].newSessionCalls[2].mcpServers.map((m: any) => m.name)).toEqual(["oc3"])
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

      // In dedup mode: github_* is excluded (duplicate in agy) AND linear_* is excluded
      // from `oc` because linear is directly attached via mcpServers (no double-injection);
      // execute/search/subagent remain protected.
      expect(await listTools()).toEqual(["execute", "search", "subagent"])
      expect(bridge.getState("ses-relay-dedup").relayedToolCount).toBe(3)

      // Start turn 1 so ACP session records the dedup + passthrough signature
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
      expect(procs[0].newSessionCalls[0].mcpServers.map((s: any) => s.name)).toEqual([
        "oc",
        "linear",
      ])

      // Live change: github disabled in agy -> desired passthrough would attach
      // github directly, but the already-dispatched Code Mode session keeps its
      // native ACP trajectory instead of being rotated mid-conversation.
      activeAgyMcps = []
      expect(await listTools()).toEqual(["execute", "search", "subagent"])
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
      expect(procs[0].newSessionCalls).toHaveLength(1)
      expect(procs[0].promptCalls).toHaveLength(2)
      expect(procs[0].promptCalls[1].sid).toBe(procs[0].promptCalls[0].sid)

      // Switching to manual mode (empty allowlist) does NOT attach github/linear directly,
      // so both top-level MCP tool prefixes return to the `oc` relay.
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

      // Selecting linear in manual mode excludes linear_* from `oc` (no double-injection)
      // while keeping github_* in `oc` since github is not directly attached.
      await bridge.setPassthroughMcp("ses-relay-dedup", "linear", true)
      expect(await listTools()).toEqual([
        "execute",
        "github_create_issue",
        "github_list_prs",
        "search",
        "subagent",
      ])

      // Switching to `all` attaches both github and linear directly -> excludes both from `oc`.
      await bridge.setMcpPassthroughMode("ses-relay-dedup", "all")
      expect(await listTools()).toEqual(["execute", "search", "subagent"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("filters expanded NATIVE_SHADOWED_TOOLS and relays host/OpenChamber custom tools in Pure ACP and Code Mode", async () => {
    const procs: any[] = []
    const activeAgyMcps: AgyMcpServerDescriptor[] = [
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

      const builtInAndCodeModeTools = {
        read: { description: "Read file", input: { type: "object" } },
        bash: { description: "Run shell", input: { type: "object" } },
        webfetch: { description: "Fetch URL", input: { type: "object" } },
        web_fetch: { description: "Fetch URL alt", input: { type: "object" } },
        websearch: { description: "Search web", input: { type: "object" } },
        web_search: { description: "Search web alt", input: { type: "object" } },
        todowrite: { description: "Write todos", input: { type: "object" } },
        todo_write: { description: "Write todos alt", input: { type: "object" } },
        todoread: { description: "Read todos", input: { type: "object" } },
        todo_read: { description: "Read todos alt", input: { type: "object" } },
        codesearch: { description: "Code search", input: { type: "object" } },
        code_search: { description: "Code search alt", input: { type: "object" } },
        question: { description: "Ask user", input: { type: "object" } },
        execute: { description: "Code Mode JS", input: { type: "object" } },
        search: { description: "Search tools", input: { type: "object" } },
        subagent: { description: "Delegate subagent", input: { type: "object" } },
        github_create_issue: { description: "Duplicate GH MCP tool", input: { type: "object" } },
        linear_list_issues: { description: "Direct Linear MCP tool", input: { type: "object" } },
      }

      // 1. Pure ACP with ONLY built-in / Code Mode / MCP tools: ZERO `oc` mounted, signature stays `pure`
      const pureSid = "ses-pure-host"
      await bridge.setCodeMode(pureSid, false)
      bridge.updateContextSnapshot(pureSid, {
        systemText: "",
        agent: "build",
        tools: builtInAndCodeModeTools,
      })
      expect(bridge.getState(pureSid).relayedToolCount).toBe(0)
      expect(bridge.getRelayedToolNames(pureSid)).toEqual([])

      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": pureSid },
            prompt: [{ role: "user", content: [{ type: "text", text: "pure turn 1" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls).toHaveLength(1)
      // Direct dedup MCP (`linear`) attaches, but `oc` is NOT attached!
      expect(procs[0].newSessionCalls[0].mcpServers.map((s: any) => s.name)).toEqual(["linear"])
      expect((bridge as any).sessions.get(pureSid).acpToolsSignature).toStartWith("pure\0")

      // 2. Pure ACP when OpenChamber / plugin injects custom non-MCP tools:
      //    `oc` attaches automatically with ONLY custom tools (no execute/search/subagent, no MCPs, no shadowed built-ins)
      bridge.updateContextSnapshot(pureSid, {
        systemText: "",
        agent: "build",
        tools: {
          ...builtInAndCodeModeTools,
          openchamber_preview: { description: "OpenChamber live preview", input: { type: "object" } },
          my_plugin_action: { description: "Custom plugin tool", input: { type: "object" } },
        },
      })
      expect(bridge.getState(pureSid).relayedToolCount).toBe(2)
      expect(bridge.getRelayedToolNames(pureSid).sort()).toEqual([
        "my_plugin_action",
        "openchamber_preview",
      ])

      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": pureSid },
            prompt: [
              { role: "user", content: [{ type: "text", text: "pure turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "ok" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "pure turn 2 with custom tools" }] },
            ],
          } as any)
        ).stream,
      )
      // Signature changed -> refreshed session on same proc with `oc` + deduplicated `linear`!
      expect(procs[0].newSessionCalls).toHaveLength(2)
      expect(procs[0].newSessionCalls[1].mcpServers.map((s: any) => s.name)).toEqual([
        "oc",
        "linear",
      ])
      expect((bridge as any).sessions.get(pureSid).acpToolsSignature).toStartWith("pure:host:")

      // Verify the live `oc` HTTP relay lists ONLY the two host custom tools
      const relayUrl = bridge.mcpRelay.urlForSession(pureSid)
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...Object.fromEntries(bridge.mcpRelay.authHeaders().map((h) => [h.name, h.value])),
      }
      const listResp = await fetch(relayUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
      const listJson = (await listResp.json()) as any
      expect((listJson.result?.tools ?? []).map((t: any) => t.name).sort()).toEqual([
        "my_plugin_action",
        "openchamber_preview",
      ])

      // 3. Code Mode with execute/search/subagent + custom host tools + deduplicated direct MCPs:
      //    Shadowed built-ins (webfetch/websearch/todowrite/todoread/codesearch) & MCPs excluded from `oc`,
      //    while Code Mode core tools + custom host tools coexist cleanly alongside direct `linear`.
      const codeSid = "ses-code-host"
      bridge.updateContextSnapshot(codeSid, {
        systemText: "",
        agent: "build",
        tools: {
          ...builtInAndCodeModeTools,
          openchamber_preview: { description: "OpenChamber live preview", input: { type: "object" } },
        },
      })
      expect(bridge.getRelayedToolNames(codeSid).sort()).toEqual([
        "execute",
        "openchamber_preview",
        "search",
        "subagent",
      ])
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": codeSid },
            prompt: [{ role: "user", content: [{ type: "text", text: "code mode turn" }] }],
          } as any)
        ).stream,
      )
      expect(procs[1].newSessionCalls[0].mcpServers.map((s: any) => s.name)).toEqual([
        "oc",
        "linear",
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("index.ts context hook preserves question and host custom tools in Pure ACP while stripping built-ins and Code Mode tools", async () => {
    const mock = makeMockCtx()
    const scope = Effect.runSync(Scope.make())
    await Effect.runPromise(
      (pluginDef as any).effect(mock.ctx).pipe(Effect.provideService(Scope.Scope, scope)),
    )

    try {
      const cmd = mock.commands.get("agy-codemode")
      expect(cmd).toBeDefined()
      await Effect.runPromise(
        cmd.execute({
          sessionID: "ses-ctx-pure",
          prompt: { text: "off" },
          delivery: "now",
        }),
      )

      const ctxHook = mock.hooks.get("context")?.[0]
      expect(ctxHook).toBeDefined()

      const input: any = {
        sessionID: "ses-ctx-pure",
        agent: "build",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [],
        system: ["outer prompt"],
        tools: {
          read: { description: "Read", input: { type: "object" } },
          webfetch: { description: "Fetch", input: { type: "object" } },
          execute: { description: "Code Mode JS", input: { type: "object" } },
          search: { description: "Search", input: { type: "object" } },
          question: { description: "Ask", input: { type: "object" } },
          openchamber_preview: { description: "Preview", input: { type: "object" } },
        },
      }
      await Effect.runPromise(ctxHook!(input))
      expect(input.system).toEqual([])
      expect(Object.keys(input.tools).sort()).toEqual(["openchamber_preview", "question"])
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
    }
  })

  test("surfaces 401 OAuth-required remote MCP in getState(), /agy-mcp notice, and keeps it in oc relay", async () => {
    let figmaStatus = 401
    const upstream = await new Promise<{
      readonly url: string
      readonly close: () => Promise<void>
    }>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        req.resume()
        req.on("end", () => {
          if (req.url?.startsWith("/figma")) {
            if (figmaStatus === 401) {
              res.writeHead(401, {
                "content-type": "application/json",
                "www-authenticate":
                  'Bearer resource_metadata="https://mcp.figma.com/.well-known/oauth-protected-resource", scope="mcp:connect"',
              })
              res.end(JSON.stringify({ error: "unauthorized" }))
              return
            }
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }))
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }))
        })
      })
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address()
        if (!addr || typeof addr === "string") {
          reject(new Error("failed to bind test server"))
          return
        }
        resolve({
          url: `http://127.0.0.1:${addr.port}`,
          close: () =>
            new Promise<void>((resClose) => {
              try {
                ;(server as any).closeAllConnections?.()
              } catch {}
              server.close(() => resClose())
            }),
        })
      })
    })

    const procs: any[] = []
    const notifiedSessions: string[] = []
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(
      ctx,
      "/tmp/acp-enhancements-test",
      (sid) => notifiedSessions.push(sid),
      {
        pluginConfig: resolvePluginConfig({ mcpPassthroughMode: "dedup" }, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc()
          procs.push(p)
          return p
        },
      },
    )

    try {
      bridge.updateAvailableMcpServers([
        ["figma", { type: "remote", url: `${upstream.url}/figma` }],
        [
          "linear",
          {
            type: "remote",
            url: `${upstream.url}/linear`,
            headers: { Authorization: "Bearer linear-key" },
          },
        ],
      ])

      const sid = "ses-oauth-proxy"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Code Mode", input: { type: "object" } },
          search: { description: "Search", input: { type: "object" } },
          subagent: { description: "Subagent", input: { type: "object" } },
          figma_get_design_context: { description: "Figma design", input: { type: "object" } },
          linear_list_issues: { description: "Linear issues", input: { type: "object" } },
        },
      })

      // Before proxy probe: both figma and linear are excluded from `oc` relay.
      expect(bridge.getRelayedToolNames(sid).sort()).toEqual(["execute", "search", "subagent"])
      expect(
        bridge.getState(sid).availableMcpServers.find((s) => s.name === "figma")?.authRequired,
      ).toBeUndefined()

      // Start turn 1 so relay starts and registers /proxy/figma and /proxy/linear.
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": sid },
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls).toHaveLength(1)
      const figmaMcp = procs[0].newSessionCalls[0].mcpServers.find((m: any) => m.name === "figma")
      expect(figmaMcp?.type).toBe("http")

      notifiedSessions.length = 0

      // Simulate `agy acp` probing `/proxy/figma` and getting upstream 401.
      const probe401 = await fetch(figmaMcp.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...Object.fromEntries(figmaMcp.headers.map((h: any) => [h.name, h.value])),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })
      expect(probe401.status).toBe(401)

      // 1. State change notification fired immediately.
      expect(notifiedSessions).toContain(sid)

      // 2. getState() exposes authRequired: true for figma (and not linear).
      const stateAfter401 = bridge.getState(sid)
      expect(stateAfter401.availableMcpServers).toEqual([
        { name: "figma", type: "remote", disabled: false, enabled: true, authRequired: true },
        { name: "linear", type: "remote", disabled: false, enabled: true },
      ])

      // 3. /agy-mcp status notice includes the clear 401 hint.
      const notice = formatMcpStatusNotice(stateAfter401)
      expect(notice).toContain(
        "- figma (remote): DIRECT ON (401 auth required — OpenCode OAuth not forwarded; use Code Mode or sign in via agy)",
      )
      expect(notice).toContain("- linear (remote): DIRECT ON")
      expect(notice).not.toContain("linear (remote): DIRECT ON (401")

      // 4. `figma_*` is no longer excluded from `oc` relay while `linear_*` stays excluded.
      expect(bridge.getRelayedToolNames(sid).sort()).toEqual([
        "execute",
        "figma_get_design_context",
        "search",
        "subagent",
      ])
      const ocListResp = await fetch(bridge.mcpRelay.urlForSession(sid), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...Object.fromEntries(bridge.mcpRelay.authHeaders().map((h) => [h.name, h.value])),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
      const ocListJson = (await ocListResp.json()) as any
      expect((ocListJson.result?.tools ?? []).map((t: any) => t.name).sort()).toEqual([
        "execute",
        "figma_get_design_context",
        "search",
        "subagent",
      ])

      // 5. Turn 2 sees the updated excluded-prefix signature but keeps the native
      // ACP session; figma's error hides its direct tools and the catalog delta
      // re-advertises figma via Code Mode execute.
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": sid },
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
      expect(procs[0].newSessionCalls).toHaveLength(1)
      expect(procs[0].promptCalls).toHaveLength(2)
      expect(procs[0].promptCalls[1].sid).toBe(procs[0].promptCalls[0].sid)

      // 6. Subsequent 200 clears authRequired and re-excludes figma_* from `oc`.
      figmaStatus = 200
      notifiedSessions.length = 0
      const probe200 = await fetch(figmaMcp.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...Object.fromEntries(figmaMcp.headers.map((h: any) => [h.name, h.value])),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }),
      })
      expect(probe200.status).toBe(200)
      expect(notifiedSessions).toContain(sid)
      const stateAfter200 = bridge.getState(sid)
      expect(
        stateAfter200.availableMcpServers.find((s) => s.name === "figma")?.authRequired,
      ).toBeUndefined()
      expect(formatMcpStatusNotice(stateAfter200)).not.toContain("401 auth required")
      expect(bridge.getRelayedToolNames(sid).sort()).toEqual(["execute", "search", "subagent"])
    } finally {
      await bridge.disposeAll()
      await upstream.close()
    }
  })

  test("enriches execute/subagent with generic relay wording, supports fallback namespace summary, and marks alwaysLoad on execute/subagent", async () => {
    const executeDesc = enrichMcpToolDescription("execute", "Run JS")
    expect(executeDesc).toContain("tools.<namespace>.<tool>")
    expect(executeDesc).toContain("search({ query })")
    expect(executeDesc).not.toContain("openchamber")
    expect(executeDesc).not.toContain("conversations")

    const executeWithFallback = enrichMcpToolDescription("execute", "Run JS", {
      codeModeFallbackSummary: "Available Code Mode namespaces: figma (50), openchamber (1), opencode (6)",
    })
    expect(executeWithFallback).toContain(
      "Available Code Mode namespaces: figma (50), openchamber (1), opencode (6)",
    )

    // `search` is not a top-level OpenCode v2 tool (it lives inside `execute`), so no special enrichment.
    expect(enrichMcpToolDescription("search", "Search tools")).toBe("Search tools")
    expect(enrichMcpToolDescription("custom_tool", "Raw desc")).toBe("Raw desc")

    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => makeFakeProc(),
    })

    try {
      const sid = "ses-codemode-hints"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: {
          execute: { description: "Run JS", input: { type: "object" } },
          subagent: { description: "Spawn subagent", input: { type: "object" } },
          custom_tool: { description: "Custom workspace tool", input: { type: "object" } },
        },
      })
      await bridge.mcpRelay.start()

      const headers = {
        "content-type": "application/json",
        ...Object.fromEntries(bridge.mcpRelay.authHeaders().map((h) => [h.name, h.value])),
      }
      const url = bridge.mcpRelay.urlForSession(sid)

      const initResp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })
      const initJson = (await initResp.json()) as any
      const instructions = String(initJson.result?.instructions ?? "")
      expect(instructions).toContain("`execute`")
      expect(instructions).toContain("`subagent`")
      expect(instructions).toContain("`search(...)`")
      expect(instructions).not.toContain("OpenChamber")
      expect(instructions).not.toContain("conversations")

      const listResp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      })
      const listJson = (await listResp.json()) as any
      const byName = new Map<string, any>(
        (listJson.result?.tools ?? []).map((t: any) => [t.name, t]),
      )
      expect(byName.get("execute")?.description).toBe(executeDesc)
      expect(byName.get("execute")?._meta).toEqual({ "antigravity/alwaysLoad": true })
      expect(byName.get("subagent")?._meta).toEqual({ "antigravity/alwaysLoad": true })
      expect(byName.get("custom_tool")?._meta).toBeUndefined()
    } finally {
      await bridge.disposeAll()
    }
  })

  test("dedup skips MCPs explicitly disabled in agy without backflowing them into ACP, while keeping them available in Code Mode", async () => {
    const procs: any[] = []
    let agyMcps: AgyMcpServerDescriptor[] = [
      {
        name: "tapd",
        normalizedName: "tapd",
        transport: "http",
        normalizedUrl: normalizeMcpUrl("https://mcp.example.com/tapd"),
        source: "global",
        sourcePath: "/mock/mcp_config.json",
      },
      {
        name: "gongfeng",
        normalizedName: "gongfeng",
        transport: "http",
        normalizedUrl: normalizeMcpUrl("https://git.example.com/mcp"),
        source: "global",
        sourcePath: "/mock/mcp_config.json",
        disabled: true,
      },
    ]
    const { ctx } = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-enhancements-test", undefined, {
      pluginConfig: resolvePluginConfig({ mcpPassthroughMode: "dedup" }, {}),
      discoverAgyMcps: () => agyMcps,
      createProc: () => {
        const p = makeFakeProc()
        p.supportsSystemPromptAppend = () => true
        p.initialize = async () => ({
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        })
        procs.push(p)
        return p
      },
    })

    try {
      bridge.updateAvailableMcpServers([
        ["tapd", { type: "remote", url: "https://mcp.example.com/tapd" }],
        ["gongfeng", { type: "remote", url: "https://git.example.com/mcp" }],
        ["linear", { type: "remote", url: "https://mcp.linear.app/mcp" }],
      ])

      const sid = "ses-dedup-disabled-in-agy"
      const rawCatalog = [
        "# Code Mode",
        "## Code Mode tools (call only inside `execute`)",
        "- gongfeng (93 tools, none shown)",
        "- linear (10 tools, none shown)",
        "- tapd (4 tools, none shown)",
      ].join("\n")

      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        codeModeCatalog: rawCatalog,
        tools: {
          execute: { description: "Run JS", input: { type: "object" } },
          subagent: { description: "Spawn subagent", input: { type: "object" } },
          tapd_list: { description: "TAPD list", input: { type: "object" } },
          gongfeng_list_mr: { description: "Gongfeng MR", input: { type: "object" } },
          linear_list: { description: "Linear list", input: { type: "object" } },
        },
      })

      // 1. State reports agyMcpCount = 1 (active only), gongfeng skipped with disabledInAgy: true
      const state1 = bridge.getState(sid)
      expect(state1.agyMcpCount).toBe(1)
      const byName1 = new Map(state1.availableMcpServers.map((s) => [s.name, s]))
      expect(byName1.get("tapd")).toMatchObject({
        enabled: false,
        skippedByDedup: true,
        duplicateOf: { agyName: "tapd", matchBy: "name", source: "global" },
      })
      expect(byName1.get("tapd")?.duplicateOf?.disabledInAgy).toBeUndefined()
      expect(byName1.get("gongfeng")).toMatchObject({
        enabled: false,
        skippedByDedup: true,
        duplicateOf: { agyName: "gongfeng", matchBy: "name", source: "global", disabledInAgy: true },
      })
      expect(byName1.get("linear")).toMatchObject({
        enabled: true,
      })
      expect(byName1.get("linear")?.skippedByDedup).toBeUndefined()
      expect(byName1.get("linear")?.duplicateOf).toBeUndefined()

      // Status notice distinguishes disabled in agy from active in agy
      const notice = formatMcpStatusNotice(state1)
      expect(notice).toContain('gongfeng (remote): skipped (via Code Mode) [disabled in agy: "gongfeng" via name/global]')
      expect(notice).toContain('tapd (remote): skipped [in agy: "tapd" via name/global]')
      expect(notice).toContain("linear (remote): DIRECT ON")

      // 2. Code Mode retains gongfeng (on demand inside execute, zero agy eager budget cost),
      // while excluding active agy duplicate `tapd` and direct passthrough `linear`.
      expect(bridge.getRelayedToolNames(sid).sort()).toEqual([
        "execute",
        "gongfeng_list_mr",
        "subagent",
      ])

      const lm = bridge.createLanguageModel("MODEL_A")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": sid },
            prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls).toHaveLength(1)
      // ACP session/new only mounts `oc` + `linear` — `gongfeng` is NOT backflowed!
      expect(procs[0].newSessionCalls[0].mcpServers.map((s: any) => s.name)).toEqual([
        "oc",
        "linear",
      ])
      // Code Mode catalog forwarded to agy still advertises `gongfeng` while filtering `tapd` & `linear`.
      const append1 = String(procs[0].newSessionCalls[0].systemPromptAppend ?? "")
      expect(append1).toContain("- gongfeng (93 tools, none shown)")
      expect(append1).not.toContain("- tapd")
      expect(append1).not.toContain("- linear")

      // 3. Removing `gongfeng` completely from agy (not active and not disabled) makes
      // it desired for direct passthrough, but the live Code Mode session keeps its
      // native trajectory; the catalog delta re-advertises gongfeng via execute.
      agyMcps = agyMcps.filter((s) => s.name !== "gongfeng")
      await readAllParts(
        (
          await lm.doStream({
            headers: { "x-opencode-session-id": sid },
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
      expect(procs[0].newSessionCalls).toHaveLength(1)
      expect(procs[0].promptCalls).toHaveLength(2)
      expect(procs[0].promptCalls[1].sid).toBe(procs[0].promptCalls[0].sid)
      // gongfeng was already advertised in the initial Code Mode catalog, so no
      // delta is needed; the live session stays intact and can still call it via execute.
      expect(procs[0].promptCalls[1].blocks[0]).toEqual({ type: "text", text: "turn 2" })

      // 4. Manual mode still lets users explicitly opt in to a server that is disabled in agy.
      agyMcps = [
        {
          name: "gongfeng",
          normalizedName: "gongfeng",
          transport: "http",
          normalizedUrl: normalizeMcpUrl("https://git.example.com/mcp"),
          source: "global",
          sourcePath: "/mock/mcp_config.json",
          disabled: true,
        },
      ]
      await bridge.setMcpPassthroughMode(sid, "manual")
      await bridge.setPassthroughMcp(sid, "gongfeng", true)
      const manualState = bridge.getState(sid)
      expect(manualState.availableMcpServers.find((s) => s.name === "gongfeng")).toMatchObject({
        enabled: true,
        duplicateOf: { agyName: "gongfeng", matchBy: "name", source: "global", disabledInAgy: true },
      })
    } finally {
      await bridge.disposeAll()
    }
  })
})

test.each(["unchanged", "edited", "removed"])("local handoff delivers only the final promoted draft: %s", async edit => {
  const { ctx, hooks } = makeMockCtx()
  const sessionID = "ses-local-handoff"
  const model = { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }
  const user = (id: string, text: string) => ({ role: "user", id, content: [{ type: "text" as const, text }] })
  const prior = user("previous", "earlier request")
  const pending = user("pending", "original input")
  const checkpoint = { type: "compaction", id: "cp", reason: "auto", model }
  let context: any[] = [
    { type: "user", id: prior.id, text: prior.content[0].text }, { type: "idle", outcome: "succeeded" },
    { type: "user", id: pending.id, text: pending.content[0].text },
  ]
  ctx.session.context = () => Effect.succeed(context)
  let bridge!: SessionBridgeManager
  const load = spyOn(SessionBridgeManager.prototype, "loadCachedModels").mockImplementation(async function (this: SessionBridgeManager) {
    bridge = this
    return { stale: false, changed: false }
  })
  const scope = Effect.runSync(Scope.make())
  try {
    await Effect.runPromise(pluginDef.effect(ctx).pipe(Scope.provide(scope)))
    const proc = makeFakeProc()
    bridge["createProcFn"] = () => proc
    await bridge.setCodeMode(sessionID, false)
    const resolve = () => Effect.runPromise(hooks.get("experimental.model.resolve")![0]({ sessionID, model, kind: "primary" }))
    await resolve()
    context.push({ ...checkpoint, status: "running" })
    const draft: any = { sessionID, model, messages: [prior, pending] }
    await Effect.runPromise(hooks.get("compaction")![0](draft))
    if (edit === "edited") draft.messages = [prior, user(pending.id, "edited input")]
    if (edit === "removed") draft.messages.pop()
    const summary = draft.result.summary
    expect(summary).toContain("earlier request")
    expect(summary).not.toContain("original input")
    context = [{ ...checkpoint, status: "completed", summary }]
    await resolve()
    const wrapper = user(checkpoint.id, `<conversation-checkpoint><summary>${summary}</summary></conversation-checkpoint>`)
    const input = { sessionID, model, agent: "build", tools: {}, system: [], messages: [wrapper], options: {} }
    await Effect.runPromise(hooks.get("context")![0](input))
    const { stream } = await bridge.createLanguageModel(model.id).doStream({
      headers: { "x-opencode-session-id": sessionID }, providerOptions: { [ACP_PROVIDER_ID]: input.options },
      prompt: input.messages.map(({ content }) => ({ role: "user", content })),
    })
    await readAllParts(stream)
    expect(proc.promptCalls).toHaveLength(1)
    const text = proc.promptCalls[0].blocks.map(b => b.type === "text" ? b.text : "").join("")
    expect(text).toContain("earlier request")
    expect(text.split("original input").length - 1).toBe(edit === "unchanged" ? 1 : 0)
    expect(text.split("edited input").length - 1).toBe(edit === "edited" ? 1 : 0)
  } finally {
    load.mockRestore()
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
  }
})

test("a populated compaction result reaches the bridge intact and is never replaced", async () => {
  const orig = SessionBridgeManager.prototype.compactSession
  const calls: any[] = []
  SessionBridgeManager.prototype.compactSession = function (this: any, sessionID: string, opts: any) {
    calls.push({ sessionID, ...opts })
    return orig.call(this, sessionID, opts)
  }
  const mock = makeMockCtx()
  const scope = Effect.runSync(Scope.make())
  try {
    await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Scope.provide(scope)))
    for (const result of [{ summary: "external", metadata: { key: "keep" } }, { summary: "", native: { messages: [] } }]) {
      const input = {
        sessionID: "ses-external-summary",
        model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
        messages: [{ role: "user", content: [{ type: "text", text: "latest user turn" }] }], result,
      }
      for (const cb of mock.hooks.get("compaction") ?? []) await Effect.runPromise(cb(input))
      expect(calls.at(-1)).toMatchObject({ sessionID: input.sessionID, adoptedSummary: result.summary, hasExistingResult: true })
      expect(input.result).toBe(result)
    }
  } finally {
    SessionBridgeManager.prototype.compactSession = orig
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
  }
})

test("only proven precompute without an external result interrupts the summary fiber", async () => {
  const { Cause, Exit } = await import("effect")
  const mock = makeMockCtx()
  const model = { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }
  const history: any[] = [
    { id: "msg_u1", type: "user", text: "first turn" },
    { id: "msg_a1", type: "assistant", model, content: [{ type: "reasoning", text: "work" }],
      tokens: { input: 0, cache: { read: 123, write: 0 } } },
  ]
  mock.ctx.session.context = () => Effect.succeed(history)
  const scope = Effect.runSync(Scope.make())
  try {
    await Effect.runPromise(pluginDef.effect(mock.ctx).pipe(Scope.provide(scope)))
    const compactionInput: any = {
      sessionID: "ses-bg-abort",
      model,
      messages: [{ id: "msg_u1", role: "user", content: [{ type: "text", text: "first turn" }] }],
    }
    const [cb] = mock.hooks.get("compaction") ?? []
    expect(cb).toBeDefined()
    const exit = await Effect.runPromiseExit(cb!(compactionInput))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }
    expect(compactionInput.result).toBeUndefined()
    const result = { summary: "from another hook" }
    const external = { ...compactionInput, result }
    await Effect.runPromise(cb!(external))
    expect(external.result).toBe(result)
    history.push({ type: "compaction", status: "running", id: "msg_compact", reason: "auto" })
    await Effect.runPromise(cb!(compactionInput))
    expect(compactionInput.result.summary).toContain("first turn")
  } finally {
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as any))
  }
})
