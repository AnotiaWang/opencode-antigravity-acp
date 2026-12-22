import type { SessionMessage } from "@opencode/schema/session-message"
import {
  isAcpSessionNotFound,
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpProcess,
  type AcpSessionUpdate,
} from "./acp-client.js"
import {
  awaitWithTimeout,
  NATIVE_COMPACT_TIMEOUT_MS,
  SETTLING_PROMPT_TIMEOUT_MS,
  type AcpSessionOwner,
  type ActiveTurn,
  type BridgeSession,
  type CompactSessionOptions,
  type CompactSessionResult,
} from "./bridge-types.js"
import {
  ACP_PROVIDER_ID,
  hashCompactionSummary,
  isLocalStatusMessage,
} from "./history-sanitizer.js"
import type { McpCallToolResult } from "./mcp-relay.js"
import { formatNativeUsageMarkdown, formatNativeUsageSummary } from "./native-usage-format.js"

export interface BridgeCompactionHost {
  readonly isDisposed: () => boolean
  readonly getSession: (sessionID: string) => BridgeSession | undefined
  readonly getOrCreateSession: (sessionID: string) => BridgeSession
  readonly isSessionBusy: (s: BridgeSession) => boolean
  readonly procAvailableCommandsBySession: WeakMap<AcpProcess, Map<string, ReadonlySet<string>>>
  readonly getPlanTier: () => string | null
  readonly nativeCompactRetryCooldownMs: number
  readonly getCatalog: () => readonly AcpDiscoveredModel[]
  readonly readLatestCheckpointSummary?: (
    acpSessionId: string,
    baselineStepIdx?: number,
  ) => string | undefined
  readonly safeReadCheckpointStepBaseline: (acpSessionId: string | undefined) => number | undefined
  readonly revertDeliveredContextToBaseline: (s: BridgeSession, checkpointStepIdx?: number) => void
  readonly persistContextSyncState: (s: BridgeSession, acpSessionId?: string) => Promise<void>
  readonly notifyChanged: (sessionID: string) => void
  readonly markAcpSessionLost: (s: BridgeSession, owner: AcpSessionOwner) => boolean
  readonly ensureAcpSession: (
    s: BridgeSession,
  ) => Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }>
  readonly loadPersistedCooldown: () => Promise<void>
  readonly cooldownForModel: (modelID: string) => { readonly until: number; readonly reason: string } | undefined
  readonly resolveAppliedModelId: (
    proc: AcpProcess,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ) => string
  readonly applyAcpModelTarget: (
    proc: AcpProcess,
    acpSessionId: string,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ) => Promise<string>
  readonly readSessionContext: (
    sessionID: string,
  ) => Promise<readonly SessionMessage.Info[] | undefined>
  readonly hasUnseenNonAcpInContextMessages: (
    contextMessages: readonly SessionMessage.Info[],
  ) => boolean
  readonly snapshotDispatchedToolResultsFromContext: (
    s: BridgeSession,
    turn: ActiveTurn,
    preloadedContext?: readonly SessionMessage.Info[],
  ) => Promise<void>
  readonly deliverToolResults: (
    turn: ActiveTurn,
    results: ReadonlyMap<string, McpCallToolResult>,
  ) => void
  readonly waitForRelayedToolsDrain: (turn: ActiveTurn) => Promise<boolean>
  readonly drainTurnPendingResources: (turn: ActiveTurn, message: string) => void
  readonly disposeWedgedSettlingProc: (
    s: BridgeSession,
    proc: AcpProcess,
    generation: number,
    settling: Promise<void>,
  ) => Promise<void>
  readonly runStorageGet: (sessionID: string) => Promise<string | undefined>
  readonly runStorageRemove: (sessionID: string) => Promise<void>
  readonly hasUnseenNonAcpContextHistory: (sessionID: string) => Promise<boolean | undefined>
  readonly softResetForHandoff: (
    sessionID: string,
    postReset?: { readonly pendingFreshHandoff?: boolean },
  ) => Promise<void>
  readonly diag?: (s: BridgeSession, message: string) => void
}

export type CompactionInvocationKind = "background" | "foreground" | "unknown"

function hasCompactionVisibleAssistantContent(
  msg: Extract<SessionMessage.Info, { readonly type: "assistant" }>,
): boolean {
  if (!Array.isArray(msg.content) || msg.content.length === 0) return false
  for (const part of msg.content) {
    if (!part) continue
    if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
      return true
    }
    if (part.type === "tool") {
      if (part.executed === true) return true
      const status = part.state?.status
      if (status === "completed" || status === "error") return true
    }
  }
  return false
}

function hasInFlightToolContent(
  msg: Extract<SessionMessage.Info, { readonly type: "assistant" }>,
): boolean {
  if (!Array.isArray(msg.content) || msg.content.length === 0) return false
  for (const part of msg.content) {
    if (!part || part.type !== "tool") continue
    const status = part.state?.status
    if (status === "running" || status === "streaming") return true
  }
  return false
}

function isSyntheticCheckpointUserMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false
  const m = msg as { readonly role?: unknown; readonly content?: unknown }
  if (m.role !== "user") return false
  if (typeof m.content === "string") {
    return m.content.includes("<conversation-checkpoint>")
  }
  if (!Array.isArray(m.content)) return false
  return m.content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      (part as { readonly type?: unknown }).type === "text" &&
      typeof (part as { readonly text?: unknown }).text === "string" &&
      (part as { readonly text: string }).text.includes("<conversation-checkpoint>"),
  )
}

function hasPositiveAssistantTokens(
  tokens: Extract<SessionMessage.Info, { readonly type: "assistant" }>["tokens"],
): boolean {
  if (!tokens || typeof tokens !== "object") return false
  const total =
    (tokens.input ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0) +
    (tokens.cache?.read ?? 0) +
    (tokens.cache?.write ?? 0)
  return Number.isFinite(total) && total > 0
}

/**
 * Classifies an OpenCode `compaction` hook invocation using the authoritative
 * `ctx.session.context` window and the hook's `input.messages`:
 * - `"background"`: OpenCode `SessionCompaction.precompute` (speculative fiber
 *   whose `messages` are sliced strictly before the latest visible measured
 *   assistant message, and which never publishes `session.compaction.started`).
 *   Still returns `"background"` if foreground `compact()` subsequently wrote
 *   `status: "running"` while awaiting a stale forked background fiber.
 * - `"foreground"`: OpenCode `SessionCompaction.compact` (`auto` / `overflow` /
 *   `manual`), where `session.compaction.started` projected a `status: "running"`
 *   compaction message and `input.messages` was not sliced before the latest
 *   visible measured assistant.
 * - `"unknown"`: Context unavailable, empty, or assistant message IDs omitted;
 *   callers must fail safe (never interrupt or cancel an active turn).
 */
