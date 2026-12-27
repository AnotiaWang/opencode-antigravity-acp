import { Plugin } from "@opencode/plugin/effect"
import { Cause, Effect, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import { applyCodeModeCatalogUpdates, extractCoreCodeModeCatalog } from "./codemode-catalog.js"
import {
  extractApiInstructionsFromSystem,
  hasApiInstructionDelta,
} from "./host-instructions.js"
import {
  parseAcpMode,
  parseMcpPassthroughMode,
  resolveModelLimits,
  resolvePluginConfig,
  type ResolvedPluginConfig,
} from "./config.js"
import {
  ACP_NOTICE_METADATA_SOURCE,
  ACP_PROVIDER_ID,
  hasUnseenNonAcpAssistantHistory,
  isNonRetryableAcpError,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./history-sanitizer.js"
import { AcpRpc, type AcpMcpPassthroughMode, type AcpMode } from "./rpc.js"
import { AgyQuotaService, formatQuotaMarkdown, formatQuotaSummary } from "./quota.js"
import { SessionBridgeManager } from "./session-bridge.js"
import { capturePromptOrigins, compactionDraft } from "./prompt-input.js"

export { ACP_NOTICE_METADATA_SOURCE }

/**
 * Strips synthetic notice messages emitted by `/agy-*` commands from a request's
 * message list in-place so command outputs never leak into LLM prompts.
 * Preserves the original array if stripping would leave `messages` empty.
 */
export function stripAcpNoticeMessages<
  T extends { readonly metadata?: Record<string, unknown> },
>(messages: T[]): void {
  if (!Array.isArray(messages) || messages.length === 0) return
  const filtered = messages.filter(
    (msg) => msg?.metadata?.source !== ACP_NOTICE_METADATA_SOURCE,
  )
  if (filtered.length === messages.length || filtered.length === 0) return
  messages.splice(0, messages.length, ...filtered)
}

/**
 * Strips OpenCode mid-session system/instruction update messages (`role: "system"`
 * or `metadata.notice === "instructions"`) from `input.messages` in-place so
 * outer-harness `<system-update>` blocks never leak into `agy acp` prompts or
 * duplicate the bridge's own `api/*` / Code Mode delta paths.
 *
 * OpenCode 2.5+ converts stored `type: "system"` instruction updates into
 * `role: "system"` messages without copying `metadata`, which the AI SDK
 * adapter otherwise serializes as `<system-update>` user blocks with
 * HTML-escaped XML. Stripping both `role === "system"` and
 * `metadata.notice === "instructions"` handles current and future shapes.
 * Preserves the original array if stripping would leave `messages` empty.
 */
export function stripDisallowedAcpInstructionMessages<
  T extends { readonly role?: unknown; readonly metadata?: Record<string, unknown> },
>(messages: T[]): void {
  if (!Array.isArray(messages) || messages.length === 0) return
  const filtered = messages.filter(
    (msg) => msg?.role !== "system" && msg?.metadata?.notice !== "instructions",
  )
  if (filtered.length === messages.length || filtered.length === 0) return
  messages.splice(0, messages.length, ...filtered)
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return "Antigravity notice"
}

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
      input: ["text", "image", "audio", "video", "pdf"],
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
  let hasImage = false
  let hasAudio = false
  let hasVideo = false
  let hasPdf = false
  let hasAttachment = false
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    if (msg?.metadata?.source === ACP_NOTICE_METADATA_SOURCE) continue
    const text = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
    if (text) {
      return text.length > 60 ? `${text.slice(0, 57)}...` : text
    }
    for (const part of msg.content) {
      if (part?.type === "media" || part?.type === "file") {
        hasAttachment = true
        const mime = String(part?.media?.mediaType ?? part?.mediaType ?? "").split(";")[0].trim().toLowerCase()
        if (mime.startsWith("image/")) hasImage = true
        else if (mime.startsWith("audio/")) hasAudio = true
        else if (mime.startsWith("video/")) hasVideo = true
        else if (mime === "application/pdf") hasPdf = true
      }
    }
  }
  if (hasImage) return "Image message"
  if (hasAudio) return "Audio message"
  if (hasVideo) return "Video message"
  if (hasPdf) return "PDF document"
  if (hasAttachment) return "Attachment"
  return undefined
}

