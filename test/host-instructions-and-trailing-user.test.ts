import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { resolvePluginConfig } from "../src/config.js"
import {
  ACP_PROVIDER_ID,
  TEXT_ONLY_HANDOFF_HEADER,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  separateAdjacentTextBlocks,
} from "../src/history-sanitizer.js"
import {
  apiInstructionHashesEqual,
  apiInstructionsSignature,
  buildApiInstructionsBaseline,
  buildApiInstructionsDelta,
  buildApiInstructionsDeltaFromHashes,
  buildPostCompactionApiReminder,
  extractApiInstructionsFromSystem,
  hasApiInstructionDelta,
  hashApiInstructionEntries,
  normalizeApiInstructionEntries,
  renderApiInstructionBlock,
  renderApiInstructionsAppend,
} from "../src/host-instructions.js"
import plugin, { stripDisallowedAcpInstructionMessages } from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

const SAMPLE_CODEMODE_CATALOG = `# Code Mode

## Code Mode tools (call only inside \`execute\`)

- openchamber (1 tool, none shown) // OpenChamber projects and sessions
- opencode (6 tools, 1 shown) // OpenCode tools
  - tools.opencode.worktree_list(): Promise<unknown>`

const LEAD_VALUE = "## You are a lead\n\nOwn one direction of work and delegate via session.create."
const LEAD_BRIEF_V1 = "This lead has no brief yet. Write it with lead.brief once the assignment is clear."
const LEAD_BRIEF_V2 = "Goal: ship host instruction forwarding.\nStrand 1: implement & verify."
const CHECKOUT_V1 = "This session works in `/repo`, on branch `main`."
const CHECKOUT_V2 = "This session works in `/repo`, on branch `feat/api-instructions`."
const MEMORY_VALUE = "Cross-session memory index:\n- Prefer concise summaries"

async function readAllParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const out: any[] = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

function makeMockCtx(opts?: {
  readonly liveEntries?: () => Array<{ key: string; value: unknown }> | Promise<Array<{ key: string; value: unknown }>>
  readonly includeInstructionsApi?: boolean
}) {
  const storage = new Map<string, any>()
  const includeApi = opts?.includeInstructionsApi ?? Boolean(opts?.liveEntries)
  const ctx: any = {
    location: { directory: "/tmp/acp-host-instructions-test" },
    storage: {
      get: (k: string) => Effect.succeed(storage.get(k)),
      set: (k: string, v: any) =>
        Effect.sync(() => {
          storage.set(k, v)
        }),
      remove: (k: string) =>
        Effect.sync(() => {
          storage.delete(k)
        }),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-host-instructions-test" } }),
      update: () => Effect.void,
      ...(includeApi
        ? {
            instructions: {
              entry: {
                list: () =>
                  Effect.promise(async () => ({
                    data: opts?.liveEntries ? await opts.liveEntries() : [],
                  })),
              },
            },
          }
        : {}),
    },
    permission: {
      assert: () => Effect.void,
    },
  }
  return { ctx, storage }
}

function makeFakeProc(opts?: {
  readonly supportsAppend?: boolean
  readonly resumeSucceeds?: boolean
  readonly nativeCompact?: boolean
}) {
  const supportsAppend = opts?.supportsAppend ?? true
  const resumeSucceeds = opts?.resumeSucceeds ?? false
  const nativeCompact = opts?.nativeCompact ?? false
  let sessionSeq = 0
  const newSessionCalls: Array<{
    readonly cwd: string
    readonly mcpServers: readonly any[]
    readonly systemPromptAppend?: string
  }> = []
  const resumeSessionCalls: Array<{
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers: readonly any[]
    readonly systemPromptAppend?: string
  }> = []
  const promptCalls: Array<{ readonly sessionId: string; readonly blocks: readonly any[] }> = []

  const proc: any = {
    isClosed: false,
    get agentVersion() {
      return nativeCompact ? "1.5.30" : undefined
    },
    supportsSystemPromptAppend: () => supportsAppend,
    supportsNativeCompactVersion: () => nativeCompact,
    agentCapabilities: supportsAppend
      ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
      : {},
    newSessionCalls,
    resumeSessionCalls,
    promptCalls,
    initialize: async () => ({
      agentCapabilities: proc.agentCapabilities,
    }),
    authenticate: async () => undefined,
    newSession: async (params: any) => {
      newSessionCalls.push({
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        systemPromptAppend: params.systemPromptAppend,
      })
      return { sessionId: `acp-sess-${++sessionSeq}` }
    },
    resumeSession: async (params: any) => {
      resumeSessionCalls.push({
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        systemPromptAppend: params.systemPromptAppend,
      })
      if (!resumeSucceeds) throw new Error("not found")
      return { sessionId: params.sessionId }
    },
    closeSession: async () => undefined,
    setModel: async () => undefined,
    setMode: async () => undefined,
    setConfigOption: async () => undefined,
    prompt: async (sessionId: string, blocks: readonly any[]) => {
      promptCalls.push({ sessionId, blocks })
      const text = blocks
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n")
        .trim()
      if (nativeCompact && text === "/compact") {
        return { stopReason: "end_turn" }
      }
      return { stopReason: "end_turn" }
    },
    cancel: async () => undefined,
    dispose: async () => {
      proc.isClosed = true
    },
  }
  return proc
}

describe("host-instructions helpers (api/* extraction, rendering, and diffing)", () => {
  test("extractApiInstructionsFromSystem reads ONLY api/* keys, ignores core/*, and sanitizes unsafe lines", () => {
    const system = [
      "Outer build agent prompt",
      {
        text: "Combined instructions",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/environment", text: "OS: mac" },
              { key: "core/date", text: "2026-12-02" },
              { key: "core/instructions", text: "AGENTS.md content" },
              { key: "core/skill-guidance", text: "Skills list" },
              { key: "core/mcp-guidance", text: "MCP guidance" },
              { key: "core/codemode", text: SAMPLE_CODEMODE_CATALOG },
              { key: "core/codemode-agents", text: "agent() and llm() guidance" },
              {
                key: "api/openchamber.lead",
                text: `<context key="openchamber.lead">\n${LEAD_VALUE}\n</context>`,
              },
              {
                key: "api/openchamber.checkout",
                text: `<context key="openchamber.checkout">\n${CHECKOUT_V1}\n</context>\nDo not call tools.opencode.session_move here.`,
              },
            ],
          },
        },
      },
    ]

    const extracted = extractApiInstructionsFromSystem(system)
    expect([...extracted.keys()]).toEqual(["openchamber.checkout", "openchamber.lead"])
    expect(extracted.get("openchamber.lead")).toBe(
      `<context key="openchamber.lead">\n${LEAD_VALUE}\n</context>`,
    )
    expect(extracted.get("openchamber.checkout")).not.toContain("tools.opencode.")
    expect(extracted.get("openchamber.checkout")).toContain("on branch `main`")
    expect(renderApiInstructionsAppend(extracted)).not.toContain("AGENTS.md")
    expect(renderApiInstructionsAppend(extracted)).not.toContain("codemode-agents")
  })

  test("normalizeApiInstructionEntries matches input.system rendering identically (zero false diffs)", () => {
    const fromSystem = extractApiInstructionsFromSystem([
      {
        metadata: {
          experimental: {
            instructions: [
              {
                key: "api/openchamber.lead",
                text: `<context key="openchamber.lead">\n${LEAD_VALUE}\n</context>`,
              },
              {
                key: "api/openchamber.meta",
                text: `<context key="openchamber.meta">\n${JSON.stringify({ mode: "lead" }, null, 2)}\n</context>`,
              },
            ],
          },
        },
      },
    ])

    const fromEntryList = normalizeApiInstructionEntries([
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.meta", value: { mode: "lead" } },
    ])

    expect(apiInstructionsSignature(fromSystem)).toBe(apiInstructionsSignature(fromEntryList))
    expect(buildApiInstructionsDelta(fromSystem, fromEntryList)).toBeUndefined()
  })

  test("buildApiInstructionsDelta reports added, updated, and removed keys cleanly", () => {
    const prev = normalizeApiInstructionEntries([
      { key: "openchamber.checkout", value: CHECKOUT_V1 },
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ])
    const next = normalizeApiInstructionEntries([
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      { key: "openchamber.memory", value: MEMORY_VALUE },
    ])

    const delta = buildApiInstructionsDelta(prev, next)
    expect(delta).toBeDefined()
    expect(delta).toContain('The context under "openchamber.checkout" no longer applies. Disregard it.')
    expect(delta).toContain(
      'The context under "openchamber.lead-brief" changed and supersedes the previous value:',
    )
    expect(delta).toContain(LEAD_BRIEF_V2)
    expect(delta).toContain('<context key="openchamber.memory">')
    expect(delta).not.toContain("openchamber.lead\"")
    expect(delta).not.toContain(LEAD_VALUE)
  })

  test("buildApiInstructionsDeltaFromHashes matches buildApiInstructionsDelta without storing plaintext", () => {
    const prev = normalizeApiInstructionEntries([
      { key: "openchamber.checkout", value: CHECKOUT_V1 },
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ])
    const next = normalizeApiInstructionEntries([
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      { key: "openchamber.memory", value: MEMORY_VALUE },
    ])

    const prevHashes = hashApiInstructionEntries(prev)
    const nextHashes = hashApiInstructionEntries(next)
    expect(apiInstructionHashesEqual(prevHashes, hashApiInstructionEntries(prev))).toBe(true)
    expect(apiInstructionHashesEqual(prevHashes, nextHashes)).toBe(false)
    expect(buildApiInstructionsDeltaFromHashes(prevHashes, prev)).toBeUndefined()
    expect(buildApiInstructionsDeltaFromHashes(prevHashes, next)).toBe(
      buildApiInstructionsDelta(prev, next),
    )
  })

  test("buildApiInstructionsBaseline renders all current entries once with a restore header", () => {
    const entries = normalizeApiInstructionEntries([
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.memory", value: MEMORY_VALUE },
    ])
    const baseline = buildApiInstructionsBaseline(entries)
    expect(baseline).toBeDefined()
    expect(baseline).toContain("restored after compaction and supersedes any earlier copies")
    expect(baseline).toContain('<context key="openchamber.lead">')
    expect(baseline).toContain(LEAD_VALUE)
    expect(baseline).toContain('<context key="openchamber.memory">')
    expect(baseline).toContain(MEMORY_VALUE)
    expect(baseline?.indexOf("openchamber.lead")).toBeLessThan(baseline!.indexOf("openchamber.memory"))
    expect(buildApiInstructionsBaseline(undefined)).toBeUndefined()
    expect(buildApiInstructionsBaseline(new Map())).toBeUndefined()
  })

  test("hasApiInstructionDelta matches only api/* keys", () => {
    expect(hasApiInstructionDelta({ "api/openchamber.lead-brief": "hash" })).toBe(true)
    expect(hasApiInstructionDelta({ "core/date": "h1", "api/t3-code": "h2" })).toBe(true)
    expect(hasApiInstructionDelta({ "core/date": "h1", "core/codemode": "h2" })).toBe(false)
    expect(hasApiInstructionDelta(undefined)).toBe(false)
    expect(hasApiInstructionDelta([])).toBe(false)
  })
})