export function classifyCompactionInvocation(
  contextMessages: readonly SessionMessage.Info[] | undefined,
  inputMessages: readonly unknown[] | undefined,
): CompactionInvocationKind {
  if (!Array.isArray(contextMessages) || contextMessages.length === 0) {
    return "unknown"
  }

  let lastCompletedCompactionIdx = -1
  for (let i = contextMessages.length - 1; i >= 0; i--) {
    const m = contextMessages[i]
    if (m?.type === "compaction" && m.status === "completed") {
      lastCompletedCompactionIdx = i
      break
    }
  }
  const windowStart = lastCompletedCompactionIdx + 1
  const window = contextMessages.slice(windowStart)

  let hasRunningCompaction = false
  for (let i = window.length - 1; i >= 0; i--) {
    const m = window[i]
    if (m?.type === "compaction") {
      hasRunningCompaction = m.status === "running"
      break
    }
  }

  let lastVisibleAssistant:
    | Extract<SessionMessage.Info, { readonly type: "assistant" }>
    | undefined
  let lastVisibleAssistantGlobalIdx = -1
  let lastInFlightOrVisibleAssistant:
    | Extract<SessionMessage.Info, { readonly type: "assistant" }>
    | undefined
  let lastInFlightOrVisibleAssistantGlobalIdx = -1
  for (let i = window.length - 1; i >= 0; i--) {
    const m = window[i]
    if (!m || m.type !== "assistant") continue
    if (m.error) continue
    if (isLocalStatusMessage(m as any)) continue
    if (!hasPositiveAssistantTokens(m.tokens)) continue
    const visible = hasCompactionVisibleAssistantContent(m)
    if (visible && !lastVisibleAssistant && (!hasRunningCompaction || m.model?.providerID === ACP_PROVIDER_ID)) {
      lastVisibleAssistant = m
      lastVisibleAssistantGlobalIdx = windowStart + i
    }
    if (!hasRunningCompaction && !lastInFlightOrVisibleAssistant && (visible || hasInFlightToolContent(m))) {
      lastInFlightOrVisibleAssistant = m
      lastInFlightOrVisibleAssistantGlobalIdx = windowStart + i
    }
    if (lastVisibleAssistant && (hasRunningCompaction || lastInFlightOrVisibleAssistant)) break
  }

  // When `hasRunningCompaction` is true, require visible renderable content
  // (never reasoning-only or running-only tools) so foreground compaction never
  // false-positives into `Effect.interrupt`. When `!hasRunningCompaction`, also
  // match an assistant with an in-flight relayed tool call (common in Code Mode
  // steps without text preamble) so speculative `precompute` cannot poison cache `O`.
  const targetAssistant = hasRunningCompaction
    ? lastVisibleAssistant
    : (lastInFlightOrVisibleAssistant ?? lastVisibleAssistant)
  const targetAssistantGlobalIdx = hasRunningCompaction
    ? lastVisibleAssistantGlobalIdx
    : (lastInFlightOrVisibleAssistant ? lastInFlightOrVisibleAssistantGlobalIdx : lastVisibleAssistantGlobalIdx)

  if (inputMessages !== undefined && targetAssistant) {
    const inputAssistants = inputMessages.filter(
      (m): m is { readonly id?: unknown; readonly role?: unknown } =>
        Boolean(m && typeof m === "object" && (m as { role?: unknown }).role === "assistant"),
    )
    if (inputAssistants.length > 0) {
      const allHaveIds = inputAssistants.every(
        (m) => typeof m.id === "string" && m.id.length > 0,
      )
      if (!allHaveIds) return "unknown"
      const assistantIds = new Set(inputAssistants.map((m) => m.id as string))
      if (!assistantIds.has(targetAssistant.id)) {
        return "background"
      }
    } else {
      // Single-assistant window (e.g. Turn 1 after a prior completed compaction):
      // `precompute` slices `Z.messages.slice(0, Me)`, leaving zero assistants.
      if (!hasRunningCompaction) {
        return "background"
      }
      const nonSystemInput = inputMessages.filter(
        (m): m is { readonly id?: unknown; readonly role?: unknown } =>
          Boolean(m && typeof m === "object" && (m as { role?: unknown }).role !== "system"),
      )
      if (nonSystemInput.length === 0) {
        return "background"
      }
      const priorContextIds = new Set<string>()
      for (let i = 0; i < targetAssistantGlobalIdx; i++) {
        const cm = contextMessages[i]
        if (cm && typeof cm.id === "string" && cm.id.length > 0) {
          priorContextIds.add(cm.id)
        }
      }
      const allPriorOrCheckpoint = nonSystemInput.every((m) => {
        if (typeof m.id === "string" && m.id.length > 0) {
          return priorContextIds.has(m.id)
        }
        return lastCompletedCompactionIdx >= 0 && isSyntheticCheckpointUserMessage(m)
      })
      if (allPriorOrCheckpoint) {
        return "background"
      }
      return "unknown"
    }
  }

  return hasRunningCompaction ? "foreground" : "unknown"
}

/**
 * Extracts completed tool results from `@opencode/ai` `SessionRequestMessage[]`
 * (`input.messages` in `ctx.session.hook("compaction")`), where `ToolResultPart`
 * uses `part.id` and `part.result: { type: "text" | "json" | "error" | "content", value }`.
 */
export function extractToolResultsFromCompactionMessages(
  inputMessages: readonly unknown[] | undefined,
  expectedCallIds: ReadonlySet<string>,
): Map<string, McpCallToolResult> {
  const results = new Map<string, McpCallToolResult>()
  if (!Array.isArray(inputMessages) || expectedCallIds.size === 0) return results

  for (let i = inputMessages.length - 1; i >= 0; i--) {
    const msg = inputMessages[i] as { readonly role?: unknown; readonly content?: unknown } | undefined
    if (!msg || (msg.role !== "tool" && msg.role !== "assistant") || !Array.isArray(msg.content)) {
      continue
    }
    for (const rawPart of msg.content) {
      const part = rawPart as {
        readonly type?: unknown
        readonly id?: unknown
        readonly result?: unknown
      } | undefined
      if (!part || part.type !== "tool-result" || typeof part.id !== "string") continue
      if (!expectedCallIds.has(part.id) || results.has(part.id)) continue
      const converted = convertCompactionToolResult(part.result)
      if (converted) {
        results.set(part.id, converted)
      }
    }
    if (results.size >= expectedCallIds.size) break
  }
  return results
}