function parseCommandArgs(commandName: string, rawText: string | undefined): string[] {
  const trimmed = (rawText ?? "").trim()
  if (!trimmed) return []
  const escaped = commandName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const withoutPrefix = trimmed.replace(new RegExp(`^\\/?${escaped}\\b`, "i"), "").trim()
  return withoutPrefix ? withoutPrefix.split(/\s+/).filter(Boolean) : []
}

function formatMcpSummaryDetails(
  state: ReturnType<SessionBridgeManager["getState"]>,
): string {
  const direct = state.availableMcpServers
    .filter((srv) => !srv.disabled && !srv.skippedByDedup && srv.enabled)
    .map((srv) => srv.name)
  const directLabel =
    direct.length === 0
      ? "none"
      : direct.length > 5
        ? `${direct.slice(0, 5).join(", ")} +${direct.length - 5}`
        : direct.join(", ")
  const details = [`agy: ${state.agyMcpCount}`, `direct: ${directLabel}`]
  const skippedCount = state.availableMcpServers.filter(
    (srv) => !srv.disabled && srv.skippedByDedup,
  ).length
  if (skippedCount > 0) {
    details.push(`skipped: ${skippedCount}`)
  }
  const authRequired = state.availableMcpServers
    .filter((srv) => srv.authRequired)
    .map((srv) => srv.name)
  if (authRequired.length > 0) {
    details.push(`401 auth: ${authRequired.join(", ")}`)
  }
  return details.join(", ")
}