describe("SessionBridgeManager api/* forwarding (Option B: initial systemPrompt.append + live delta)", () => {
  test("forwards api/* alongside deduplicated core/codemode in + Code Mode, and delivers mid-session updates as delta without recreating acpSessionId", async () => {
    let liveEntries: Array<{ key: string; value: unknown }> = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
      { key: "openchamber.checkout", value: CHECKOUT_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })

    try {
      const sid = "ses-lead-live"
      const initialApi = normalizeApiInstructionEntries(liveEntries)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: initialApi,
      })

      const lm = bridge.createLanguageModel("gemini-4-neon")

      // Turn 1: initial api/* + core/codemode delivered via systemPrompt.append
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "What is your role?" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs).toHaveLength(1)
      expect(procs[0].newSessionCalls).toHaveLength(1)
      const append1 = String(procs[0].newSessionCalls[0].systemPromptAppend ?? "")
      expect(append1).toContain("# Code Mode")
      expect(append1).toContain('<context key="openchamber.lead">')
      expect(append1).toContain(LEAD_VALUE)
      expect(append1).toContain(LEAD_BRIEF_V1)
      // Order: api/* first (higher prominence), then core/codemode catalog
      expect(append1.indexOf('<context key="openchamber.lead">')).toBeLessThan(
        append1.indexOf("# Code Mode"),
      )
      // Turn 1 prompt has only the user message (no redundant delta block)
      expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "What is your role?" }])

      // Mid-session update: lead.brief updated + checkout removed + memory added
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
        { key: "openchamber.memory", value: MEMORY_VALUE },
      ]
      bridge.markApiInstructionsDirty(sid)

      // Turn 2: MUST keep the SAME live acpSessionId and prepend ONLY the concise delta
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "What is your role?" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "I am a lead." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Check the brief now" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs[0].newSessionCalls).toHaveLength(1) // NO session teardown!
      expect(procs[0].promptCalls).toHaveLength(2)
      expect(procs[0].promptCalls[1].sessionId).toBe(procs[0].promptCalls[0].sessionId)
      const turn2Blocks = procs[0].promptCalls[1].blocks
      expect(turn2Blocks).toHaveLength(2)
      expect(turn2Blocks[0].text).toContain(
        'The context under "openchamber.lead-brief" changed and supersedes the previous value:',
      )
      expect(turn2Blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(turn2Blocks[0].text).toContain(
        'The context under "openchamber.checkout" no longer applies. Disregard it.',
      )
      expect(turn2Blocks[0].text).toContain('<context key="openchamber.memory">')
      expect(turn2Blocks[0].text).not.toContain(LEAD_VALUE)
      expect(turn2Blocks[1]).toEqual({ type: "text", text: "Check the brief now" })

      // Turn 3: no further updates -> zero delta injected
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "What is your role?" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "I am a lead." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Check the brief now" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Brief noted." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Next step" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs[0].promptCalls[2].blocks).toEqual([{ type: "text", text: "Next step" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("native /compact keeps S0 untouched (zero duplicate tokens when unchanged) and restores ONLY diff(S0, Live) for pre-compact changes and removals", async () => {
    const SAMPLE_CODEMODE_CATALOG_V2 = `${SAMPLE_CODEMODE_CATALOG}\n- figma (10 tools, none shown) // Figma design tools`
    let liveEntries = [
      { key: "openchamber.checkout", value: CHECKOUT_V1 },
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, nativeCompact: true })
        procs.push(p)
        return p
      },
    })

    try {
      const sid = "ses-compact-dual-baseline"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")

      // Turn 1: S0 delivered via systemPrompt.append
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Turn 1" }])

      // Compact #1 with ZERO drift since S0: agy keeps S0 in system prompt,
      // so Turn 2 sends only a concise reminder for unchanged api/* keys
      // WITHOUT duplicating full api/* bodies or the Code Mode catalog.
      const compact1 = await bridge.compactSession(sid, { fallbackSummary: "fallback 1" })
      expect(compact1.compactedNative).toBe(true)
      expect(procs[0].promptCalls[1].blocks.map((b: any) => b.text).join("\n")).toBe("/compact")

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[2].blocks).toHaveLength(2)
      const turn2Reminder = String(procs[0].promptCalls[2].blocks[0].text ?? "")
      expect(turn2Reminder).toContain("Context was compacted.")
      expect(turn2Reminder).toContain('"openchamber.checkout"')
      expect(turn2Reminder).toContain('"openchamber.lead"')
      expect(turn2Reminder).toContain('"openchamber.lead-brief"')
      expect(turn2Reminder).not.toContain(LEAD_VALUE)
      expect(turn2Reminder).not.toContain(LEAD_BRIEF_V1)
      expect(turn2Reminder).not.toContain(CHECKOUT_V1)
      expect(turn2Reminder).not.toContain("# Code Mode")
      expect(turn2Reminder.endsWith("\n\n")).toBe(true)
      expect(procs[0].promptCalls[2].blocks[1]).toEqual({ type: "text", text: "Turn 2" })

      // Mid-session changes BEFORE Compact #2: lead-brief updated, checkout removed,
      // memory added, and Code Mode catalog gains `figma`.
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
        { key: "openchamber.memory", value: MEMORY_VALUE },
      ]
      bridge.markApiInstructionsDirty(sid)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG_V2,
        apiInstructions: normalizeApiInstructionEntries([
          { key: "openchamber.checkout", value: CHECKOUT_V1 },
          { key: "openchamber.lead", value: LEAD_VALUE },
          { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
        ]),
      })
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[3].blocks.length).toBeGreaterThan(1)

      // Compact #2 drops Turn 3's <USER_REQUEST> deltas while agy still holds S0!
      const compact2 = await bridge.compactSession(sid, { fallbackSummary: "fallback 2" })
      expect(compact2.compactedNative).toBe(true)

      // Turn 4 (no further changes after Compact #2): must re-send ONLY diff(S0, Live)
      // — updated lead-brief, removed checkout invalidation, added memory, added figma —
      // WITHOUT duplicating unchanged openchamber.lead or unchanged Code Mode namespaces.
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 4" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      const turn4Blocks = procs[0].promptCalls[5].blocks
      const turn4Prelude = turn4Blocks
        .slice(0, -1)
        .map((b: any) => b.text)
        .join("\n")
      expect(turn4Blocks.at(-1)).toEqual({ type: "text", text: "Turn 4" })
      expect(turn4Prelude).toContain(
        'The context under "openchamber.lead-brief" changed and supersedes the previous value:',
      )
      expect(turn4Prelude).toContain(LEAD_BRIEF_V2)
      expect(turn4Prelude).toContain(
        'The context under "openchamber.checkout" no longer applies. Disregard it.',
      )
      expect(turn4Prelude).toContain('<context key="openchamber.memory">')
      expect(turn4Prelude).toContain(MEMORY_VALUE)
      expect(turn4Prelude).not.toContain(LEAD_VALUE)
      expect(turn4Prelude).toContain("- figma (10 tools, none shown)")
      expect(turn4Prelude).not.toContain("- openchamber (1 tool, none shown)")
      expect(turn4Prelude).not.toContain("restored after compaction")

      // Turn 5 returns to zero-delta steady state.
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 5" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[6].blocks).toEqual([{ type: "text", text: "Turn 5" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("detects agy internal auto-compaction via step_type=23 checkpoint advancement and restores diff(S0, Live)", async () => {
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    let checkpointIdx = -1
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })
    try {
      const sid = "ses-agy-auto-compact"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      // Mid-session delta: lead-brief updates V1 -> V2
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      bridge.markApiInstructionsDirty(sid)
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[1].blocks[0].text).toContain(LEAD_BRIEF_V2)

      // agy internally writes a CHECKPOINT step (no plugin /compact call)
      checkpointIdx = 453

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn3Blocks = procs[0].promptCalls[2].blocks
      expect(turn3Blocks).toHaveLength(2)
      expect(turn3Blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(turn3Blocks[0].text).not.toContain(LEAD_VALUE)
      expect(turn3Blocks[0].text).not.toContain("# Code Mode")
      expect(turn3Blocks[1]).toEqual({ type: "text", text: "Turn 3" })

      // Next turn with unchanged checkpointIdx sends only the user message.
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 4" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[3].blocks).toEqual([{ type: "text", text: "Turn 4" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("session.compaction.ended reconciles refreshed api/* entries without duplicating unchanged context", async () => {
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })
    try {
      const sid = "ses-compaction-ended-reconcile"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Turn 1" }])

      // Another compaction hook refreshed lead-brief without emitting instructions.updated
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      bridge.handleCompactionEnded(sid, "external summary")

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn2Blocks = procs[0].promptCalls[1].blocks
      expect(turn2Blocks).toHaveLength(2)
      expect(turn2Blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(turn2Blocks[0].text).not.toContain(LEAD_VALUE)
      expect(turn2Blocks[0].text).not.toContain("# Code Mode")
      expect(turn2Blocks[1]).toEqual({ type: "text", text: "Turn 2" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("fresh bridge resume after a native /compact restores ONLY diff(S0, Live) from durable v2 sync record", async () => {
    let liveEntries = [
      { key: "openchamber.checkout", value: CHECKOUT_V1 },
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs1: any[] = []
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, nativeCompact: true })
        procs1.push(p)
        return p
      },
    })
    const sid = "ses-compact-reload"
    try {
      bridge1.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm1 = bridge1.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm1.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      // Update lead-brief and remove checkout before compacting
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      bridge1.markApiInstructionsDirty(sid)
      await readAllParts(
        (
          await lm1.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const compact = await bridge1.compactSession(sid, { fallbackSummary: "fallback" })
      expect(compact.compactedNative).toBe(true)
    } finally {
      await bridge1.disposeAll()
    }

    // Simulate a plugin reload: new bridge, same persisted ACP session id and v2 sync record.
    const procs2: any[] = []
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
        procs2.push(p)
        return p
      },
    })
    try {
      bridge2.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm2 = bridge2.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs2[0].resumeSessionCalls).toHaveLength(1)
      expect(procs2[0].resumeSessionCalls[0].systemPromptAppend).toBeUndefined()
      const blocks = procs2[0].promptCalls[0].blocks
      expect(blocks).toHaveLength(2)
      expect(blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(blocks[0].text).toContain(
        'The context under "openchamber.checkout" no longer applies. Disregard it.',
      )
      expect(blocks[0].text).not.toContain(LEAD_VALUE)
      expect(blocks[0].text).not.toContain("# Code Mode")
      expect(blocks[1]).toEqual({ type: "text", text: "Turn 3" })
    } finally {
      await bridge2.disposeAll()
    }
  })

  test("fresh bridge resume sends ONLY per-key delta when host context drifted while unloaded", async () => {
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs1: any[] = []
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs1.push(p)
        return p
      },
    })
    const sid = "ses-reload-drift"
    try {
      bridge1.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm1 = bridge1.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm1.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
    } finally {
      await bridge1.disposeAll()
    }

    liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
    ]
    const procs2: any[] = []
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
        procs2.push(p)
        return p
      },
    })
    try {
      bridge2.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm2 = bridge2.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs2[0].resumeSessionCalls).toHaveLength(1)
      const blocks = procs2[0].promptCalls[0].blocks
      expect(blocks).toHaveLength(2)
      expect(blocks[0].text).toContain(
        'The context under "openchamber.lead-brief" changed and supersedes the previous value:',
      )
      expect(blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(blocks[0].text).not.toContain(LEAD_BRIEF_V1)
      expect(blocks[0].text).not.toContain(LEAD_VALUE)
      expect(blocks[0].text).not.toContain("# Code Mode")
      expect(blocks[1]).toEqual({ type: "text", text: "Turn 2" })
    } finally {
      await bridge2.disposeAll()
    }
  })

  test("cold resume before context hook (warmSession) does NOT falsely treat empty catalog as drift or duplicate Code Mode", async () => {
    const liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    // Part A: v2 persisted session warmed before context hook arrives
    {
      const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
      const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => makeFakeProc({ supportsAppend: true }),
      })
      const sid = "ses-cold-warm-v2"
      try {
        bridge1.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
          apiInstructions: normalizeApiInstructionEntries(liveEntries),
        })
        const lm1 = bridge1.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm1.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
      } finally {
        await bridge1.disposeAll()
      }

      const procs2: any[] = []
      const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
          procs2.push(p)
          return p
        },
      })
      try {
        // Warm BEFORE context hook runs (contextSnapshot is undefined!)
        await bridge2.warmSession(sid)
        for (let i = 0; i < 30 && procs2[0]?.resumeSessionCalls.length !== 1; i++) {
          await new Promise((r) => setTimeout(r, 10))
        }
        expect(procs2[0].resumeSessionCalls).toHaveLength(1)

        // Now context hook arrives with unchanged api/* and Code Mode catalog
        bridge2.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
          apiInstructions: normalizeApiInstructionEntries(liveEntries),
        })
        const lm2 = bridge2.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm2.doStream({
              prompt: [
                { role: "user", content: [{ type: "text", text: "Turn 1" }] },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Done." }],
                  providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
                },
                { role: "user", content: [{ type: "text", text: "Turn 2" }] },
              ],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        // Zero false drift, zero duplicate catalog or api/* baseline!
        expect(procs2[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Turn 2" }])
      } finally {
        await bridge2.disposeAll()
      }
    }

    // Part B: legacy pre-v2 session without context-sync record warmed before context hook
    // (both with and without entry.list API)
    for (const includeInstructionsApi of [true, false]) {
      const { ctx, storage } = makeMockCtx(
        includeInstructionsApi
          ? { liveEntries: () => liveEntries }
          : { includeInstructionsApi: false },
      )
      const sid = `ses-cold-warm-legacy-${includeInstructionsApi ? "live" : "nolive"}`
      storage.set(`antigravity-acp:session:${sid}`, `acp-legacy-warm-${includeInstructionsApi ? 1 : 2}`)
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
          procs.push(p)
          return p
        },
      })
      try {
        await bridge.warmSession(sid)
        for (let i = 0; i < 30 && procs[0]?.resumeSessionCalls.length !== 1; i++) {
          await new Promise((r) => setTimeout(r, 10))
        }
        expect(procs[0].resumeSessionCalls).toHaveLength(1)

        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
          apiInstructions: normalizeApiInstructionEntries(liveEntries),
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Turn 1" }])
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("legacy session without recorded S0 baseline falls back to a one-time conservative refresh after /compact", async () => {
    const liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
    ]
    const { ctx, storage } = makeMockCtx({ liveEntries: () => liveEntries })
    const sid = "ses-legacy-compact"
    storage.set(`antigravity-acp:session:${sid}`, "acp-legacy-compact-1")
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true, nativeCompact: true })
        procs.push(p)
        return p
      },
    })
    try {
      const compact = await bridge.compactSession(sid, { fallbackSummary: "fallback" })
      expect(compact.compactedNative).toBe(true)

      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn1Prelude = procs[0].promptCalls[1].blocks
        .slice(0, -1)
        .map((b: any) => b.text)
        .join("\n")
      expect(turn1Prelude).toContain("restored after compaction and supersedes any earlier copies")
      expect(turn1Prelude).toContain(LEAD_BRIEF_V2)

      // Next turn returns to normal delta-only mode.
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[2].blocks).toEqual([{ type: "text", text: "Turn 2" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("updateContextSnapshot self-heals when input.system api/* epoch changes without a session.instructions.updated event", async () => {
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })
    try {
      const sid = "ses-context-hook-self-heal"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Turn 1" }])

      // Event missed, but OpenCode's context hook delivers updated input.system api/* snapshot.
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn2Blocks = procs[0].promptCalls[1].blocks
      expect(turn2Blocks).toHaveLength(2)
      expect(turn2Blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(turn2Blocks[0].text).not.toContain(LEAD_VALUE)
      expect(turn2Blocks[1]).toEqual({ type: "text", text: "Turn 2" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("brand-new session initializes checkpoint watermark to -1 even before agy creates its DB, catching first-turn internal auto-compaction", async () => {
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    // Simulates real `readAgyCheckpointStepBaseline`: DB does not exist yet on session/new.
    let checkpointIdx: number | undefined = undefined
    const { ctx, storage } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })
    try {
      const sid = "ses-fresh-uncreated-db-autocompact"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const persisted = JSON.parse(String(storage.get(`antigravity-acp:context-sync:${sid}`)))
      expect(persisted.lastCheckpointStepIdx).toBe(-1)

      // Mid-turn or Turn 1 internal auto-compaction lands alongside a lead-brief update.
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      checkpointIdx = 12

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn2Blocks = procs[0].promptCalls[1].blocks
      expect(turn2Blocks).toHaveLength(2)
      expect(turn2Blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(turn2Blocks[0].text).not.toContain(LEAD_VALUE)
      expect(turn2Blocks[1]).toEqual({ type: "text", text: "Turn 2" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("cold resume of legacy session without S0 baseline triggers conservative refresh when agy auto-compacted while unloaded", async () => {
    const liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
    ]
    let checkpointIdx = 5
    const { ctx, storage } = makeMockCtx({ liveEntries: () => liveEntries })
    const sid = "ses-legacy-offline-autocompact"
    storage.set(`antigravity-acp:session:${sid}`, "acp-legacy-offline-1")

    // First resume persists delivered* + lastCheckpointStepIdx=5 (without S0 baseline*).
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: () => makeFakeProc({ supportsAppend: true, resumeSucceeds: true }),
    })
    try {
      bridge1.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm1 = bridge1.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm1.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
    } finally {
      await bridge1.disposeAll()
    }

    // While unloaded, agy internally compacts (step_type=23 advances 5 -> 18).
    checkpointIdx = 18
    const procs2: any[] = []
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
        procs2.push(p)
        return p
      },
    })
    try {
      bridge2.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm2 = bridge2.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const prelude = procs2[0].promptCalls[0].blocks
        .slice(0, -1)
        .map((b: any) => b.text)
        .join("\n")
      expect(prelude).toContain("restored after compaction and supersedes any earlier copies")
      expect(prelude).toContain(LEAD_BRIEF_V2)
      expect(procs2[0].promptCalls[0].blocks.at(-1)).toEqual({ type: "text", text: "Turn 2" })
    } finally {
      await bridge2.disposeAll()
    }
  })

  test("transient entry.list failure never regresses mid-epoch api/* back to stale input.system and retries next turn", async () => {
    const LEAD_BRIEF_V3 = "Goal: v3 brief after transient retry."
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    let failLiveList = false
    const { ctx } = makeMockCtx({
      liveEntries: async () => {
        if (failLiveList) throw new Error("transient entry.list error")
        return liveEntries
      },
    })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })
    try {
      const sid = "ses-transient-live-list-fail"
      // Same-epoch input.system stays frozen at V1.
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      // Mid-epoch update V1 -> V2 delivered via entry.list.
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      bridge.markApiInstructionsDirty(sid)
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[1].blocks[0].text).toContain(LEAD_BRIEF_V2)

      // Turn 3: V2 -> V3 arrives, but entry.list transiently throws.
      // MUST NOT fall back to frozen V1 snapshot or clear the dirty flag!
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V3 },
      ]
      failLiveList = true
      bridge.markApiInstructionsDirty(sid)
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[2].blocks).toEqual([{ type: "text", text: "Turn 3" }])

      // Turn 4: entry.list recovers without another event -> retries and delivers V3!
      failLiveList = false
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 4" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[3].blocks).toHaveLength(2)
      expect(procs[0].promptCalls[3].blocks[0].text).toContain(LEAD_BRIEF_V3)
      expect(procs[0].promptCalls[3].blocks[1]).toEqual({ type: "text", text: "Turn 4" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("hosts without entry.list handle empty api/* cleanly (clear legacy rebaseline, emit full removal, and remove stale storage)", async () => {
    // Part A: legacy session without entry.list and with 0 api/* entries clears pendingLegacyContextRebaseline
    {
      const { ctx, storage } = makeMockCtx({ includeInstructionsApi: false })
      const sid = "ses-nolive-empty-api-legacy"
      storage.set(`antigravity-acp:session:${sid}`, "acp-nolive-1")
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true, nativeCompact: true })
          procs.push(p)
          return p
        },
      })
      try {
        const compact = await bridge.compactSession(sid, { fallbackSummary: "fallback" })
        expect(compact.compactedNative).toBe(true)

        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        const internal = (bridge as any).sessions.get(sid)
        expect(internal.pendingLegacyContextRebaseline).toBe(false)
        await internal.contextSyncWrite
        const persisted = JSON.parse(String(storage.get(`antigravity-acp:context-sync:${sid}`)))
        expect(persisted.pendingLegacyContextRebaseline).toBeUndefined()
      } finally {
        await bridge.disposeAll()
      }
    }

    // Part B: host without entry.list removes ALL api/* entries -> emits disregard notice once
    {
      const { ctx } = makeMockCtx({ includeInstructionsApi: false })
      const sid = "ses-nolive-remove-all-api"
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true })
          procs.push(p)
          return p
        },
      })
      try {
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
          apiInstructions: normalizeApiInstructionEntries([
            { key: "openchamber.checkout", value: CHECKOUT_V1 },
          ]),
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        // All api/* entries removed from input.system
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        })
        await readAllParts(
          (
            await lm.doStream({
              prompt: [
                { role: "user", content: [{ type: "text", text: "Turn 1" }] },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Done." }],
                  providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
                },
                { role: "user", content: [{ type: "text", text: "Turn 2" }] },
              ],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].promptCalls[1].blocks).toHaveLength(2)
        expect(procs[0].promptCalls[1].blocks[0].text).toContain(
          'The context under "openchamber.checkout" no longer applies. Disregard it.',
        )
        // Turn 3 has zero further delta
        await readAllParts(
          (
            await lm.doStream({
              prompt: [
                { role: "user", content: [{ type: "text", text: "Turn 1" }] },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Done." }],
                  providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
                },
                { role: "user", content: [{ type: "text", text: "Turn 3" }] },
              ],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].promptCalls[2].blocks).toEqual([{ type: "text", text: "Turn 3" }])
      } finally {
        await bridge.disposeAll()
      }
    }

    // Part C: legacy session without append support, catalog, or DB removes stale pendingLegacyContextRebaseline record once cleared
    {
      const { ctx, storage } = makeMockCtx({ includeInstructionsApi: false })
      const sid = "ses-legacy-clear-storage"
      storage.set(`antigravity-acp:session:${sid}`, "acp-legacy-noappend-1")
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        readCheckpointStepBaseline: () => undefined,
        createProc: () =>
          makeFakeProc({ supportsAppend: false, resumeSucceeds: true, nativeCompact: true }),
      })
      try {
        const compact = await bridge.compactSession(sid, { fallbackSummary: "fallback" })
        expect(compact.compactedNative).toBe(true)
        expect(storage.get(`antigravity-acp:context-sync:${sid}`)).toContain(
          '"pendingLegacyContextRebaseline":true',
        )

        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: {},
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        const internal = (bridge as any).sessions.get(sid)
        expect(internal.pendingLegacyContextRebaseline).toBe(false)
        await internal.contextSyncWrite
        expect(storage.get(`antigravity-acp:context-sync:${sid}`)).toBeUndefined()
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("cold-warmed legacy session clears adoptUnrecorded flags after an empty Turn 1 so Turn 2 delivers newly added api/* and Code Mode catalog", async () => {
    const { ctx, storage } = makeMockCtx({ includeInstructionsApi: false })
    const sid = "ses-cold-warm-empty-turn1"
    storage.set(`antigravity-acp:session:${sid}`, "acp-legacy-empty-turn1")
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
        procs.push(p)
        return p
      },
    })
    try {
      await bridge.warmSession(sid)
      for (let i = 0; i < 30 && procs[0]?.resumeSessionCalls.length !== 1; i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(procs[0].resumeSessionCalls).toHaveLength(1)

      // Turn 1: context hook arrives with NO codeModeCatalog and NO api/* entries.
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: {},
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Turn 1" }])

      // Turn 2: MCP catalog and api/* entry appear for the first time -> MUST be delivered!
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries([
          { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
        ]),
      })
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn2Prelude = procs[0].promptCalls[1].blocks
        .slice(0, -1)
        .map((b: any) => b.text)
        .join("\n")
      expect(turn2Prelude).toContain(LEAD_BRIEF_V2)
      expect(turn2Prelude).toContain("# Code Mode")
      expect(procs[0].promptCalls[1].blocks.at(-1)).toEqual({ type: "text", text: "Turn 2" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("pre-warmed 0-turn session refreshes in-place on Turn 1 when api/* arrives, without redundant refresh if live entry.list already had fresher data", async () => {
    // Part A: no entry.list API -> pre-warmed session gets api/* from Turn 1 context hook
    {
      const { ctx } = makeMockCtx({ includeInstructionsApi: false })
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true })
          procs.push(p)
          return p
        },
      })
      try {
        const sid = "ses-warm-api"
        await bridge.warmSession(sid)
        // Wait for background warm to finish
        for (let i = 0; i < 30 && procs[0]?.newSessionCalls.length !== 1; i++) {
          await new Promise((r) => setTimeout(r, 10))
        }
        expect(procs[0].newSessionCalls).toHaveLength(1)
        expect(procs[0].newSessionCalls[0].systemPromptAppend).toBeUndefined()

        // Turn 1 context hook arrives with api/* (even without codeModeCatalog!)
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: {},
          apiInstructions: normalizeApiInstructionEntries([
            { key: "openchamber.lead", value: LEAD_VALUE },
          ]),
        })

        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Hello lead" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )

        // Refreshed in-place on the SAME proc before Turn 1
        expect(procs).toHaveLength(1)
        expect(procs[0].newSessionCalls).toHaveLength(2)
        expect(procs[0].newSessionCalls[1].systemPromptAppend).toContain(
          '<context key="openchamber.lead">',
        )
      } finally {
        await bridge.disposeAll()
      }
    }

    // Part B: live entry.list ALREADY served fresher lead-brief v2 during warm;
    // Turn 1 context hook brings frozen initial_values v1 -> MUST NOT trigger redundant refresh
    {
      const { ctx } = makeMockCtx({
        liveEntries: () => [
          { key: "openchamber.lead", value: LEAD_VALUE },
          { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
        ],
      })
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true })
          procs.push(p)
          return p
        },
      })
      try {
        const sid = "ses-warm-live-fresh"
        // Pre-populate tools snapshot so toolSignature doesn't trigger a refresh
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
          apiInstructions: normalizeApiInstructionEntries([
            { key: "openchamber.lead", value: LEAD_VALUE },
            { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
          ]),
        })
        await bridge.warmSession(sid)
        for (let i = 0; i < 30 && procs[0]?.newSessionCalls.length !== 1; i++) {
          await new Promise((r) => setTimeout(r, 10))
        }
        expect(procs[0].newSessionCalls).toHaveLength(1)
        expect(procs[0].newSessionCalls[0].systemPromptAppend).toContain(LEAD_BRIEF_V2)

        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )

        expect(procs[0].newSessionCalls).toHaveLength(1) // No redundant recreate!
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("resumeSession omits systemPromptAppend because agy already persists the original append", async () => {
    const { ctx, storage } = makeMockCtx({
      liveEntries: () => [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
        { key: "openchamber.checkout", value: CHECKOUT_V2 },
      ],
    })
    const sid = "ses-resume-latest-api"
    storage.set(`antigravity-acp:session:${sid}`, "acp-persisted-1")

    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
        procs.push(p)
        return p
      },
    })

    try {
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries([
          { key: "openchamber.lead", value: LEAD_VALUE },
          { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
        ]),
      })

      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Resume work" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs[0].resumeSessionCalls).toHaveLength(1)
      expect(procs[0].resumeSessionCalls[0].systemPromptAppend).toBeUndefined()
      expect(procs[0].newSessionCalls).toHaveLength(0)
      // Fresh bridge has no prior delivered state, so live values become the
      // baseline without re-injecting a full catalog/api delta into the prompt.
      expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Resume work" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("parked session resume sends catalog/api drift as prompt deltas without resending systemPromptAppend", async () => {
    let liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, resumeSucceeds: true })
        procs.push(p)
        return p
      },
    })

    try {
      const sid = "ses-resume-delta-after-park"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })

      const lm = bridge.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs[0].newSessionCalls).toHaveLength(1)
      expect(String(procs[0].newSessionCalls[0].systemPromptAppend ?? "")).toContain(LEAD_BRIEF_V1)

      expect(await bridge.parkSessionProc(sid)).toBe(true)

      // Drift while parked: lead-brief updates and a new catalog namespace arrives.
      liveEntries = [
        { key: "openchamber.lead", value: LEAD_VALUE },
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
      ]
      bridge.markApiInstructionsDirty(sid)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: `${SAMPLE_CODEMODE_CATALOG}\n- figma (1 tool, 1 shown)\n  - tools.figma.get_file(): Promise<unknown>`,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      const resumedProc = procs[1]
      expect(resumedProc.resumeSessionCalls).toHaveLength(1)
      expect(resumedProc.resumeSessionCalls[0].sessionId).toBe("acp-sess-1")
      expect(resumedProc.resumeSessionCalls[0].systemPromptAppend).toBeUndefined()
      const blocks = resumedProc.promptCalls[0].blocks
      expect(blocks.at(-1)).toEqual({ type: "text", text: "Turn 2" })
      const prelude = blocks.slice(0, -1).map((b: any) => b.text).join("\n")
      expect(prelude).toContain("figma")
      expect(prelude).toContain(
        'The context under "openchamber.lead-brief" changed and supersedes the previous value:',
      )
      expect(prelude).toContain(LEAD_BRIEF_V2)
      expect(prelude).not.toContain(LEAD_BRIEF_V1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Pure ACP mode and older agy without systemPrompt.append skip both initial api/* and mid-session deltas", async () => {
    // 1. Pure ACP mode -> zero systemPromptAppend and zero delta
    {
      let liveEntries = [{ key: "openchamber.lead", value: LEAD_VALUE }]
      const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: true })
          procs.push(p)
          return p
        },
      })
      try {
        const sid = "ses-pure-no-api"
        await bridge.setCodeMode(sid, false)
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: {},
          apiInstructions: normalizeApiInstructionEntries(liveEntries),
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Pure turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].newSessionCalls[0].systemPromptAppend).toBeUndefined()

        liveEntries = [{ key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 }]
        bridge.markApiInstructionsDirty(sid)
        await readAllParts(
          (
            await lm.doStream({
              prompt: [
                { role: "user", content: [{ type: "text", text: "Pure turn 1" }] },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "ok" }],
                  providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
                },
                { role: "user", content: [{ type: "text", text: "Pure turn 2" }] },
              ],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].promptCalls[1].blocks).toEqual([{ type: "text", text: "Pure turn 2" }])
      } finally {
        await bridge.disposeAll()
      }
    }

    // 2. Older agy without systemPrompt.append -> silently skips both initial api/* and deltas
    {
      let liveEntries = [{ key: "openchamber.lead", value: LEAD_VALUE }]
      const { ctx } = makeMockCtx({ liveEntries: () => liveEntries })
      const procs: any[] = []
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
        pluginConfig: resolvePluginConfig(undefined, {}),
        discoverAgyMcps: () => [],
        createProc: () => {
          const p = makeFakeProc({ supportsAppend: false })
          procs.push(p)
          return p
        },
      })
      try {
        const sid = "ses-legacy-agy"
        bridge.updateContextSnapshot(sid, {
          systemText: "",
          agent: "build",
          tools: { execute: { description: "Run JS", input: { type: "object" } } },
          apiInstructions: normalizeApiInstructionEntries(liveEntries),
        })
        const lm = bridge.createLanguageModel("gemini-4-neon")
        await readAllParts(
          (
            await lm.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "Legacy turn 1" }] }],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].newSessionCalls[0].systemPromptAppend).toBeUndefined()
        expect(procs[0].promptCalls[0].blocks).toEqual([{ type: "text", text: "Legacy turn 1" }])

        liveEntries = [{ key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 }]
        bridge.markApiInstructionsDirty(sid)
        await readAllParts(
          (
            await lm.doStream({
              prompt: [
                { role: "user", content: [{ type: "text", text: "Legacy turn 1" }] },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "ok" }],
                  providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
                },
                { role: "user", content: [{ type: "text", text: "Legacy turn 2" }] },
              ],
              headers: { "x-opencode-session-id": sid },
            } as any)
          ).stream,
        )
        expect(procs[0].promptCalls[1].blocks).toEqual([{ type: "text", text: "Legacy turn 2" }])
      } finally {
        await bridge.disposeAll()
      }
    }
  })

  test("monotonic apiInstructionsVersion retains updates that arrive while entry.list is in flight", async () => {
    let callCount = 0
    let releaseFirstFetch!: () => void
    const firstFetchGate = new Promise<void>((r) => {
      releaseFirstFetch = r
    })
    let liveEntries: Array<{ key: string; value: unknown }> = [
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]

    const { ctx } = makeMockCtx({
      liveEntries: async () => {
        callCount++
        if (callCount === 2) {
          await firstFetchGate
          return [{ key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 }]
        }
        return liveEntries
      },
    })

    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })

    try {
      const sid = "ses-concurrent-api-update"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")

      // Turn 1 (callCount === 1)
      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      // Mark dirty -> Turn 2 starts and pauses inside fetchLiveApiInstructions (callCount === 2)
      bridge.markApiInstructionsDirty(sid)
      const turn2Promise = lm.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Turn 1" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "r1" }],
            providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
          },
          { role: "user", content: [{ type: "text", text: "Turn 2" }] },
        ],
        headers: { "x-opencode-session-id": sid },
      } as any)

      // While Turn 2's entry.list is in flight, another update lands (v3)
      for (let i = 0; i < 20 && callCount < 2; i++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      liveEntries = [
        { key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 },
        { key: "openchamber.memory", value: MEMORY_VALUE },
      ]
      bridge.markApiInstructionsDirty(sid)
      releaseFirstFetch()
      await readAllParts((await turn2Promise).stream)

      // Turn 2 delivered v2; Turn 3 MUST still detect dirty version and deliver memory addition!
      expect(procs[0].promptCalls[1].blocks[0].text).toContain(LEAD_BRIEF_V2)
      expect(procs[0].promptCalls[1].blocks[0].text).not.toContain(MEMORY_VALUE)

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "r1" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "r2" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs[0].promptCalls[2].blocks[0].text).toContain(MEMORY_VALUE)
      expect(procs[0].promptCalls[2].blocks[1]).toEqual({ type: "text", text: "Turn 3" })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("index.ts wires context hook for api/* and subscribes to session.instructions.updated without triggering interrupt", async () => {
    let contextHook: ((input: any) => Effect.Effect<void>) | undefined
    let subscribedTypes: string[] = []
    let rpcHandlers: Record<string, (input: any) => Effect.Effect<any>> = {}

    let releaseEvents!: () => void
    const eventsGate = new Promise<void>((r) => {
      releaseEvents = r
    })
    const events = [
      {
        type: "session.instructions.updated",
        data: { sessionID: "ses-idx-api", delta: { "core/date": "h1" } },
      },
      {
        type: "session.instructions.updated",
        data: { sessionID: "ses-idx-api", delta: { "api/openchamber.lead-brief": "h2" } },
      },
    ]

    const ctx: any = {
      location: { directory: "/tmp/acp-index-api-test" },
      options: {},
      storage: {
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        remove: () => Effect.void,
      },
      mcp: { transform: () => Effect.void },
      provider: { transform: () => Effect.void, reload: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      session: {
        hook: (name: string, fn: any) => {
          if (name === "context") contextHook = fn
          return Effect.void
        },
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-index-api-test" } }),
        update: () => Effect.void,
        synthetic: () => Effect.succeed({}),
      },
      command: { transform: () => Effect.void },
      rpc: {
        register: (_def: any, handlers: any) => {
          rpcHandlers = handlers
          return Effect.void
        },
      },
      event: {
        subscribe: (opts: any) => {
          subscribedTypes = opts?.types ?? []
          return Stream.fromEffect(Effect.promise(() => eventsGate)).pipe(
            Stream.flatMap(() => Stream.fromIterable(events)),
          )
        },
      },
      permission: { assert: () => Effect.void },
    }

    const dirtyCalls: string[] = []
    const interruptCalls: string[] = []
    const capturedSnapshots: Array<{ readonly sessionID: string; readonly input: any }> = []
    const origUpdateSnapshot = SessionBridgeManager.prototype.updateContextSnapshot
    const origMarkDirty = SessionBridgeManager.prototype.markApiInstructionsDirty
    const origInterrupt = SessionBridgeManager.prototype.handleInterrupt

    SessionBridgeManager.prototype.updateContextSnapshot = function (sessionID, input) {
      capturedSnapshots.push({ sessionID, input })
      return origUpdateSnapshot.call(this, sessionID, input)
    }
    SessionBridgeManager.prototype.markApiInstructionsDirty = function (sessionID) {
      dirtyCalls.push(sessionID)
      return origMarkDirty.call(this, sessionID)
    }
    SessionBridgeManager.prototype.handleInterrupt = function (sessionID, reason) {
      interruptCalls.push(`${sessionID}:${reason}`)
      return origInterrupt.call(this, sessionID, reason)
    }

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* (plugin as any).effect(ctx)
            expect(contextHook).toBeDefined()
            expect(subscribedTypes).toContain("session.instructions.updated")

            // Code Mode ON -> extracts api/* alongside core/codemode
            const inputCm: any = {
              sessionID: "ses-idx-api",
              model: { providerID: ACP_PROVIDER_ID },
              agent: "build",
              system: [
                "Outer prompt",
                {
                  metadata: {
                    experimental: {
                      instructions: [
                        { key: "core/instructions", text: "SHOULD_NOT_LEAK" },
                        { key: "core/codemode-agents", text: "SHOULD_NOT_LEAK_AGENTS" },
                        { key: "core/codemode", text: SAMPLE_CODEMODE_CATALOG },
                        {
                          key: "api/openchamber.lead",
                          text: renderApiInstructionBlock("openchamber.lead", LEAD_VALUE),
                        },
                      ],
                    },
                  },
                },
              ],
              messages: [],
              tools: { execute: { description: "Run JS", input: { type: "object" } } },
            }
            yield* contextHook!(inputCm)
            expect(inputCm.system).toEqual([])
            const cmSnap = capturedSnapshots.find((s) => s.sessionID === "ses-idx-api")
            expect(cmSnap?.input.apiInstructions?.get("openchamber.lead")).toContain(LEAD_VALUE)
            expect(cmSnap?.input.apiInstructions?.size).toBe(1)

            // Pure ACP -> skips api/* completely
            yield* rpcHandlers.setCodeMode({ sessionID: "ses-idx-pure", codeModeEnabled: false })
            const inputPure: any = {
              sessionID: "ses-idx-pure",
              model: { providerID: ACP_PROVIDER_ID },
              agent: "build",
              system: [
                {
                  metadata: {
                    experimental: {
                      instructions: [
                        {
                          key: "api/openchamber.lead",
                          text: renderApiInstructionBlock("openchamber.lead", LEAD_VALUE),
                        },
                      ],
                    },
                  },
                },
              ],
              messages: [],
              tools: {},
            }
            yield* contextHook!(inputPure)
            const pureSnap = capturedSnapshots.find((s) => s.sessionID === "ses-idx-pure")
            expect(pureSnap?.input.apiInstructions).toBeUndefined()

            // Now release the event stream AFTER ses-idx-api exists in the bridge
            releaseEvents()
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)))
          }),
        ),
      )

      expect(interruptCalls.filter((c) => c.startsWith("ses-idx-api:"))).toEqual([])
      // Only the api/* event triggers markApiInstructionsDirty (not the core/date event)
      expect(dirtyCalls).toEqual(["ses-idx-api"])
    } finally {
      SessionBridgeManager.prototype.updateContextSnapshot = origUpdateSnapshot
      SessionBridgeManager.prototype.markApiInstructionsDirty = origMarkDirty
      SessionBridgeManager.prototype.handleInterrupt = origInterrupt
    }
  })
})

describe("Trailing consecutive role:user messages (multi-quote / synthetic + user turns)", () => {
  test("buildThinAcpPromptBlocks preserves all consecutive trailing user messages in order and excludes earlier turns", () => {
    const imgB64 = Buffer.from("fake-png-bytes").toString("base64")
    const blocks = buildThinAcpPromptBlocks([
      { role: "user", content: [{ type: "text", text: "Earlier turn question" }] },
      { role: "assistant", content: [{ type: "text", text: "Earlier assistant reply" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Quote #1: option 1 -> yes" },
          { type: "file", data: `data:image/png;base64,${imgB64}`, mediaType: "image/png", filename: "q1.png" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Quote #2: legacy agy -> skip" }] },
      { role: "user", content: [{ type: "text", text: "Quote #3: custom agents -> not yet" }] },
      { role: "user", content: [{ type: "text", text: "Go ahead and implement" }] },
    ] as any)

    expect(blocks).toHaveLength(5)
    expect(blocks[0]).toEqual({ type: "text", text: "Quote #1: option 1 -> yes" })
    expect(blocks[1]).toEqual({ type: "image", data: imgB64, mimeType: "image/png" })
    expect(blocks[2]).toEqual({ type: "text", text: "Quote #2: legacy agy -> skip" })
    expect(blocks[3]).toEqual({ type: "text", text: "Quote #3: custom agents -> not yet" })
    expect(blocks[4]).toEqual({ type: "text", text: "Go ahead and implement" })
    expect(JSON.stringify(blocks)).not.toContain("Earlier turn question")
  })

  test("buildTextOnlyHandoffPromptBlocks keeps all trailing user messages (and attachments) as the active turn instead of folding them into history", () => {
    const imgB64 = Buffer.from("handoff-png").toString("base64")

    // 1. With prior foreign assistant history
    const withHistory = buildTextOnlyHandoffPromptBlocks([
      { role: "user", content: [{ type: "text", text: "Old turn" }] },
      { role: "assistant", content: [{ type: "text", text: "Foreign model reply" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Quote #1 -> yes" },
          { type: "file", data: `data:image/png;base64,${imgB64}`, mediaType: "image/png", filename: "shot.png" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Quote #2 -> skip" }] },
    ] as any)

    expect(withHistory).toHaveLength(4)
    expect((withHistory[0] as any).text).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect((withHistory[0] as any).text).toContain("[Historical user]: Old turn")
    expect((withHistory[0] as any).text).toContain("[Historical assistant]: Foreign model reply")
    expect((withHistory[0] as any).text).not.toContain("Quote #1")
    expect(withHistory[1]).toEqual({ type: "text", text: "Quote #1 -> yes" })
    expect(withHistory[2]).toEqual({ type: "image", data: imgB64, mimeType: "image/png" })
    expect(withHistory[3]).toEqual({ type: "text", text: "Quote #2 -> skip" })

    // 2. Brand-new Turn 1 with multiple consecutive user messages (no prior assistant turns)
    const brandNewMulti = buildTextOnlyHandoffPromptBlocks([
      { role: "user", content: [{ type: "text", text: "Quote #1 -> yes" }] },
      { role: "user", content: [{ type: "text", text: "Quote #2 -> skip" }] },
      { role: "user", content: [{ type: "text", text: "Quote #3 -> not yet" }] },
    ] as any)

    expect(brandNewMulti).toEqual([
      { type: "text", text: "Quote #1 -> yes" },
      { type: "text", text: "Quote #2 -> skip" },
      { type: "text", text: "Quote #3 -> not yet" },
    ])
  })

  test("doStream end-to-end forwards all consecutive multi-quote user messages on an active ACP session", async () => {
    const { ctx } = makeMockCtx()
    const procs: any[] = []
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-host-instructions-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true })
        procs.push(p)
        return p
      },
    })

    try {
      const sid = "ses-multi-quote"
      const lm = bridge.createLanguageModel("gemini-4-neon")

      await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Evaluate options" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Evaluate options" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Here are 3 options" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Quote 1: 可以" }] },
              { role: "user", content: [{ type: "text", text: "Quote 2: 跳过" }] },
              { role: "user", content: [{ type: "text", text: "Quote 3: 先不" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      expect(procs[0].promptCalls[1].blocks).toEqual([
        { type: "text", text: "Quote 1: 可以\n\n" },
        { type: "text", text: "Quote 2: 跳过\n\n" },
        { type: "text", text: "Quote 3: 先不" },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("Mid-session instruction notice filtering (Thin ACP boundary)", () => {
  test("stripDisallowedAcpInstructionMessages strips all system and instruction notice messages (including metadata-less role:system) with non-empty fallback", () => {
    const mkNotice = (id: string, instructionSources?: unknown) => ({
      id,
      role: "user",
      content: [{ type: "text", text: `notice:${id}` }],
      metadata: {
        notice: "instructions",
        ...(instructionSources !== undefined ? { instructionSources } : {}),
      },
    })
    const mkSystem = (id: string, text: string) => ({
      role: "system",
      content: text,
      // Real OpenCode 2.5.1 omits both `id` and `metadata` on role: "system" messages
      _tag: id,
    })
    const userMsg = { id: "u1", role: "user", content: [{ type: "text", text: "可以" }] }

    // Code Mode ON: strips ALL role:system notices (including metadata-less
    // OpenCode 2.5.1 notices) and ALL metadata.notice === "instructions"
    // messages (api/* & core/codemode flow through the bridge's single delta path).
    const codeModeMsgs: any[] = [
      mkSystem("sys-mcp", "New MCP server instructions..."),
      mkSystem("sys-memory", 'The context under "openchamber.memory" changed...'),
      mkSystem("sys-agents", "The instructions from /repo/AGENTS.md changed..."),
      mkNotice("mcp", ["core/mcp-guidance"]),
      mkNotice("multi-core", ["core/mcp-guidance", "core/instructions", "core/date"]),
      mkNotice("codemode", ["core/codemode"]),
      mkNotice("api", ["api/openchamber.memory"]),
      mkNotice("mixed-api", ["core/date", "api/openchamber.checkout"]),
      mkNotice("mixed-codemode", ["core/codemode", "core/mcp-guidance", "core/skill-guidance"]),
      mkNotice("unknown-empty", []),
      mkNotice("unknown-missing"),
      userMsg,
    ]
    stripDisallowedAcpInstructionMessages(codeModeMsgs, true)
    expect(codeModeMsgs.map((m) => m.id)).toEqual(["u1"])

    // Pure ACP (Code Mode OFF): identical complete stripping
    const pureAcpMsgs: any[] = [
      mkSystem("sys-codemode", "The Code Mode tool catalog has changed."),
      mkNotice("mcp", ["core/mcp-guidance"]),
      mkNotice("codemode", ["core/codemode"]),
      mkNotice("api", ["api/openchamber.memory"]),
      userMsg,
    ]
    stripDisallowedAcpInstructionMessages(pureAcpMsgs, false)
    expect(pureAcpMsgs.map((m) => m.id)).toEqual(["u1"])

    // Never leaves messages empty when every message would be stripped
    const onlyDisallowed: any[] = [mkNotice("mcp-only", ["core/mcp-guidance"])]
    stripDisallowedAcpInstructionMessages(onlyDisallowed, true)
    expect(onlyDisallowed.map((m) => m.id)).toEqual(["mcp-only"])
  })

  test("context and generate hooks enforce Thin ACP instruction notice filtering only for ACP models", async () => {
    let contextHook: ((input: any) => Effect.Effect<void>) | undefined
    let generateHook: ((input: any) => Effect.Effect<void>) | undefined
    let rpcHandlers: Record<string, (input: any) => Effect.Effect<any>> = {}

    const ctx: any = {
      location: { directory: "/tmp/acp-instruction-notice-test" },
      options: {},
      storage: {
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        remove: () => Effect.void,
      },
      mcp: { transform: () => Effect.void },
      provider: { transform: () => Effect.void, reload: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      session: {
        hook: (name: string, fn: any) => {
          if (name === "context") contextHook = fn
          if (name === "generate") generateHook = fn
          return Effect.void
        },
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-instruction-notice-test" } }),
        update: () => Effect.void,
        synthetic: () => Effect.succeed({}),
      },
      command: { transform: () => Effect.void },
      rpc: {
        register: (_def: any, handlers: any) => {
          rpcHandlers = handlers
          return Effect.void
        },
      },
      event: { subscribe: () => Stream.empty },
      permission: { assert: () => Effect.void },
    }

    const mkMessages = () => [
      {
        role: "system",
        content: "The Code Mode tool catalog has changed.\n\nThe following tool namespaces are no longer available and must not be used: `3000`.",
      },
      {
        id: "mcp-guidance",
        role: "user",
        content: [{ type: "text", text: "<system-update>3000-node-flow</system-update>" }],
        metadata: { notice: "instructions", instructionSources: ["core/mcp-guidance"] },
      },
      {
        id: "codemode-update",
        role: "user",
        content: [{ type: "text", text: "<system-update>codemode</system-update>" }],
        metadata: { notice: "instructions", instructionSources: ["core/codemode"] },
      },
      {
        id: "user-turn",
        role: "user",
        content: [{ type: "text", text: "可以" }],
      },
    ]

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(ctx)
          expect(contextHook).toBeDefined()
          expect(generateHook).toBeDefined()

          // 1. ACP model in Code Mode: strips ALL system/instruction notices
          //    (api/* and core/codemode updates flow via the bridge's single delta path)
          const acpCm: any = {
            sessionID: "ses-notice-cm",
            model: { providerID: ACP_PROVIDER_ID },
            agent: "build",
            system: [],
            messages: mkMessages(),
            tools: { execute: { description: "Run JS", input: { type: "object" } } },
          }
          yield* contextHook!(acpCm)
          expect(acpCm.messages.map((m: any) => m.id)).toEqual(["user-turn"])

          // 2. ACP model in Pure ACP: strips all system/instruction notices
          yield* rpcHandlers.setCodeMode({ sessionID: "ses-notice-pure", codeModeEnabled: false })
          const acpPure: any = {
            sessionID: "ses-notice-pure",
            model: { providerID: ACP_PROVIDER_ID },
            agent: "build",
            system: [],
            messages: mkMessages(),
            tools: {},
          }
          yield* contextHook!(acpPure)
          expect(acpPure.messages.map((m: any) => m.id)).toEqual(["user-turn"])

          // 3. Non-ACP model: preserves all system & instruction notices intact
          const nonAcp: any = {
            sessionID: "ses-notice-non-acp",
            model: { providerID: "anthropic" },
            agent: "build",
            system: [],
            messages: mkMessages(),
            tools: {},
          }
          yield* contextHook!(nonAcp)
          expect(nonAcp.messages.map((m: any) => m.id ?? m.role)).toEqual([
            "system",
            "mcp-guidance",
            "codemode-update",
            "user-turn",
          ])

          // 4. Auxiliary generate hook on ACP model: strips all instruction notices
          const acpGen: any = {
            sessionID: "ses-notice-gen",
            model: { providerID: ACP_PROVIDER_ID },
            system: [],
            messages: mkMessages(),
            tools: {},
          }
          yield* generateHook!(acpGen)
          expect(acpGen.messages.map((m: any) => m.id)).toEqual(["user-turn"])
        }),
      ),
    )
  })

  test("buildPostCompactionApiReminder lists only unchanged S0 keys without duplicating bodies, and separateAdjacentTextBlocks prevents gluing", () => {
    const s0 = normalizeApiInstructionEntries([
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.memory", value: MEMORY_VALUE },
    ])
    const s0Hashes = hashApiInstructionEntries(s0)
    const live = normalizeApiInstructionEntries([
      { key: "openchamber.lead", value: LEAD_BRIEF_V2 },
      { key: "openchamber.memory", value: MEMORY_VALUE },
      { key: "openchamber.checkout", value: CHECKOUT_V1 },
    ])

    const reminder = buildPostCompactionApiReminder(s0Hashes, live)
    expect(reminder).toBeDefined()
    expect(reminder).toContain('"openchamber.memory"')
    expect(reminder).not.toContain('"openchamber.lead"')
    expect(reminder).not.toContain('"openchamber.checkout"')
    expect(reminder).not.toContain(MEMORY_VALUE)

    expect(buildPostCompactionApiReminder(s0Hashes, new Map())).toBeUndefined()
    expect(buildPostCompactionApiReminder(undefined, live)).toBeUndefined()

    // separateAdjacentTextBlocks ensures blank-line separation only between adjacent text blocks
    expect(
      separateAdjacentTextBlocks([
        { type: "text", text: "Delta." },
        { type: "text", text: "User prompt" },
      ]),
    ).toEqual([
      { type: "text", text: "Delta.\n\n" },
      { type: "text", text: "User prompt" },
    ])
    expect(
      separateAdjacentTextBlocks([
        { type: "text", text: "Handoff\n" },
        { type: "text", text: "User prompt" },
      ]),
    ).toEqual([
      { type: "text", text: "Handoff\n\n" },
      { type: "text", text: "User prompt" },
    ])
    expect(
      separateAdjacentTextBlocks([
        { type: "text", text: "Already spaced\n\n" },
        { type: "text", text: "Next" },
      ]),
    ).toEqual([
      { type: "text", text: "Already spaced\n\n" },
      { type: "text", text: "Next" },
    ])
    expect(
      separateAdjacentTextBlocks([
        { type: "text", text: "Before image" },
        { type: "image", mimeType: "image/png", data: "AQID" },
        { type: "text", text: "After image" },
      ]),
    ).toEqual([
      { type: "text", text: "Before image" },
      { type: "image", mimeType: "image/png", data: "AQID" },
      { type: "text", text: "After image" },
    ])
    expect(
      separateAdjacentTextBlocks([
        { type: "text", text: "A" },
        { type: "text", text: "" },
        { type: "text", text: "B" },
      ]),
    ).toEqual([
      { type: "text", text: "A\n\n" },
      { type: "text", text: "" },
      { type: "text", text: "B" },
    ])
    expect(TEXT_ONLY_HANDOFF_HEADER).toContain("new session")
  })

  test("post-compaction api/* reminder persists across reload, fires on agy auto-compaction, and retries on transient entry.list failure", async () => {
    let failEntryList = false
    let checkpointIdx = -1
    const liveEntries = [
      { key: "openchamber.lead", value: LEAD_VALUE },
      { key: "openchamber.memory", value: MEMORY_VALUE },
    ]
    const { ctx } = makeMockCtx({
      liveEntries: () => {
        if (failEntryList) throw new Error("transient entry.list failure")
        return liveEntries
      },
    })

    const sid = "ses-compact-reminder-durable"
    const procs1: any[] = []
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-reminder-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, nativeCompact: true })
        procs1.push(p)
        return p
      },
    })
    try {
      bridge1.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm1 = bridge1.createLanguageModel("gemini-4-neon")
      await readAllParts(
        (
          await lm1.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      // Manual compact sets pendingPostCompactionApiReminder and persists it
      await bridge1.compactSession(sid, { fallbackSummary: "summary" })
    } finally {
      await bridge1.disposeAll()
    }

    // Reload bridge from shared ctx storage, with transient entry.list failure first
    const procs2: any[] = []
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-reminder-test", undefined, {
      pluginConfig: resolvePluginConfig(undefined, {}),
      discoverAgyMcps: () => [],
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: () => {
        const p = makeFakeProc({ supportsAppend: true, nativeCompact: true, resumeSucceeds: true })
        procs2.push(p)
        return p
      },
    })
    try {
      bridge2.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: SAMPLE_CODEMODE_CATALOG,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm2 = bridge2.createLanguageModel("gemini-4-neon")

      // Transient entry.list failure keeps reminder pending for the next turn
      failEntryList = true
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2 (transient error)" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs2[0].promptCalls[0].blocks).toEqual([
        { type: "text", text: "Turn 2 (transient error)" },
      ])

      // Recovery: reminder delivers once and clears in persisted sync state
      failEntryList = false
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3 (recovered)" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs2[0].promptCalls[1].blocks).toHaveLength(2)
      expect(procs2[0].promptCalls[1].blocks[0].text).toContain("Context was compacted.")
      expect(procs2[0].promptCalls[1].blocks[0].text).toContain('"openchamber.memory"')
      expect(procs2[0].promptCalls[1].blocks[1]).toEqual({
        type: "text",
        text: "Turn 3 (recovered)",
      })

      // Next turn has no repeat reminder
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 4 (steady)" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs2[0].promptCalls[2].blocks).toEqual([{ type: "text", text: "Turn 4 (steady)" }])

      // agy internal auto-compaction (checkpoint advances) arms one-shot reminder again
      checkpointIdx = 42
      await readAllParts(
        (
          await lm2.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 5 (auto-compact)" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      expect(procs2[0].promptCalls[3].blocks).toHaveLength(2)
      expect(procs2[0].promptCalls[3].blocks[0].text).toContain("Context was compacted.")
      expect(procs2[0].promptCalls[3].blocks[0].text).toContain('"openchamber.memory"')
      expect(procs2[0].promptCalls[3].blocks[1]).toEqual({
        type: "text",
        text: "Turn 5 (auto-compact)",
      })
    } finally {
      await bridge2.disposeAll()
    }
  })

  test("native revert session/fork preserves source S0 baseline instead of recording post-fork live state as S0", async () => {
    let liveEntries = [
      { key: "openchamber.lead-brief", value: LEAD_BRIEF_V1 },
    ]
    const catalogV1 = [
      "# Code Mode",
      "",
      "## Code Mode tools (call only inside `execute`)",
      "",
      "- figma (56 tools, none shown)",
      "- openchamber (1 tool, none shown)",
    ].join("\n")
    const catalogV2 = [
      "# Code Mode",
      "",
      "## Code Mode tools (call only inside `execute`)",
      "",
      "- figma (59 tools, none shown)",
      "- openchamber (1 tool, none shown)",
    ].join("\n")

    const { ctx, storage } = makeMockCtx({ liveEntries: () => liveEntries })
    let contextMessages: any[] = []
    ctx.session.context = () => Effect.succeed(contextMessages)

    const procs: any[] = []
    let checkpointIdx = -1
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-revert-fork-s0", undefined, {
      readPreamble: () => undefined,
      readCheckpointStepBaseline: () => checkpointIdx,
      createProc: (opts) => {
        const p = makeFakeProc({ supportsAppend: true, nativeCompact: true })
        p.supportsSessionFork = () => true
        let stepSeq = 0
        p.forkSession = async () => ({ sessionId: "acp-forked-1" })
        p.prompt = async (sid: string, blocks: readonly any[]) => {
          p.promptCalls.push({ sessionId: sid, blocks })
          if (blocks[0]?.text === "/compact") {
            checkpointIdx = 50
            return { stopReason: "end_turn" }
          }
          opts.onUpdate?.(sid, {
            sessionUpdate: "agent_message_chunk",
            messageId: `step-${++stepSeq}`,
            content: { type: "text", text: `ok ${stepSeq}` },
          })
          return { stopReason: "end_turn" }
        }
        procs.push(p)
        return p
      },
    })

    try {
      const sid = "ses-revert-fork-s0"
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: catalogV1,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const turn1Parts = await readAllParts(
        (
          await lm.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn1Finish = turn1Parts.find((p) => p.type === "finish")
      const s0BeforeRevert = JSON.parse(storage.get(`antigravity-acp:context-sync:${sid}`))

      // Mid-session drift: catalog updates figma 56 -> 59 and lead-brief updates V1 -> V2
      liveEntries = [{ key: "openchamber.lead-brief", value: LEAD_BRIEF_V2 }]
      bridge.markApiInstructionsDirty(sid)
      bridge.updateContextSnapshot(sid, {
        systemText: "",
        agent: "build",
        tools: { execute: { description: "Run JS", input: { type: "object" } } },
        codeModeCatalog: catalogV2,
        apiInstructions: normalizeApiInstructionEntries(liveEntries),
      })

      // Revert back to Turn 1 -> native session/fork copies source S0 (figma 56 + V1)
      contextMessages = [
        { id: "m1", type: "user", text: "Turn 1" },
        {
          id: "m2",
          type: "assistant",
          model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
          native: turn1Finish?.providerMetadata?.[ACP_PROVIDER_ID],
        },
        { id: "m3", type: "user", text: "Turn 2 after revert" },
      ]
      await bridge.handleSessionRevert(sid)

      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "ok 1" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 2 after revert" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )

      // Persisted S0 on the forked session MUST remain source S0 (V1 / figma 56), NOT V2 / figma 59!
      const syncAfterFork = JSON.parse(storage.get(`antigravity-acp:context-sync:${sid}`))
      expect(syncAfterFork.acpSessionId).toBe("acp-forked-1")
      expect(syncAfterFork.baselineApiHashes).toEqual(s0BeforeRevert.baselineApiHashes)
      expect(syncAfterFork.baselineCodeModeCatalog).toEqual(s0BeforeRevert.baselineCodeModeCatalog)

      // And Turn 2 after revert reconciled diff(S0, Live) cleanly
      const turn2Text = procs[0].promptCalls[1].blocks.map((b: any) => b.text).join("\n")
      expect(turn2Text).toContain("figma (59 tools, none shown)")
      expect(turn2Text).toContain(LEAD_BRIEF_V2)

      // After a native /compact, diff(S0, Live) still restores figma 59 + V2 (proving S0 wasn't corrupted!)
      await bridge.compactSession(sid, {
        modelID: "gemini-4-neon",
        fallbackSummary: "compact after revert fork",
      })
      await readAllParts(
        (
          await lm.doStream({
            prompt: [
              { role: "user", content: [{ type: "text", text: "Turn 1" }] },
              {
                role: "assistant",
                content: [{ type: "text", text: "ok 2" }],
                providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
              },
              { role: "user", content: [{ type: "text", text: "Turn 3 after compact" }] },
            ],
            headers: { "x-opencode-session-id": sid },
          } as any)
        ).stream,
      )
      const turn3Text = procs[0].promptCalls.at(-1)!.blocks.map((b: any) => b.text).join("\n")
      expect(turn3Text).toContain("figma (59 tools, none shown)")
      expect(turn3Text).toContain(LEAD_BRIEF_V2)
    } finally {
      await bridge.disposeAll()
    }
  })
})