function stringifyUnknownToolValue(value: unknown): string {
  if (typeof value === "string") return value
  if (value === undefined || value === null) return ""
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function convertCompactionToolResult(raw: unknown): McpCallToolResult | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const res = raw as { readonly type?: unknown; readonly value?: unknown }
  if (res.type === "text") {
    return { content: [{ type: "text", text: stringifyUnknownToolValue(res.value) }], isError: false }
  }
  if (res.type === "json") {
    return { content: [{ type: "text", text: stringifyUnknownToolValue(res.value) }], isError: false }
  }
  if (res.type === "error") {
    const val = res.value as {
      readonly error?: { readonly message?: unknown }
      readonly content?: unknown
    } | undefined
    const blocks: Array<McpCallToolResult["content"][number]> = []
    if (Array.isArray(val?.content)) {
      for (const item of val.content) {
        const part = item as { readonly type?: unknown; readonly text?: unknown } | undefined
        if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          blocks.push({ type: "text", text: part.text })
        }
      }
    }
    if (blocks.length === 0) {
      const msg =
        typeof val?.error?.message === "string" && val.error.message.length > 0
          ? val.error.message
          : stringifyUnknownToolValue(res.value) || "Tool execution failed"
      blocks.push({ type: "text", text: msg })
    }
    return { content: blocks, isError: true }
  }
  if (res.type === "content" && Array.isArray(res.value)) {
    const blocks: Array<McpCallToolResult["content"][number]> = []
    for (const item of res.value) {
      const part = item as {
        readonly type?: unknown
        readonly text?: unknown
        readonly uri?: unknown
        readonly name?: unknown
        readonly mime?: unknown
      } | undefined
      if (!part) continue
      if (part.type === "text" && typeof part.text === "string") {
        blocks.push({ type: "text", text: part.text })
      } else if (part.type === "file") {
        const mime = typeof part.mime === "string" ? part.mime : "application/octet-stream"
        const prefix = `data:${mime};base64,`
        if (mime.startsWith("image/") && typeof part.uri === "string" && part.uri.startsWith(prefix)) {
          blocks.push({ type: "image", mimeType: mime, data: part.uri.slice(prefix.length) })
        } else {
          const label = typeof part.name === "string" && part.name ? part.name : "file"
          const mimeSuffix = typeof part.mime === "string" && part.mime ? ` (${part.mime})` : ""
          blocks.push({ type: "text", text: `[Attached ${label}${mimeSuffix}]` })
        }
      }
    }
    if (blocks.length === 0) {
      blocks.push({ type: "text", text: "" })
    }
    return { content: blocks, isError: false }
  }
  return undefined
}

export function clearNativeCompactState(s: BridgeSession): void {
  s.nativeCompactSupported = undefined
  s.nativeUsageSupported = undefined
  s.pendingNativeCompact = undefined
  s.pendingCompactHandoff = undefined
  s.hasPromptSinceLastCompact = undefined
  s.unobservedCompactionSummaryFp = undefined
  s.unobservedCompactionDeferred = undefined
  s.lastNativeCompactFailedAt = undefined
}

export function extractAvailableCommandNames(
  update: AcpSessionUpdate,
): ReadonlySet<string> | undefined {
  if (update.sessionUpdate !== "available_commands_update") return undefined
  const rawCommands = update.availableCommands ?? update.available_commands
  if (!Array.isArray(rawCommands)) return undefined
  const names = new Set<string>()
  for (const cmd of rawCommands) {
    if (cmd && typeof cmd === "object" && typeof cmd.name === "string") {
      const normalized = cmd.name.trim().replace(/^\//, "").toLowerCase()
      if (normalized) names.add(normalized)
    }
  }
  return names
}

export function recordProcAvailableCompact(
  procAvailableCommandsBySession: WeakMap<AcpProcess, Map<string, ReadonlySet<string>>>,
  proc: AcpProcess,
  acpSessionId: string,
  update: AcpSessionUpdate,
): void {
  const names = extractAvailableCommandNames(update)
  if (!names) return
  let bySession = procAvailableCommandsBySession.get(proc)
  if (!bySession) {
    bySession = new Map<string, ReadonlySet<string>>()
    procAvailableCommandsBySession.set(proc, bySession)
  }
  bySession.set(acpSessionId, names)
}

function canRunNativeCompact(
  procAvailableCommandsBySession: WeakMap<AcpProcess, Map<string, ReadonlySet<string>>>,
  s: BridgeSession,
  proc: AcpProcess | undefined,
): boolean {
  if (s.nativeCompactSupported === true) return true
  if (s.nativeCompactSupported === false) return false
  if (proc && s.acpSessionId) {
    const observed = procAvailableCommandsBySession.get(proc)?.get(s.acpSessionId)
    if (observed) return observed.has("compact")
  }
  if (!proc) return false
  return proc.supportsNativeCompactVersion()
}

function canRunNativeUsage(
  procAvailableCommandsBySession: WeakMap<AcpProcess, Map<string, ReadonlySet<string>>>,
  s: BridgeSession,
  proc: AcpProcess | undefined,
): boolean {
  if (s.nativeUsageSupported === true) return true
  if (s.nativeUsageSupported === false) return false
  if (proc && s.acpSessionId) {
    const observed = procAvailableCommandsBySession.get(proc)?.get(s.acpSessionId)
    if (observed) return observed.has("usage")
  }
  if (!proc) return false
  return proc.supportsNativeUsageVersion()
}

/**
 * Runs `agy acp`'s built-in `/usage` command (`agy >= 1.5.31`) against an
 * already-live, idle ACP session without making a model call. Returns live
 * session context usage, cumulative token counts, and refreshed account quota.
 * Returns `null` when no live idle session supports `/usage` (or on failure),
 * allowing `/agy-usage` to fall back cleanly to `agy usage --json`.
 */
export async function queryNativeUsage(
  host: BridgeCompactionHost,
  sessionID: string,
  options?: { readonly timeoutMs?: number },
): Promise<{ readonly markdown: string; readonly summary: string } | null> {
  if (host.isDisposed()) return null
  const s = host.getSession(sessionID)
  if (!s || host.isSessionBusy(s)) {
    return null
  }
  const proc = s.proc
  const acpSessionId = s.acpSessionId
  if (!proc || proc.isClosed || !acpSessionId) return null
  if (!canRunNativeUsage(host.procAvailableCommandsBySession, s, proc)) return null

  const generation = s.startGeneration
  let releaseUsage!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseUsage = resolve
  })
  const capture: string[] = []
  s.nativeUsagePromise = gate
  s.nativeUsageCapture = capture
  s.foregroundCount = (s.foregroundCount ?? 0) + 1
  try {
    await proc.prompt(acpSessionId, [{ type: "text", text: "/usage" }], {
      timeoutMs: options?.timeoutMs ?? 15_000,
    })
    if (host.isDisposed() || s.startGeneration !== generation || s.acpSessionId !== acpSessionId) {
      return null
    }
    const rawText = capture.join("").trim()
    if (!rawText) return null
    const planTier = host.getPlanTier()
    return {
      markdown: formatNativeUsageMarkdown(rawText, planTier),
      summary: formatNativeUsageSummary(rawText, planTier),
    }
  } catch (err) {
    if ((err as { readonly acpTimeout?: unknown })?.acpTimeout && !proc.isClosed) {
      try {
        proc.cancel(acpSessionId)
      } catch {}
    }
    if (isAcpSessionNotFound(err)) {
      host.markAcpSessionLost(s, { proc, acpSessionId, generation })
    }
    return null
  } finally {
    if (s.nativeUsageCapture === capture) s.nativeUsageCapture = undefined
    s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
    if (s.nativeUsagePromise === gate) s.nativeUsagePromise = undefined
    releaseUsage()
  }
}