export function formatMcpStatusSummary(
  state: ReturnType<SessionBridgeManager["getState"]>,
): string {
  return `Antigravity MCP passthrough: ${state.mcpPassthroughMode} (${formatMcpSummaryDetails(state)})`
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
          ? srv.duplicateOf?.disabledInAgy && state.codeModeEnabled
            ? "skipped (via Code Mode)"
            : "skipped"
          : srv.enabled
            ? "DIRECT ON"
            : state.codeModeEnabled
              ? "off (via Code Mode)"
              : "off"
      const dupBadge = srv.duplicateOf
        ? srv.duplicateOf.disabledInAgy
          ? ` [disabled in agy: "${srv.duplicateOf.agyName}" via ${srv.duplicateOf.matchBy}/${srv.duplicateOf.source}]`
          : ` [in agy: "${srv.duplicateOf.agyName}" via ${srv.duplicateOf.matchBy}/${srv.duplicateOf.source}]`
        : ""
      const authNote = srv.authRequired
        ? " (401 auth required — OpenCode OAuth not forwarded; use Code Mode or sign in via agy)"
        : ""
      lines.push(`- ${srv.name} (${srv.type}): ${flag}${dupBadge}${authNote}`)
    }
  }
  lines.push(
    "Note: agy acp >= 1.5.26 loads direct client MCP schemas lazily via call_mcp_tool by default (use ANTIGRAVITY_ACP_EAGER_MCP_SERVERS or eagerMcpServers to opt specific servers into eager loading; older agy < 1.5.26 shares a ~20k-token eager schema budget). Use `dedup` to auto-skip servers already active or explicitly disabled in agy.",
    "Usage: /agy-mcp [list | mode <off|manual|dedup|all> | off | manual | dedup | all | on <name> | off <name> | toggle <name> | clear]",
  )
  return lines.join("\n")
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const runLogFork = Effect.runForkWith(yield* Effect.context<never>())
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      let emitStateChanged: ((sessionID: string) => void) | undefined
      const bridge = new SessionBridgeManager(
        ctx,
        ctx.location.directory,
        (sessionID) => emitStateChanged?.(sessionID),
        {
          onCatalogChanged: () => {
            Effect.runFork(ctx.provider.reload().pipe(Effect.catch(() => Effect.void)))
          },
          warn: (message) => {
            runLogFork(Effect.logWarning(message))
          },
        },
      )
      const quotaService = new AgyQuotaService({
        cwd: ctx.location.directory,
        getPlanTier: () => bridge.getPlanTier(),
      })

      let setupComplete = false
      // Safety fallback if plugin setup fails before the graceful reload
      // finalizer below is registered.
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (setupComplete) return
          emitStateChanged = undefined
          await bridge.disposeAll()
        }),
      )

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

      // OpenCode may install a precomputed checkpoint without invoking the
      // compaction hook. Primary resolution runs after inbox promotion and is
      // awaited before that decision, while the structured inputs still exist.
      yield* ctx.session.hook(
        "experimental.model.resolve",
        input => input.kind === "primary" && input.model.providerID === ACP_PROVIDER_ID
          ? Effect.promise(() => bridge.preparePromptInputs(input.sessionID))
          : Effect.void,
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Thin ACP: zero outer-harness prompt injection. Snapshot the live tool
      // catalog (and in Code Mode: ONLY `core/codemode` + host `api/*` session
      // instructions) before clearing outer system instructions. `input.tools`
      // is preserved in Code Mode so `mcp_oc_*` round-trips are permitted,
      // cleared (`{}`) in Pure ACP opt-out (schemas are never injected either way).
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          stripAcpNoticeMessages(input.messages)
          if (input.model.providerID === ACP_PROVIDER_ID) {
            const codeModeEnabled = bridge.getState(input.sessionID).codeModeEnabled
            const epochCodeModeCatalog =
              codeModeEnabled && "execute" in input.tools
                ? extractCoreCodeModeCatalog(input.system as readonly unknown[])
                : undefined
            const codeModeCatalog = applyCodeModeCatalogUpdates(
              epochCodeModeCatalog,
              input.messages as readonly unknown[],
            )
            stripDisallowedAcpInstructionMessages(input.messages)
            sanitizeForAcpModel(input.messages as any[])
            if (input.options) {
              input.options.antigravityAcpInput = capturePromptOrigins(input.messages, input.sessionID, bridge.needsHistoryOrigins(input.sessionID))
            }
            const apiInstructions = codeModeEnabled
              ? extractApiInstructionsFromSystem(input.system as readonly unknown[])
              : undefined
            bridge.updateContextSnapshot(input.sessionID, {
              // The session hook carries the location, unlike plugin setup
              // or a detached ACP callback. TUI needs it on form.created.
              runInLocation: Effect.runPromiseWith(yield* Effect.context<never>()),
              systemText: "",
              agent: input.agent,
              tools: input.tools,
              ...(codeModeCatalog ? { codeModeCatalog } : {}),
              ...(apiInstructions && apiInstructions.size > 0 ? { apiInstructions } : {}),
            })
            input.system = []
            // Only clear OpenCode's request tool allowlist in Pure ACP mode;
            // when + Code Mode is enabled, OpenCode needs `input.tools` intact
            // so `mcp_oc_*` tool-call round-trips (e.g. `execute`) are permitted
            // (our `doStream` ignores `options.tools` and never injects schemas).
            // Pure ACP still keeps `question` so agy's ask_question can be answered,
            // plus any non-shadowed host/OpenChamber custom tools relayed via `oc`.
            if (!codeModeEnabled) {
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
            bridge.clearCompletedAcpTurn(input.sessionID)
            sanitizeForNonAcpModel(input.messages as any[])
          }
        }),
      )

      // Auxiliary `session.generate` requests run outside the main agent loop:
      // sanitize history for both ACP and non-ACP models and strip outer system
      // instructions / tools for Antigravity without touching the main session's
      // live contextSnapshot.
      yield* ctx.session.hook("generate", (input) =>
        Effect.sync(() => {
          stripAcpNoticeMessages(input.messages)
          if (input.model.providerID === ACP_PROVIDER_ID) {
            stripDisallowedAcpInstructionMessages(input.messages)
            sanitizeForAcpModel(input.messages as any[])
            input.system = []
            input.tools = {}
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

      // An idle foreground checkpoint can use agy's native summary. Active
      // prompts keep running; the bridge reconciles them on actual adoption.
      yield* ctx.session.hook(
        "compaction",
        (input) =>
          Effect.gen(function* () {
            const existingSummary = input.result
            const rawMessages = compactionDraft(input)
            const nonNotice = rawMessages.filter(
              (m) => m?.metadata?.source !== ACP_NOTICE_METADATA_SOURCE,
            )
            const messagesForCompaction =
              nonNotice.length > 0 ? nonNotice : rawMessages
            // Preserve another plugin's summary while tracking the same request.
            const res = yield* Effect.promise(() =>
              bridge.compactSession(String(input.sessionID), {
                modelID: input.model?.id ? String(input.model.id) : undefined,
                variant: input.model?.variant ? String(input.model.variant) : undefined,
                // Build local history only after the bridge identifies the unsent tail.
                fallbackSummary: existingSummary?.summary ?? "",
                adoptedSummary: existingSummary?.summary,
                hasExistingResult: Boolean(existingSummary),
                hasUnseenNonAcpHistory: hasUnseenNonAcpAssistantHistory(
                  messagesForCompaction as any,
                ),
                inputMessages: rawMessages,
              }),
            )
            if (res.abortedBackground) {
              return yield* Effect.interrupt
            }
            if (!existingSummary) {
              input.result = {
                summary: res.summary,
              }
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

      // The hook knows the child ID; the event and session info also carry the boundary.
      yield* ctx.session.hook("fork", (input) =>
        Effect.sync(() => {
          bridge.handleSessionFork(String(input.sessionID))
        }),
      )

      // Reclaim idle child/subagent `agy acp` processes when no background jobs remain.
      yield* ctx.session.hook("experimental.idle", (input) =>
        Effect.promise(() =>
          bridge.handleSessionIdle(
            String(input.sessionID),
            Array.isArray(input.background) ? input.background : [],
          ),
        ).pipe(Effect.catch(() => Effect.void)),
      )

      const postNotice = (sessionID: any, text: string, description?: string) => {
        const resolvedDescription =
          (description?.replace(/\s+/g, " ").trim() || firstNonEmptyLine(text)).trim() ||
          "Antigravity notice"
        return ctx.session
          .synthetic({
            sessionID,
            text,
            description: resolvedDescription,
            metadata: { source: ACP_NOTICE_METADATA_SOURCE },
            resume: false,
          })
          .pipe(Effect.catch(() => Effect.void))
      }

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
                  const summary = `Antigravity ACP mode: ${st.mode} (sandbox: ${st.sandboxEnabled ? "on" : "off"}, Code Mode: ${st.codeModeEnabled ? "on" : "off"})`
                  yield* postNotice(
                    input.sessionID,
                    `${summary}.\nUsage: /agy-mode <turbo|auto|accept-edits|ask|plan>`,
                    summary,
                  )
                  return
                }
                const parsed = parseAcpMode(args[0])
                if (!parsed) {
                  const msg = `Unknown Antigravity mode "${args[0]}". Valid modes: turbo, auto, accept-edits, ask, plan.`
                  yield* postNotice(input.sessionID, msg, msg)
                  return
                }
                const next = yield* Effect.promise(() => bridge.setMode(input.sessionID, parsed))
                const msg = `Antigravity ACP mode set to "${next.mode}"${next.mode === "turbo" ? " (--dangerously-skip-permissions, auto-sandbox bypassed)" : ""}.`
                yield* postNotice(input.sessionID, msg, msg)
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
                  const summary = `Antigravity ACP Code Mode is currently ${st.codeModeEnabled ? "ON (+ Code Mode)" : "OFF (Pure ACP)"}.`
                  yield* postNotice(
                    input.sessionID,
                    `${summary}\nUsage: /agy-codemode <on|off>`,
                    summary,
                  )
                  return
                }
                const flag = args[0].toLowerCase()
                if (flag !== "on" && flag !== "off" && flag !== "true" && flag !== "false") {
                  const msg = `Invalid argument "${args[0]}". Usage: /agy-codemode <on|off>`
                  yield* postNotice(input.sessionID, msg, msg)
                  return
                }
                const enabled = flag === "on" || flag === "true"
                const next = yield* Effect.promise(() =>
                  bridge.setCodeMode(input.sessionID, enabled),
                )
                const msg = `Antigravity ACP switched to ${next.codeModeEnabled ? "+ Code Mode" : "Pure ACP"} (reconnects cleanly on next turn).`
                yield* postNotice(input.sessionID, msg, msg)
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
                  yield* postNotice(
                    input.sessionID,
                    formatMcpStatusNotice(st),
                    formatMcpStatusSummary(st),
                  )
                  return
                }
                const applyMcpPassthroughMode = (mode: AcpMcpPassthroughMode) =>
                  Effect.gen(function* () {
                    const next = yield* Effect.promise(() =>
                      bridge.setMcpPassthroughMode(input.sessionID, mode),
                    )
                    const headline = `Direct MCP passthrough mode set to "${next.mcpPassthroughMode}".`
                    const desc = `Direct MCP passthrough mode set to "${next.mcpPassthroughMode}" (${formatMcpSummaryDetails(next)})`
                    yield* postNotice(
                      input.sessionID,
                      `${headline}\n${formatMcpStatusNotice(next)}`,
                      desc,
                    )
                  })
                const action = args[0].toLowerCase()
                if (action === "mode") {
                  if (!args[1]) {
                    const st = bridge.getState(input.sessionID)
                    yield* postNotice(
                      input.sessionID,
                      formatMcpStatusNotice(st),
                      formatMcpStatusSummary(st),
                    )
                    return
                  }
                  const parsedMode = parseMcpPassthroughMode(args[1])
                  if (!parsedMode) {
                    const msg = `Unknown MCP passthrough mode "${args[1]}". Valid modes: off, manual, dedup, all.`
                    yield* postNotice(input.sessionID, msg, msg)
                    return
                  }
                  yield* applyMcpPassthroughMode(parsedMode)
                  return
                }
                if (args.length === 1) {
                  const shorthandMode = parseMcpPassthroughMode(action)
                  if (shorthandMode) {
                    yield* applyMcpPassthroughMode(shorthandMode)
                    return
                  }
                }
                if (action === "clear") {
                  const next = yield* Effect.promise(() =>
                    bridge.clearPassthroughMcps(input.sessionID),
                  )
                  const headline = "Cleared all direct MCP passthrough servers."
                  const desc = `Cleared all direct MCP passthrough servers (${formatMcpSummaryDetails(next)})`
                  yield* postNotice(
                    input.sessionID,
                    `${headline}\n${formatMcpStatusNotice(next)}`,
                    desc,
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
                  const headline = `Direct MCP passthrough for "${serverName}": ${enabled ? "ON" : "OFF"}${note}.`
                  yield* postNotice(
                    input.sessionID,
                    `${headline}\n${formatMcpStatusNotice(next)}`,
                    headline,
                  )
                  return
                }
                const usage =
                  "Usage: /agy-mcp [list | mode <off|manual|dedup|all> | off | manual | dedup | all | on <name> | off <name> | toggle <name> | clear]"
                yield* postNotice(input.sessionID, usage, usage)
              }),
          })

          editor.add({
            name: "agy-usage",
            description:
              "Show usage and quota, 'refresh' to bypass cache, or 'context' for local compaction and handoff diagnostics",
            execute: (input) =>
              Effect.gen(function* () {
                const args = parseCommandArgs("agy-usage", input.prompt?.text)
                const arg0 = args[0]?.toLowerCase()
                if (arg0 === "context") {
                  yield* postNotice(input.sessionID, bridge.contextDiagnostics(input.sessionID), "Antigravity ACP context diagnostics")
                  return
                }
                if (arg0 && arg0 !== "refresh" && arg0 !== "force") {
                  const msg = `Unknown argument "${args[0]}". Usage: /agy-usage [refresh | force | context]`
                  yield* postNotice(input.sessionID, msg, msg)
                  return
                }
                const force = arg0 === "refresh" || arg0 === "force"
                if (force) quotaService.clearCache()
                const nativeUsage = yield* Effect.promise(() =>
                  bridge.queryNativeUsage(String(input.sessionID)).catch(() => null),
                )
                if (nativeUsage) {
                  yield* postNotice(input.sessionID, nativeUsage.markdown, nativeUsage.summary)
                  return
                }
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
                  const msg = `Antigravity quota check failed: ${result.error}`
                  yield* postNotice(input.sessionID, msg, msg)
                  return
                }
                const now = Date.now()
                yield* postNotice(
                  input.sessionID,
                  formatQuotaMarkdown(result.snapshot, { cached: result.cached, now }),
                  formatQuotaSummary(result.snapshot, { now }),
                )
              }),
          })

          editor.add({
            name: "agy-reset",
            description:
              "Reset the current Antigravity ACP session (reconnects cleanly on next turn)",
            execute: (input) =>
              Effect.gen(function* () {
                quotaService.clearCache()
                const result = yield* Effect.promise(() =>
                  bridge
                    .resetSession(input.sessionID)
                    .then((state) => ({ ok: true as const, state }))
                    .catch((err) => ({
                      ok: false as const,
                      error: err instanceof Error ? err.message : String(err),
                    })),
                )
                if (!result.ok) {
                  const msg = `Antigravity ACP session reset failed: ${result.error}`
                  yield* postNotice(input.sessionID, msg, msg)
                  return
                }
                const summary = `Antigravity ACP session reset (mode: ${result.state.mode}, Code Mode: ${result.state.codeModeEnabled ? "on" : "off"}; reconnects cleanly on next turn).`
                yield* postNotice(input.sessionID, summary, summary)
              }),
          })

          editor.add({
            name: "agy-reload",
            description:
              "Refresh the Antigravity ACP model catalog from agy and reload provider models",
            execute: (input) =>
              Effect.gen(function* () {
                quotaService.clearCache()
                const result = yield* Effect.promise(() =>
                  bridge
                    .refreshModels({ force: true })
                    .then((res) => ({ ok: true as const, ...res }))
                    .catch((err) => ({
                      ok: false as const,
                      error: err instanceof Error ? err.message : String(err),
                    })),
                )
                if (!result.ok) {
                  const msg = `Antigravity model reload failed: ${result.error}`
                  yield* postNotice(input.sessionID, msg, msg)
                  return
                }
                yield* ctx.provider.reload().pipe(Effect.catch(() => Effect.void))
                const count = result.models.length
                const summary = `Antigravity models refreshed: ${count} model${count === 1 ? "" : "s"} available${result.changed ? " (catalog updated)" : ""}.`
                const details =
                  count > 0
                    ? `${summary}\n${result.models.map((m) => `- ${m.name} (\`${m.id}\`)`).join("\n")}`
                    : summary
                yield* postNotice(input.sessionID, details, summary)
              }),
          })
        })
      }

      const rpcReg = yield* ctx.rpc.register(AcpRpc, {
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
          quotaService.clearCache()
          return Effect.promise(() => bridge.resetSession(sessionID))
        },
        warmSession: (input) => {
          const { sessionID } = input as { sessionID?: string }
          return Effect.promise(() => bridge.warmSession(sessionID))
        },
        reloadModels: () =>
          Effect.gen(function* () {
            quotaService.clearCache()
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

      if (rpcReg?.events?.emit) {
        emitStateChanged = (sessionID: string) => {
          if (!sessionID) return
          const state = bridge.getState(sessionID)
          Effect.runFork(
            rpcReg.events
              .emit("stateChanged", state as unknown as Readonly<Record<string, unknown>>)
              .pipe(Effect.catch(() => Effect.void)),
          )
        }
      }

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
      const settledInboxIds = new Map<string, Set<string>>()
      const recordBoundedInboxId = (map: Map<string, Set<string>>, sid: string, inboxID: unknown) => {
        if (typeof inboxID !== "string" || inboxID.length === 0) return
        let set = map.get(sid)
        if (!set) {
          set = new Set()
          map.set(sid, set)
        }
        set.add(inboxID)
        if (set.size > 128) {
          const oldest = set.values().next().value
          if (oldest !== undefined) set.delete(oldest)
        }
      }
      const recordInboxItemType = (sid: string, inboxID: unknown, itemType: unknown) => {
        if (typeof inboxID !== "string" || inboxID.length === 0) return
        if (itemType === "user") {
          nonUserInboxIds.get(sid)?.delete(inboxID)
          return
        }
        recordBoundedInboxId(nonUserInboxIds, sid, inboxID)
      }

      const onEventFailure = (evt: any) => (cause: Cause.Cause<never>) => {
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
        return Effect.logWarning("[opencode-antigravity-acp] session event handler failed", {
          type: evt?.type,
          sessionID: evt?.data?.sessionID,
          cause: Cause.pretty(cause),
        })
      }

      // Start immediately so the bridge captures ownership before any withdrawal.
      // Independent limits keep slow compaction reads from starving steers.
      const maxChecksPerKind = 32
      const pendingChecks = { compaction: 0, steer: 0 }
      const runContextCheck = (evt: any, check: () => Promise<void>) => {
        const kind = evt.type === "session.compaction.ended" ? "compaction" : "steer"
        if (pendingChecks[kind] >= maxChecksPerKind) {
          // Never replay a stale notification against a later turn. The host
          // retains inbox input and the next primary request checks the checkpoint.
          if (kind === "compaction") bridge.markApiInstructionsDirty(evt.data.sessionID)
          return Effect.logWarning("[opencode-antigravity-acp] session context checks saturated", {
            type: evt.type, sessionID: evt.data.sessionID,
          })
        }
        return Effect.promise(async () => {
          pendingChecks[kind]++
          try { await check() } finally { pendingChecks[kind]-- }
        }).pipe(
          Effect.catchCause(onEventFailure(evt)),
          Effect.forkChild({ startImmediately: true }),
          Effect.asVoid,
        )
      }

      const handleEvent = (evt: any) => {
        const sid = evt?.data?.sessionID
        if (typeof sid !== "string" || sid.length === 0) {
          return Effect.void
        }
        if (evt.type === "session.tool.success" || evt.type === "session.tool.failed") {
          bridge.handleToolResult(sid, evt.data.id, evt.data, evt.type === "session.tool.failed")
          return Effect.void
        }
        if (evt.type === "session.compaction.ended") {
          if (!bridge.hasSession(sid)) return Effect.void
          return runContextCheck(evt, () => evt.data.model !== undefined
            ? bridge.handleCompactionEnded(sid, evt.data.text, evt.data.model)
            : bridge.handleCompactionEnded(sid, evt.data.text))
        }
        if (evt.type === "form.replied" || evt.type === "form.cancelled") {
          bridge.handleFormSettled(sid, evt.data.id, evt.type === "form.replied" ? evt.data.answer : undefined)
          return Effect.void
        }
        if (evt.type === "session.instructions.updated") {
          if (hasApiInstructionDelta(evt?.data?.delta) && bridge.hasSession(sid)) {
            bridge.markApiInstructionsDirty(sid)
          }
          return Effect.void
        }
        if (evt.type === "session.forked") {
          bridge.handleSessionFork(sid, evt.data.parentID, evt.data.boundary)
          return Effect.void
        }
        if (evt.type === "session.revert.committed") {
          return Effect.promise(() => bridge.handleSessionRevert(sid))
        }
        if (evt.type === "session.moved") {
          const nextDir = evt?.data?.location?.directory
          return Effect.promise(() =>
            bridge.handleSessionMoved(
              sid,
              typeof nextDir === "string" ? nextDir : undefined,
            ),
          )
        }
        if (evt.type === "session.archived") {
          if (!bridge.hasSession(sid)) return Effect.void
          return Effect.promise(() => bridge.handleSessionArchived(sid))
        }
        if (evt.type === "session.deleted") {
          nonUserInboxIds.delete(sid)
          settledInboxIds.delete(sid)
          if (!bridge.hasSession(sid)) return Effect.void
          return Effect.promise(() => bridge.deleteSession(sid))
        }
        if (evt.type === "session.inbox.cancelled" || evt.type === "session.inbox.delivered") {
          const inboxID = evt.data.inboxID
          nonUserInboxIds.get(sid)?.delete(inboxID)
          recordBoundedInboxId(settledInboxIds, sid, inboxID)
          bridge.clearStartupSteer(sid, inboxID)
          return Effect.void
        }
        if (evt.type === "session.inbox.enqueued") {
          const inboxID = evt?.data?.inboxID
          const item = evt?.data?.item
          if (typeof inboxID === "string" && settledInboxIds.get(sid)?.has(inboxID)) {
            return Effect.void
          }
          recordInboxItemType(sid, inboxID, item?.type)
          if (
            !bridge.isSteerEnabled() ||
            !bridge.hasSession(sid) ||
            item?.type !== "user" ||
            item?.delivery !== "steer"
          ) {
            return Effect.void
          }
          return runContextCheck(evt, () => bridge.handleSteer(sid, inboxID))
        }
        if (evt.type === "session.inbox.delivery.changed") {
          const inboxID = evt?.data?.inboxID
          const delivery = evt?.data?.delivery
          if (delivery === "queue") {
            bridge.clearStartupSteer(sid, inboxID)
            return Effect.void
          }
          if (typeof inboxID === "string" && settledInboxIds.get(sid)?.has(inboxID)) {
            return Effect.void
          }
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
          return runContextCheck(evt, () => bridge.handleSteer(sid, inboxID))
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
      }

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.execution.interrupted",
              "session.execution.failed",
              "session.tool.success",
              "session.tool.failed",
              "session.compaction.ended",
              "session.deleted",
              "session.archived",
              "session.moved",
              "session.revert.committed",
              "session.forked",
              "session.inbox.enqueued",
              "session.inbox.delivery.changed",
              "session.inbox.cancelled",
              "session.inbox.delivered",
              "session.instructions.updated",
              ...(bridge.supportsSessionForms()
                ? ["form.replied", "form.cancelled"] as const : []),
            ],
          })
          .pipe(
            Stream.runForEach((evt) =>
              Effect.suspend(() => handleEvent(evt)).pipe(Effect.catchCause(onEventFailure(evt))),
            ),
            Effect.catch(() => Effect.void),
          ),
      )

      // Registered AFTER the event subscription so scope teardown runs this
      // finalizer first, while the old event subscription is still live. That
      // gives active turns and in-flight tools a bounded grace window to finish
      // cleanly on plugin reload instead of being cancelled mid-tool.
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          emitStateChanged = undefined
          return bridge.disposeForReload()
        }),
      )
      setupComplete = true

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
