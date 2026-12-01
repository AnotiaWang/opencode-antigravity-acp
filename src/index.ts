import { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import {
  parseAcpMode,
  parseMcpPassthroughMode,
  resolveModelLimits,
  resolvePluginConfig,
  type ResolvedPluginConfig,
} from "./config.js"
import {
  ACP_PROVIDER_ID,
  buildLocalCompactionSummary,
  isNonRetryableAcpError,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./history-sanitizer.js"
import { AcpRpc, type AcpMcpPassthroughMode, type AcpMode } from "./rpc.js"
import { AgyQuotaService, formatQuotaMarkdown } from "./quota.js"
import { SessionBridgeManager } from "./session-bridge.js"

export function buildModelEntries(
  models: readonly AcpDiscoveredModel[],
  bridgeGeneration: string,
  pluginConfig: ResolvedPluginConfig = resolvePluginConfig(undefined, {}),
): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:antigravity-acp",
    // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects
    // keyed by {providerID, id, modelID, package, settings, headers, body,
    // limit} and never evicts on plugin reload, so a reloaded plugin would
    // otherwise keep resolving to the disposed bridge's stale LM. Bumping this
    // inert settings field forces a cache miss so turns resolve to the live
    // bridge. Ignored semantically (our sdk/language hooks override everything).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: resolveModelLimits(m, pluginConfig),
  }))
}

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const text = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
    if (!text) continue
    return text.length > 60 ? `${text.slice(0, 57)}...` : text
  }
  return undefined
}

function parseCommandArgs(commandName: string, rawText: string | undefined): string[] {
  const trimmed = (rawText ?? "").trim()
  if (!trimmed) return []
  const escaped = commandName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const withoutPrefix = trimmed.replace(new RegExp(`^\\/?${escaped}\\b`, "i"), "").trim()
  return withoutPrefix ? withoutPrefix.split(/\s+/).filter(Boolean) : []
}