function isNativeCompactInFailureBackoff(
  nativeCompactRetryCooldownMs: number,
  s: BridgeSession,
): boolean {
  if (s.lastNativeCompactFailedAt === undefined) return false
  return Date.now() - s.lastNativeCompactFailedAt < nativeCompactRetryCooldownMs
}

export async function waitForCompactingBarrier(
  s: BridgeSession,
  abortSignal?: AbortSignal,
): Promise<void> {
  for (const inFlight of [s.compactingPromise, s.nativeUsagePromise]) {
    if (!inFlight) continue
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([
        inFlight.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, NATIVE_COMPACT_TIMEOUT_MS + 1_000)
          timer.unref?.()
        }),
        ...(abortSignal
          ? [
              new Promise<void>((_, reject) => {
                if (abortSignal.aborted) {
                  reject(abortSignal.reason ?? new Error("Aborted"))
                  return
                }
                onAbort = () => reject(abortSignal.reason ?? new Error("Aborted"))
                abortSignal.addEventListener("abort", onAbort, { once: true })
              }),
            ]
          : []),
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (abortSignal && onAbort) {
        try {
          abortSignal.removeEventListener("abort", onAbort)
        } catch {}
      }
    }
  }
}

interface NativeCompactOutcome {
  readonly compactedNative: boolean
  readonly summary?: string
  readonly unsupported?: boolean
  readonly resetFresh?: boolean
}

/**
 * Shared locked body for `runNativeCompact()` and Plan B mid-turn compaction.
 * Caller MUST already hold `s.compactingPromise` and `s.foregroundCount`, and
 * have ensured `!s.activeTurn`.
 */
async function executeNativeCompactLocked(
  host: BridgeCompactionHost,
  s: BridgeSession,
  options?: {
    readonly modelID?: string
    readonly variant?: string
    readonly skipPendingWait?: boolean
    readonly expectedInterruptGeneration?: number
  },
): Promise<NativeCompactOutcome> {
  const initialInterruptGen = options?.expectedInterruptGeneration ?? (s.interruptGeneration ?? 0)
  if (!options?.skipPendingWait) {
    for (const pendingOp of [s.nativeUsagePromise, s.settlingPrompt]) {
      if (pendingOp) await awaitWithTimeout(pendingOp, SETTLING_PROMPT_TIMEOUT_MS)
    }
  }
  if (
    host.isDisposed() ||
    s.resetLock ||
    s.activeTurn ||
    (s.interruptGeneration ?? 0) !== initialInterruptGen
  ) {
    return { compactedNative: false }
  }

  let proc = s.proc
  let acpSessionId = s.acpSessionId
  if (!proc || proc.isClosed || !acpSessionId) {
    let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
    try {
      ensured = await host.ensureAcpSession(s)
    } catch {
      return { compactedNative: false }
    }
    proc = ensured.proc
    acpSessionId = ensured.acpSessionId
    if (ensured.freshSession) {
      // Resuming the old ACP session failed and created a fresh empty one;
      // context is already clean and will receive a handoff on the next turn.
      s.pendingFreshHandoff = true
      s.pendingNativeCompact = false
      s.pendingCompactHandoff = false
      s.hasPromptSinceLastCompact = false
      return { compactedNative: false, resetFresh: true }
    }
  }

  if (!canRunNativeCompact(host.procAvailableCommandsBySession, s, proc)) {
    s.pendingNativeCompact = false
    return { compactedNative: false, unsupported: true }
  }

  if (isNativeCompactInFailureBackoff(host.nativeCompactRetryCooldownMs, s)) {
    s.pendingNativeCompact = false
    return { compactedNative: false }
  }

  const cooldownModel = options?.modelID ?? s.lastOpenCodeModelId
  if (cooldownModel) {
    await host.loadPersistedCooldown()
    if (host.cooldownForModel(cooldownModel)) {
      s.pendingNativeCompact = false
      return { compactedNative: false }
    }
  }

  const compactGeneration = s.startGeneration
  if (options?.modelID) {
    const target = resolveAcpModelTarget(host.getCatalog(), options.modelID, options.variant)
    const desiredModelId = host.resolveAppliedModelId(proc, target)
    if (s.lastModelId !== desiredModelId) {
      try {
        const appliedModelId = await host.applyAcpModelTarget(proc, acpSessionId, target)
        if (s.startGeneration === compactGeneration && s.lostAcpSessionId !== acpSessionId) {
          s.lastModelId = appliedModelId
        }
      } catch (err) {
        if (isAcpSessionNotFound(err)) {
          host.markAcpSessionLost(s, { proc, acpSessionId, generation: compactGeneration })
        }
        s.pendingNativeCompact = false
        return { compactedNative: false }
      }
    }
  }

  if (
    host.isDisposed() ||
    s.resetLock ||
    s.activeTurn ||
    s.startGeneration !== compactGeneration ||
    s.acpSessionId !== acpSessionId ||
    (s.interruptGeneration ?? 0) !== initialInterruptGen
  ) {
    return { compactedNative: false }
  }

  const stepBaseline = host.safeReadCheckpointStepBaseline(acpSessionId)

  s.compactingNative = true
  let promptRes: { readonly stopReason?: string } | undefined
  try {
    promptRes = await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }], {
      timeoutMs: NATIVE_COMPACT_TIMEOUT_MS,
    })
  } catch (err) {
    if ((err as { readonly acpTimeout?: unknown })?.acpTimeout && !proc.isClosed) {
      try {
        proc.cancel(acpSessionId)
      } catch {}
    }
    if (isAcpSessionNotFound(err)) {
      host.markAcpSessionLost(s, { proc, acpSessionId, generation: compactGeneration })
    } else if (s.startGeneration === compactGeneration) {
      s.lastNativeCompactFailedAt = Date.now()
    }
    if (s.startGeneration === compactGeneration) {
      s.pendingNativeCompact = false
    }
    return { compactedNative: false }
  } finally {
    s.compactingNative = false
  }

  // `session/cancel` (e.g. user Stop/Esc via `handleInterrupt`) causes ACP
  // `proc.prompt` to resolve with `stopReason: "cancelled"` rather than reject.
  // Never treat a cancelled `/compact` as compacted or revert `D_cur` -> `S0`.
  if (
    promptRes?.stopReason === "cancelled" ||
    (s.interruptGeneration ?? 0) !== initialInterruptGen ||
    host.isDisposed() ||
    s.startGeneration !== compactGeneration ||
    s.acpSessionId !== acpSessionId
  ) {
    return { compactedNative: false }
  }

  s.pendingNativeCompact = false
  s.pendingCompactHandoff = false
  s.hasPromptSinceLastCompact = false
  s.lastNativeCompactFailedAt = undefined
  s.completedAcpTurn = undefined
  s.contextUsage = undefined
  // agy's native `/compact` keeps `S0` (`systemPrompt.append`) in its
  // trajectory metadata, but summarizes/drops pre-compact `<USER_REQUEST>`
  // deltas. Revert `D_cur` back to `S0` so the next prompt re-delivers ONLY
  // `diff(S0, Live)` (restoring updates and invalidating removed keys without
  // duplicating unchanged system-prompt context).
  const latestCheckpointIdx = host.safeReadCheckpointStepBaseline(acpSessionId)
  host.revertDeliveredContextToBaseline(s, latestCheckpointIdx)
  await host.persistContextSyncState(s, acpSessionId)
  host.notifyChanged(s.sessionID)

  let nativeSummary: string | undefined
  try {
    nativeSummary = host.readLatestCheckpointSummary?.(acpSessionId, stepBaseline)
  } catch {
    nativeSummary = undefined
  }
  return { compactedNative: true, summary: nativeSummary }
}

/**
 * Runs `agy acp`'s built-in `/compact` slash command against the live ACP
 * session (when supported by `agy >= 1.3.5` / advertised via
 * `available_commands_update`). Must only be called when `!s.activeTurn`.
 */
export async function runNativeCompact(
  host: BridgeCompactionHost,
  s: BridgeSession,
  options?: {
    readonly modelID?: string
    readonly variant?: string
    readonly allowDuringForegroundTurn?: boolean
  },
): Promise<NativeCompactOutcome> {
  if (
    host.isDisposed() ||
    s.resetLock ||
    s.activeTurn ||
    (!options?.allowDuringForegroundTurn && (s.foregroundTurnCount ?? 0) > 0)
  ) {
    return { compactedNative: false }
  }
  if (s.compactingPromise) {
    await s.compactingPromise.catch(() => {})
    if (s.hasPromptSinceLastCompact === false) {
      const sid = s.acpSessionId
      const latestSummary = sid ? host.readLatestCheckpointSummary?.(sid) : undefined
      return { compactedNative: true, summary: latestSummary }
    }
    return { compactedNative: false }
  }

  let releaseCompact!: () => void
  const gate = new Promise<void>((r) => {
    releaseCompact = r
  })
  s.compactingPromise = gate
  s.foregroundCount = (s.foregroundCount ?? 0) + 1
  try {
    return await executeNativeCompactLocked(host, s, options)
  } finally {
    s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
    if (s.compactingPromise === gate) {
      s.compactingPromise = undefined
    }
    releaseCompact()
  }
}

export function flushDeferredNativeCompact(
  host: BridgeCompactionHost,
  s: BridgeSession,
  options?: { readonly modelID?: string; readonly variant?: string },
): void {
  if (
    host.isDisposed() ||
    !s.pendingNativeCompact ||
    s.activeTurn ||
    (s.foregroundTurnCount ?? 0) > 0 ||
    s.resetLock ||
    s.pendingDesyncReset ||
    s.compactingPromise ||
    s.nativeUsagePromise ||
    !s.proc ||
    s.proc.isClosed ||
    !s.acpSessionId
  ) {
    return
  }
  void runNativeCompact(host, s, options)
    .then((res) => {
      if (res.unsupported && !host.isDisposed() && !s.resetLock) {
        s.pendingCompactHandoff = true
      }
    })
    .catch(() => {})
}

export function deferNativeCompact(
  host: Pick<BridgeCompactionHost, "procAvailableCommandsBySession" | "nativeCompactRetryCooldownMs">,
  s: BridgeSession,
  turn: ActiveTurn,
): void {
  s.unobservedCompactionSummaryFp = undefined
  s.unobservedCompactionDeferred = undefined
  turn.suppressContextOverflowUsage = true
  if (!s.proc || s.proc.isClosed || !s.acpSessionId) return
  if (!canRunNativeCompact(host.procAvailableCommandsBySession, s, s.proc)) {
    s.pendingCompactHandoff = true
  } else if (!isNativeCompactInFailureBackoff(host.nativeCompactRetryCooldownMs, s)) {
    s.pendingNativeCompact = true
  }
}