export function formatMcpStatusNotice(
  state: ReturnType<SessionBridgeManager["getState"]>,
): string {
  const lines = [
    `Antigravity ACP direct MCP passthrough (mode: ${state.mcpPassthroughMode}, agy active: ${state.agyMcpCount}, Code Mode: ${state.codeModeEnabled ? "on" : "off"}):`,
  ]
  if (state.availableMcpServers.length === 0) {
    lines.push("- No OpenCode MCP servers detected.")
  } else {
    for (const srv of state.availableMcpServers) {
      const flag = srv.disabled
        ? "disabled in OpenCode"
        : srv.skippedByDedup
          ? "skipped"
          : srv.enabled
            ? "DIRECT ON"
            : state.codeModeEnabled
              ? "off (via Code Mode)"
              : "off"
      const dupBadge = srv.duplicateOf
        ? ` [in agy: "${srv.duplicateOf.agyName}" via ${srv.duplicateOf.matchBy}/${srv.duplicateOf.source}]`
        : ""
      const authNote = srv.authRequired
        ? " (401 auth required — OpenCode OAuth not forwarded; use Code Mode or sign in via agy)"
        : ""
      lines.push(`- ${srv.name} (${srv.type}): ${flag}${dupBadge}${authNote}`)
    }
  }
  lines.push(
    "Note: agy acp enforces a shared ~20k-token eager schema budget across direct MCP servers (excess tools are dropped). Use `dedup` to auto-skip servers already active in agy, or `manual` for high-frequency servers only.",
    "Usage: /agy-mcp [list | mode <off|manual|dedup|all> | off | manual | dedup | all | on <name> | off <name> | toggle <name> | clear]",
  )
  return lines.join("\n")
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
        onCatalogChanged: () => {
          Effect.runFork(ctx.provider.reload().pipe(Effect.catch(() => Effect.void)))
        },
      })
      const quotaService = new AgyQuotaService({
        cwd: ctx.location.directory,
        getPlanTier: () => bridge.getPlanTier(),
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      yield* Effect.promise(() => bridge.loadPersistedPassthroughMcps())
      const cacheStatus = yield* Effect.promise(() => bridge.loadCachedModels())

      // Read-only observer of OpenCode's configured MCP servers so users can
      // selectively enable direct MCP passthrough to `agy acp`.
      if (ctx.mcp?.transform) {
        yield* ctx.mcp.transform((editor) => {
          bridge.updateAvailableMcpServers(editor.list() as any)
        })
      }

      yield* ctx.provider.transform((editor) => {
        if (editor.get(ACP_PROVIDER_ID as any)) {
          editor.remove(ACP_PROVIDER_ID as any)
        }
        editor.add({
          info: {
            id: ACP_PROVIDER_ID as any,
            name: "Antigravity (ACP)",
            activation: "enabled",
            package: "aisdk:antigravity-acp",
          } as any,
          models: buildModelEntries(
            bridge.getModels(),
            bridgeGeneration,
            bridge.getPluginConfig(),
          ) as any,
        })
      })

      // Both sdk and language AISDK hooks are required when using "aisdk:antigravity-acp"
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Thin ACP: zero outer-harness prompt injection. Snapshot the live tool
      // catalog for the Code Mode MCP relay (default), then always clear outer
      // system instructions. `input.tools` is preserved in Code Mode so
      // `mcp_oc_*` round-trips are permitted, cleared (`{}`) in Pure ACP
      // opt-out (schemas are never injected either way).
      yield* ctx.session.hook("context", (input) =>
        Effect.sync(() => {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            sanitizeForAcpModel(input.messages as any[])
            bridge.updateContextSnapshot(input.sessionID, {
              systemText: "",
              agent: input.agent,
              tools: input.tools,
            })
            input.system = []
            // Only clear OpenCode's request tool allowlist in Pure ACP mode;
            // when + Code Mode is enabled, OpenCode needs `input.tools` intact
            // so `mcp_oc_*` tool-call round-trips (e.g. `execute`) are permitted
            // (our `doStream` ignores `options.tools` and never injects schemas).
            // Pure ACP still keeps `question` so agy's ask_question can be answered,
            // plus any non-shadowed host/OpenChamber custom tools relayed via `oc`.
            if (!bridge.getState(input.sessionID).codeModeEnabled) {
              const allowed: typeof input.tools = {}
              if (input.tools.question) {
                allowed.question = input.tools.question
              }
              for (const toolName of bridge.getRelayedToolNames(input.sessionID)) {
                if (input.tools[toolName]) {
                  allowed[toolName] = input.tools[toolName]
                }
              }
              input.tools = allowed
            }
          } else {
            sanitizeForNonAcpModel(input.messages as any[])
          }
        }),
      )

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-agent"] = input.agent
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Avoid burning an ACP session/turn just to auto-title new threads
      yield* ctx.session.hook(
        "title",
        (input) =>
          Effect.sync(() => {
            if (input.result) return
            const derived = summarizeTitleFromMessages(input.messages as any[])
            if (derived) input.result = derived
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Keep outer OpenCode compaction local: agy acp manages its own native
      // context window and should not receive synthetic summary turns.
      yield* ctx.session.hook(
        "compaction",
        (input) =>
          Effect.sync(() => {
            if (input.result) return
            input.result = {
              summary: buildLocalCompactionSummary(input.messages as any[]),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Prevent outer OpenCode retry loops on quota/rate-limit/auth/missing-binary errors.
      yield* ctx.session.hook(
        "retry",
        (input) =>
          Effect.sync(() => {
            const modelId = String(input.model.id)
            if (
              bridge.isCircuitOpenForModel(modelId) ||
              isNonRetryableAcpError(input.error)
            ) {
              input.decision = { retry: false }
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Ensure forked sessions start a fresh ACP thread with a clean plain-text handoff.
      yield* ctx.session.hook("fork", (input) =>
        Effect.sync(() => {
          bridge.handleSessionFork(String(input.sessionID))
        }),
      )

      const postNotice = (sessionID: any, text: string) =>
        ctx.session
          .synthetic({ sessionID, text, resume: false })
          .pipe(Effect.catch(() => Effect.void))

      // Cross-client slash commands (work in OpenChamber, OpenCode TUI, and OpenCode Desktop).
      if (ctx.command?.transform) {
        yield* ctx.command.transform((editor) => {
          editor.add({
            name: "agy-mode",
            description: "Show or set Antigravity ACP mode (turbo, auto, accept-edits, ask, plan)",
            execute: (input) =>
              Effect.gen(function* () {
                const args = parseCommandArgs("agy-mode", input.prompt?.text)
                if (args.length === 0) {
                  const st = bridge.getState(input.sessionID)
                  yield* postNotice(
                    input.sessionID,
                    `Antigravity ACP mode: ${st.mode} (sandbox: ${st.sandboxEnabled ? "on" : "off"}, Code Mode: ${st.codeModeEnabled ? "on" : "off"}).\nUsage: /agy-mode <turbo|auto|accept-edits|ask|plan>`,
                  )
                  return
                }
                const parsed = parseAcpMode(args[0])
                if (!parsed) {
                  yield* postNotice(
                    input.sessionID,
                    `Unknown Antigravity mode "${args[0]}". Valid modes: turbo, auto, accept-edits, ask, plan.`,
                  )
                  return
                }
                const next = yield* Effect.promise(() => bridge.setMode(input.sessionID, parsed))
                yield* postNotice(
                  input.sessionID,
                  `Antigravity ACP mode set to "${next.mode}"${next.mode === "turbo" ? " (--dangerously-skip-permissions, auto-sandbox bypassed)" : ""}.`,
                )
              }),
          })

          editor.add({
            name: "agy-codemode",
            description: "Show or toggle Antigravity ACP Code Mode (on / off)",
            execute: (input) =>
              Effect.gen(function* () {
                const args = parseCommandArgs("agy-codemode", input.prompt?.text)
                if (args.length === 0) {
                  const st = bridge.getState(input.sessionID)
                  yield* postNotice(
                    input.sessionID,
                    `Antigravity ACP Code Mode is currently ${st.codeModeEnabled ? "ON (+ Code Mode)" : "OFF (Pure ACP)"}.\nUsage: /agy-codemode <on|off>`,
                  )
                  return
                }
                const flag = args[0].toLowerCase()
                if (flag !== "on" && flag !== "off" && flag !== "true" && flag !== "false") {
                  yield* postNotice(
                    input.sessionID,
                    `Invalid argument "${args[0]}". Usage: /agy-codemode <on|off>`,
                  )
                  return
                }
                const enabled = flag === "on" || flag === "true"
                const next = yield* Effect.promise(() =>
                  bridge.setCodeMode(input.sessionID, enabled),
                )
                yield* postNotice(
                  input.sessionID,
                  `Antigravity ACP switched to ${next.codeModeEnabled ? "+ Code Mode" : "Pure ACP"} (reconnects cleanly on next turn).`,
                )
              }),
          })

          editor.add({
            name: "agy-mcp",
            description:
              "Inspect or configure direct OpenCode MCP passthrough to agy acp (off, manual, dedup, all)",
            execute: (input) =>
              Effect.gen(function* () {
                const args = parseCommandArgs("agy-mcp", input.prompt?.text)
                if (args.length === 0 || args[0].toLowerCase() === "list") {
                  const st = bridge.getState(input.sessionID)
                  yield* postNotice(input.sessionID, formatMcpStatusNotice(st))
                  return
                }
                const action = args[0].toLowerCase()
                if (action === "mode") {
                  if (!args[1]) {
                    const st = bridge.getState(input.sessionID)
                    yield* postNotice(input.sessionID, formatMcpStatusNotice(st))
                    return
                  }
                  const parsedMode = parseMcpPassthroughMode(args[1])
                  if (!parsedMode) {
                    yield* postNotice(
                      input.sessionID,
                      `Unknown MCP passthrough mode "${args[1]}". Valid modes: off, manual, dedup, all.`,
                    )
                    return
                  }
                  const next = yield* Effect.promise(() =>
                    bridge.setMcpPassthroughMode(input.sessionID, parsedMode),
                  )
                  yield* postNotice(
                    input.sessionID,
                    `Direct MCP passthrough mode set to "${next.mcpPassthroughMode}".\n${formatMcpStatusNotice(next)}`,
                  )
                  return
                }
                if (args.length === 1) {
                  const shorthandMode = parseMcpPassthroughMode(action)
                  if (shorthandMode) {
                    const next = yield* Effect.promise(() =>
                      bridge.setMcpPassthroughMode(input.sessionID, shorthandMode),
                    )
                    yield* postNotice(
                      input.sessionID,
                      `Direct MCP passthrough mode set to "${next.mcpPassthroughMode}".\n${formatMcpStatusNotice(next)}`,
                    )
                    return
                  }
                }
                if (action === "clear") {
                  const next = yield* Effect.promise(() =>
                    bridge.clearPassthroughMcps(input.sessionID),
                  )
                  yield* postNotice(
                    input.sessionID,
                    `Cleared all direct MCP passthrough servers.\n${formatMcpStatusNotice(next)}`,
                  )
                  return
                }
                const serverName = args[1]
                if ((action === "on" || action === "off" || action === "toggle") && serverName) {
                  const cur = bridge.getState(input.sessionID)
                  const enabled =
                    action === "toggle"
                      ? !cur.passthroughMcpServers.includes(serverName)
                      : action === "on"
                  const next = yield* Effect.promise(() =>
                    bridge.setPassthroughMcp(input.sessionID, serverName, enabled),
                  )
                  const known = next.availableMcpServers.some((s) => s.name === serverName)
                  const note = known
                    ? ""
                    : ` (warning: "${serverName}" is not currently in OpenCode's MCP list)`
                  yield* postNotice(
                    input.sessionID,
                    `Direct MCP passthrough for "${serverName}": ${enabled ? "ON" : "OFF"}${note}.\n${formatMcpStatusNotice(next)}`,
                  )
                  return
                }
                yield* postNotice(
                  input.sessionID,
                  "Usage: /agy-mcp [list | mode <off|manual|dedup|all> | off | manual | dedup | all | on <name> | off <name> | toggle <name> | clear]",
                )
              }),
          })

          editor.add({
            name: "agy-usage",
            description:
              "Show Antigravity subscription quota (5h & weekly limits); pass 'refresh' or 'force' to bypass cache",
            execute: (input) =>
              Effect.gen(function* () {
                const args = parseCommandArgs("agy-usage", input.prompt?.text)
                const arg0 = args[0]?.toLowerCase()
                if (arg0 && arg0 !== "refresh" && arg0 !== "force") {
                  yield* postNotice(
                    input.sessionID,
                    `Unknown argument "${args[0]}". Usage: /agy-usage [refresh | force]`,
                  )
                  return
                }
                const force = arg0 === "refresh" || arg0 === "force"
                const result = yield* Effect.promise(() =>
                  quotaService
                    .getSnapshot({ force })
                    .then((res) => ({ ok: true as const, ...res }))
                    .catch((err) => ({
                      ok: false as const,
                      error: err instanceof Error ? err.message : String(err),
                    })),
                )
                if (!result.ok) {
                  yield* postNotice(
                    input.sessionID,
                    `Antigravity quota check failed: ${result.error}`,
                  )
                  return
                }
                yield* postNotice(
                  input.sessionID,
                  formatQuotaMarkdown(result.snapshot, { cached: result.cached }),
                )
              }),
          })
        })
      }

      yield* ctx.rpc.register(AcpRpc, {
        getState: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.sync(() => bridge.getState(sessionID))
        },
        setMode: (input) => {
          const { sessionID, mode } = input as {
            sessionID: string
            mode: AcpMode
          }
          return Effect.promise(() => bridge.setMode(sessionID, mode))
        },
        setCodeMode: (input) => {
          const { sessionID, codeModeEnabled } = input as {
            sessionID: string
            codeModeEnabled: boolean
          }
          return Effect.promise(() => bridge.setCodeMode(sessionID, codeModeEnabled))
        },
        setPassthroughMcp: (input) => {
          const { sessionID, serverName, enabled } = input as {
            sessionID: string
            serverName: string
            enabled: boolean
          }
          return Effect.promise(() => bridge.setPassthroughMcp(sessionID, serverName, enabled))
        },
        setMcpPassthroughMode: (input) => {
          const { sessionID, mode } = input as {
            sessionID: string
            mode: AcpMcpPassthroughMode
          }
          return Effect.promise(() => bridge.setMcpPassthroughMode(sessionID, mode))
        },
        resetSession: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.promise(() => bridge.resetSession(sessionID))
        },
        warmSession: (input) => {
          const { sessionID } = input as { sessionID?: string }
          return Effect.promise(() => bridge.warmSession(sessionID))
        },
        reloadModels: () =>
          Effect.gen(function* () {
            const { models } = yield* Effect.promise(() => bridge.refreshModels({ force: true }))
            yield* ctx.provider.reload()
            return { modelCount: models.length }
          }).pipe(Effect.orDie),
        getUsage: (input) => {
          const { force } = (input ?? {}) as { force?: boolean }
          return Effect.promise(async () => {
            try {
              const { snapshot, cached } = await quotaService.getSnapshot({ force: Boolean(force) })
              return { ok: true, snapshot, error: null, cached }
            } catch (err) {
              return {
                ok: false,
                snapshot: null,
                error: err instanceof Error ? err.message : String(err),
                cached: false,
              }
            }
          })
        },
      })

      if (cacheStatus.stale) {
        yield* Effect.forkScoped(
          Effect.promise(() => bridge.refreshModelsInBackground()).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }

      // Ensure Stop / Esc / failures / session deletion interrupt or dispose `agy acp` cleanly,
      // and handle OpenCode `steer` inbox events when enabled.
      const nonUserInboxIds = new Map<string, Set<string>>()
      const recordInboxItemType = (sid: string, inboxID: unknown, itemType: unknown) => {
        if (typeof inboxID !== "string" || inboxID.length === 0) return
        let set = nonUserInboxIds.get(sid)
        if (itemType === "user") {
          set?.delete(inboxID)
          return
        }
        if (!set) {
          set = new Set()
          nonUserInboxIds.set(sid, set)
        }
        set.add(inboxID)
        if (set.size > 128) {
          const oldest = set.values().next().value
          if (oldest !== undefined) set.delete(oldest)
        }
      }

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.execution.interrupted",
              "session.execution.failed",
              "session.deleted",
              "session.inbox.enqueued",
              "session.inbox.delivery.changed",
            ],
          })
          .pipe(
            Stream.runForEach((evt: any) => {
              const sid = evt?.data?.sessionID
              if (typeof sid !== "string" || sid.length === 0) {
                return Effect.void
              }
              if (evt.type === "session.deleted") {
                nonUserInboxIds.delete(sid)
                if (!bridge.hasSession(sid)) return Effect.void
                return Effect.promise(() => bridge.deleteSession(sid))
              }
              if (evt.type === "session.inbox.enqueued") {
                const item = evt?.data?.item
                recordInboxItemType(sid, evt?.data?.inboxID, item?.type)
                if (
                  !bridge.isSteerEnabled() ||
                  !bridge.hasSession(sid) ||
                  item?.type !== "user" ||
                  item?.delivery !== "steer"
                ) {
                  return Effect.void
                }
                return Effect.promise(() => bridge.handleSteer(sid))
              }
              if (evt.type === "session.inbox.delivery.changed") {
                const inboxID = evt?.data?.inboxID
                const delivery = evt?.data?.delivery
                const isKnownNonUser =
                  typeof inboxID === "string" && (nonUserInboxIds.get(sid)?.has(inboxID) ?? false)
                const explicitType = evt?.data?.item?.type
                const isNonUser =
                  isKnownNonUser || (typeof explicitType === "string" && explicitType !== "user")
                if (
                  !bridge.isSteerEnabled() ||
                  !bridge.hasSession(sid) ||
                  delivery !== "steer" ||
                  isNonUser
                ) {
                  return Effect.void
                }
                return Effect.promise(() => bridge.handleSteer(sid))
              }
              if (!bridge.hasSession(sid)) {
                return Effect.void
              }
              return Effect.promise(() =>
                bridge.handleInterrupt(
                  sid,
                  evt.type === "session.execution.interrupted"
                    ? "Interrupted by user"
                    : "Session execution failed",
                ),
              )
            }),
            Effect.catch(() => Effect.void),
          ),
      )

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