/** Background preparation does not publish this event; adoption does. */
export function handleCompactionEnded(
  host: BridgeCompactionHost,
  sessionID: string,
  summary: string,
  model?: { readonly providerID?: string; readonly id?: string; readonly variant?: string },
): void {
  const s = host.getSession(sessionID)
  if (!s) return
  // A non-ACP model just compacted the OpenCode thread: any existing ACP
  // trajectory has diverged and must rotate cleanly via handoff on return
  // instead of resuming or running native `/compact` against stale history.
  if (model?.providerID && model.providerID !== ACP_PROVIDER_ID) {
    s.completedAcpTurn = undefined
    s.pendingNativeCompact = false
    s.unobservedCompactionSummaryFp = undefined
    s.unobservedCompactionDeferred = undefined
    if (!s.activeTurn) {
      s.pendingCompactHandoff = true
    }
    return
  }
  // OpenCode advances its instruction epoch when compaction ends (and
  // another compaction hook such as Lead compaction may have refreshed
  // `api/*` entries). Re-check live `entry.list` on the next prompt for
  // dispatched ACP sessions; ACP trajectory checkpoints themselves are
  // tracked via `runNativeCompact` and `steps` (`step_type = 23`).
  if (s.acpSessionHasDispatchedPrompt) {
    s.apiInstructionsVersion++
  }
  if (!s.unobservedCompactionSummaryFp || typeof summary !== "string") return
  if (hashCompactionSummary(summary) !== s.unobservedCompactionSummaryFp) return

  const wasDeferred = s.unobservedCompactionDeferred === true
  const turn = s.activeTurn
  if (turn) {
    if (wasDeferred || turn.dispatchedCallIds.size > 0 || s.hasPromptSinceLastCompact !== false) {
      deferNativeCompact(host, s, turn)
    } else {
      s.unobservedCompactionSummaryFp = undefined
      s.unobservedCompactionDeferred = undefined
    }
    return
  }

  // Idle adoption of a deferred or stale background compaction (e.g. OpenCode
  // adopted a pre-computed summary while idle without re-invoking the
  // `compaction` hook): sync `agy` immediately so the native trajectory does
  // not stay bloated at pre-compaction occupancy.
  s.unobservedCompactionSummaryFp = undefined
  s.unobservedCompactionDeferred = undefined
  if (s.resetLock || (!wasDeferred && s.hasPromptSinceLastCompact === false)) return
  if (s.proc && !s.proc.isClosed && s.acpSessionId) {
    if (!canRunNativeCompact(host.procAvailableCommandsBySession, s, s.proc)) {
      s.pendingCompactHandoff = true
    } else if (!isNativeCompactInFailureBackoff(host.nativeCompactRetryCooldownMs, s)) {
      s.pendingNativeCompact = true
      flushDeferredNativeCompact(
        host,
        s,
        model?.id
          ? {
              modelID: String(model.id),
              ...(model.variant ? { variant: String(model.variant) } : {}),
            }
          : undefined,
      )
    }
  } else if (!isNativeCompactInFailureBackoff(host.nativeCompactRetryCooldownMs, s)) {
    s.pendingNativeCompact = true
  }
}

function isRelayedTurnEligibleForForegroundDrain(
  host: BridgeCompactionHost,
  s: BridgeSession,
  turn: ActiveTurn,
): boolean {
  if (host.isDisposed() || s.resetLock || s.activeTurn !== turn) return false
  if (s.compactingPromise || s.nativeUsagePromise) return false
  if (s.deferHandoffStorage || s.pendingDesyncReset || turn.sawTrajectoryDesyncError) return false
  if (turn.controller) return false
  if (
    turn.promptSettled ||
    turn.steered ||
    turn.handingOffSteer ||
    turn.finished ||
    turn.aborted ||
    turn.abortedOnApiError
  ) {
    return false
  }
  if (turn.dispatchedCallIds.size === 0) return false
  if (turn.pendingMcpCalls.size !== turn.dispatchedCallIds.size) return false
  for (const id of turn.dispatchedCallIds) {
    const call = turn.pendingMcpCalls.get(id)
    if (!call || !call.emittedToOpenCode || call.resolved || call.userQuestion) {
      return false
    }
  }
  if (
    turn.activeNativeTools.size > 0 ||
    turn.pendingPermissionCancels.size > 0 ||
    (turn.pendingForms?.size ?? 0) > 0
  ) {
    return false
  }
  const proc = s.proc
  if (!proc || proc.isClosed || !s.acpSessionId || s.acpSessionHasDispatchedPrompt !== true) {
    return false
  }
  if (!canRunNativeCompact(host.procAvailableCommandsBySession, s, proc)) return false
  if (isNativeCompactInFailureBackoff(host.nativeCompactRetryCooldownMs, s)) return false
  return true
}

/**
 * Plan B: When a proven foreground compaction fires at a paused Code Mode tool
 * relay boundary (`finish: "tool-calls"`, all relayed tool results completed),
 * deliver those results to `agy`, wait for `agy` to record terminal tool status,
 * cancel the paused `session/prompt`, and run native `/compact` synchronously
 * so OpenCode records `agy`'s real checkpoint summary instead of a local fallback.
 *
 * Returns `undefined` without mutating `turn` if any pre-flight invariant fails,
 * allowing `compactSession()` to fall back cleanly to deferred compaction.
 */
async function tryDrainAndCompactRelayedTurn(
  host: BridgeCompactionHost,
  s: BridgeSession,
  turn: ActiveTurn,
  options: CompactSessionOptions,
  contextMessages: readonly SessionMessage.Info[] | undefined,
): Promise<CompactSessionResult | undefined> {
  if (!isRelayedTurnEligibleForForegroundDrain(host, s, turn)) return undefined
  if (contextMessages && host.hasUnseenNonAcpInContextMessages(contextMessages)) {
    return undefined
  }

  const cooldownModel = options.modelID ?? s.lastOpenCodeModelId
  if (cooldownModel) {
    await host.loadPersistedCooldown()
    if (host.cooldownForModel(cooldownModel)) return undefined
  }

  await host.snapshotDispatchedToolResultsFromContext(s, turn, contextMessages)
  // Re-verify all invariants after async pre-flight awaits before mutating turn.
  if (!isRelayedTurnEligibleForForegroundDrain(host, s, turn)) return undefined

  // Only extract fallback results from `options.inputMessages` for calls that
  // do NOT already have a lossless `pending.hostResult` (which preserves inline
  // base64 images from `session.tool.success` / `ctx.session.context`).
  const missingForInputFallback = new Set<string>()
  for (const id of turn.dispatchedCallIds) {
    if (turn.pendingMcpCalls.get(id)?.hostResult === undefined) {
      missingForInputFallback.add(id)
    }
  }
  const extractedResults = extractToolResultsFromCompactionMessages(
    options.inputMessages,
    missingForInputFallback,
  )
  for (const id of turn.dispatchedCallIds) {
    const hasResult = extractedResults.has(id) || turn.pendingMcpCalls.get(id)?.hostResult !== undefined
    if (!hasResult) return undefined
  }

  const proc = s.proc!
  const acpSessionId = s.acpSessionId!
  const compactGeneration = s.startGeneration
  const initialInterruptGen = s.interruptGeneration ?? 0
  const fallback = options.fallbackSummary

  // Acquire the compaction barrier BEFORE clearing `s.activeTurn` so no
  // concurrent `doStream` can slip in between turn teardown and `/compact`.
  let releaseCompact!: () => void
  const gate = new Promise<void>((r) => {
    releaseCompact = r
  })
  s.compactingPromise = gate
  s.foregroundCount = (s.foregroundCount ?? 0) + 1
  let needsUnsupportedReset = false
  let result: CompactSessionResult = { summary: fallback, compactedNative: false }
  try {
    turn.handingOffSteer = true
    turn.pendingSteerCancel = false
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }

    host.deliverToolResults(turn, extractedResults)

    if (!turn.promptSettled) {
      if (turn.activeRelayedTools.size > 0) {
        await host.waitForRelayedToolsDrain(turn)
      } else {
        // Yield once so resolved MCP reply promises flush to `agy` before cancel.
        await new Promise<void>((r) => setImmediate(r))
      }
    }

    const invalidatedDuringDrain =
      host.isDisposed() ||
      Boolean(s.resetLock) ||
      s.startGeneration !== compactGeneration ||
      (s.interruptGeneration ?? 0) !== initialInterruptGen ||
      s.proc !== proc ||
      proc.isClosed ||
      s.acpSessionId !== acpSessionId ||
      turn.aborted ||
      turn.abortedOnApiError

    turn.steered = true
    turn.finished = true
    host.drainTurnPendingResources(turn, "Turn paused for native compaction.")
    if (!turn.promptSettled && !proc.isClosed && s.proc === proc && s.acpSessionId === acpSessionId) {
      try {
        proc.cancel(acpSessionId)
      } catch {}
    }
    if (s.activeTurn === turn) {
      turn.subagentWatcher?.dispose()
      turn.subagentWatcher = undefined
      s.activeTurn = undefined
    }
    host.notifyChanged(s.sessionID)

    if (invalidatedDuringDrain) {
      return result
    }

    const settling = s.settlingPrompt
    if (settling && (await awaitWithTimeout(settling, SETTLING_PROMPT_TIMEOUT_MS))) {
      if (
        !host.isDisposed() &&
        !s.resetLock &&
        s.startGeneration === compactGeneration &&
        s.proc === proc &&
        s.settlingPrompt === settling
      ) {
        await host.disposeWedgedSettlingProc(s, proc, compactGeneration, settling)
        if (!host.isDisposed() && !s.resetLock && s.startGeneration === compactGeneration) {
          s.pendingFreshHandoff = true
          s.pendingNativeCompact = false
          s.pendingCompactHandoff = false
          s.hasPromptSinceLastCompact = false
          s.unobservedCompactionSummaryFp = hashCompactionSummary(options.adoptedSummary ?? fallback)
          s.unobservedCompactionDeferred = false
        }
      }
      return result
    }

    if (
      host.isDisposed() ||
      s.resetLock ||
      s.activeTurn ||
      s.startGeneration !== compactGeneration ||
      (s.interruptGeneration ?? 0) !== initialInterruptGen ||
      s.proc !== proc ||
      proc.isClosed ||
      s.acpSessionId !== acpSessionId
    ) {
      return result
    }

    host.diag?.(s, "drained relayed activeTurn for synchronous foreground native /compact")
    const outcome = await executeNativeCompactLocked(host, s, {
      modelID: options.modelID,
      variant: options.variant,
      skipPendingWait: true,
      expectedInterruptGeneration: initialInterruptGen,
    })
    if (outcome.compactedNative) {
      const summary = outcome.summary ?? fallback
      s.unobservedCompactionSummaryFp = hashCompactionSummary(options.adoptedSummary ?? summary)
      s.unobservedCompactionDeferred = false
      result = { summary, compactedNative: true }
      return result
    }
    if (outcome.unsupported) {
      needsUnsupportedReset = true
    }
    return result
  } finally {
    s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
    if (s.compactingPromise === gate) {
      s.compactingPromise = undefined
    }
    releaseCompact()
    // Run softResetForHandoff AFTER releasing `s.compactingPromise` so
    // `teardownSession` does not await its own caller's barrier (2s self-stall).
    if (
      needsUnsupportedReset &&
      !host.isDisposed() &&
      !s.activeTurn &&
      !s.resetLock &&
      s.startGeneration === compactGeneration &&
      (s.interruptGeneration ?? 0) === initialInterruptGen
    ) {
      await host.softResetForHandoff(s.sessionID, { pendingFreshHandoff: true })
      if (!host.isDisposed() && !s.activeTurn && !s.resetLock) {
        s.pendingFreshHandoff = true
        s.hasPromptSinceLastCompact = false
        s.unobservedCompactionSummaryFp = hashCompactionSummary(options.adoptedSummary ?? fallback)
        s.unobservedCompactionDeferred = false
      }
    }
  }
}

/**
 * Handles OpenCode's `compaction` hook for Antigravity ACP sessions:
 * - Plan A (Speculative background `precompute` while a turn is active or starting):
 *   Never return a local fallback summary into `input.result`, which would poison
 *   OpenCode's background compaction cache `O` and prevent idle re-precompute or
 *   foreground native `/compact`. Return `abortedBackground: true` so the hook
 *   exits via `Effect.interrupt` (OpenCode silences log noise via
 *   `Cause.hasInterruptsOnly` and discards the failed fiber on adoption; note
 *   that OpenCode 2.6.6 still counts interrupts toward its `Dm = 2` background
 *   failure cap, after which compaction falls through cleanly to foreground).
 * - Plan B (Proven foreground compaction at a paused Code Mode relay boundary):
 *   Deliver completed relayed tool results, drain `activeRelayedTools`, cancel
 *   the paused `session/prompt`, and run native `/compact` synchronously.
 * - Deferred fallback (mid-turn native tools / open forms / missing results /
 *   unconfirmed classification): return local fallback without racing the live
 *   `session/prompt` and defer native `/compact` to turn stop on adoption.
 * - Idle (manual `/compact` or idle background compaction): invokes `agy acp`'s
 *   built-in `/compact` when supported (`agy >= 1.3.5` / `available_commands_update`),
 *   rotating via `softResetForHandoff` on older `agy` versions.
 */
export async function compactSession(
  host: BridgeCompactionHost,
  sessionID: string,
  options: CompactSessionOptions,
): Promise<CompactSessionResult> {
  const fallback = options.fallbackSummary
  if (!sessionID || host.isDisposed()) {
    return { summary: fallback, compactedNative: false }
  }

  const existing = host.getSession(sessionID)

  // Read authoritative session context once when a turn is active or starting
  // so Plan A classification, Plan B tool-result snapshotting, and divergence
  // checks share a single snapshot without redundant RPCs.
  let preloadedContext: readonly SessionMessage.Info[] | undefined
  let invocation: CompactionInvocationKind = "unknown"
  if (existing && (existing.activeTurn || (existing.foregroundTurnCount ?? 0) > 0)) {
    preloadedContext = await host.readSessionContext(sessionID)
    invocation = classifyCompactionInvocation(preloadedContext, options.inputMessages)
    // Plan A: abort speculative background `precompute` while a turn is active
    // or starting (unless another plugin already supplied a result to keep).
    const hasExternalResult =
      options.hasExistingResult === true || options.adoptedSummary !== undefined
    if (
      invocation === "background" &&
      !hasExternalResult &&
      (existing.activeTurn || (existing.foregroundTurnCount ?? 0) > 0)
    ) {
      host.diag?.(existing, "aborting speculative background precompute while ACP turn is busy")
      return { summary: "", compactedNative: false, abortedBackground: true }
    }
  }

  if (existing?.activeTurn) {
    const turn = existing.activeTurn
    // Plan B: proven foreground compaction at a paused Code Mode tool-relay boundary.
    if (invocation === "foreground") {
      const drained = await tryDrainAndCompactRelayedTurn(
        host,
        existing,
        turn,
        options,
        preloadedContext,
      )
      if (drained) return drained
    }

    // Re-read current activeTurn in case pre-flight awaits raced turn completion.
    if (existing.activeTurn) {
      // OpenCode invokes the same hook for speculative and committed compaction.
      // Snapshot relays before a checkpoint can flatten them, but keep reporting
      // occupancy until the summary actually lands (possibly many steps later).
      existing.unobservedCompactionSummaryFp = hashCompactionSummary(
        options.adoptedSummary ?? fallback,
      )
      existing.unobservedCompactionDeferred = true
      await host.snapshotDispatchedToolResultsFromContext(
        existing,
        existing.activeTurn,
        preloadedContext,
      )
      return { summary: fallback, compactedNative: false, deferred: true }
    }
  }

  // A foreground `doStream()` is in pre-`activeTurn` setup (e.g. `ensureAcpSession`,
  // `configureModel`, or `preparePrompt`): defer instead of falling into the idle
  // path where `softResetForHandoff` / `runNativeCompact` would race `doStream()`.
  if (existing && (existing.foregroundTurnCount ?? 0) > 0) {
    existing.unobservedCompactionSummaryFp = hashCompactionSummary(
      options.adoptedSummary ?? fallback,
    )
    existing.unobservedCompactionDeferred = true
    return { summary: fallback, compactedNative: false, deferred: true }
  }

  if (existing?.resetLock) {
    return { summary: fallback, compactedNative: false }
  }

  // Only touch `agy acp` when this OpenCode session actually owns prior ACP
  // conversation history (active dispatched session or persisted acpSessionId).
  let hasBackingHistory = false
  if (existing?.acpSessionId) {
    hasBackingHistory = existing.acpSessionHasDispatchedPrompt === true
  } else {
    const storedId = await host.runStorageGet(sessionID)
    hasBackingHistory = Boolean(storedId)
  }
  if (!hasBackingHistory) {
    return { summary: fallback, compactedNative: false }
  }

  // If a non-ACP model ran after the last ACP turn (e.g. user switched back
  // to ACP and triggered `/compact` before prompting), never run `/compact`
  // against the diverged stale ACP trajectory; rotate cleanly so the next
  // ACP turn starts fresh with the compacted summary as handoff.
  const ctxDiverged = preloadedContext && preloadedContext.length > 0
    ? host.hasUnseenNonAcpInContextMessages(preloadedContext)
    : await host.hasUnseenNonAcpContextHistory(sessionID)
  const divergedByNonAcp =
    ctxDiverged !== undefined ? ctxDiverged : options.hasUnseenNonAcpHistory === true
  if (divergedByNonAcp) {
    if (!host.isDisposed() && !existing?.activeTurn && !existing?.resetLock) {
      if (existing) {
        await host.softResetForHandoff(sessionID, { pendingFreshHandoff: true })
      } else {
        await host.runStorageRemove(sessionID)
      }
      const cur = host.getOrCreateSession(sessionID)
      cur.pendingFreshHandoff = true
      cur.hasPromptSinceLastCompact = false
    }
    return { summary: fallback, compactedNative: false }
  }

  const s = existing ?? host.getOrCreateSession(sessionID)
  if (
    s.hasPromptSinceLastCompact === false &&
    !s.pendingNativeCompact &&
    !s.pendingCompactHandoff
  ) {
    return { summary: fallback, compactedNative: false }
  }

  if (options.modelID) {
    await host.loadPersistedCooldown()
    if (host.cooldownForModel(options.modelID)) {
      return { summary: fallback, compactedNative: false }
    }
  }

  const outcome = await runNativeCompact(host, s, {
    modelID: options.modelID,
    variant: options.variant,
  })
  if (outcome.compactedNative) {
    const summary = outcome.summary ?? fallback
    s.unobservedCompactionSummaryFp = hashCompactionSummary(options.adoptedSummary ?? summary)
    s.unobservedCompactionDeferred = false
    return {
      summary,
      compactedNative: true,
    }
  }
  if (outcome.unsupported && !host.isDisposed() && !s.activeTurn && !s.resetLock) {
    // Older `agy` (< 1.3.5) without `/compact`: rotate to a fresh ACP session
    // on the same live proc so the next turn hands off the compacted summary
    // and resets context occupancy instead of looping auto-compaction.
    await host.softResetForHandoff(sessionID)
    s.pendingFreshHandoff = true
    s.hasPromptSinceLastCompact = false
    s.unobservedCompactionSummaryFp = hashCompactionSummary(options.adoptedSummary ?? fallback)
    s.unobservedCompactionDeferred = false
  }
  return { summary: fallback, compactedNative: false }
}
