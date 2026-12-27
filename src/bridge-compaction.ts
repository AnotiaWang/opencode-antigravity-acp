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
import { ACP_PROVIDER_ID, buildLocalCompactionSummary, isLocalStatusMessage, oversizedPromptNotice } from "./history-sanitizer.js"
import { formatNativeUsageMarkdown, formatNativeUsageSummary } from "./native-usage-format.js"
import { rememberCompactionInputs, watchCompactionDraft } from "./prompt-input.js"
import { coversCompactionDraft, fingerprint, readDeferredSummary, type DeferredSummary } from "./checkpoint-reuse.js"
import { applyNativeCheckpoint } from "./bridge-context-sync.js"

export interface BridgeCompactionHost {
  readonly isDisposed: () => boolean
  readonly getSession: (sessionID: string) => BridgeSession | undefined
  readonly getOrCreateSession: (sessionID: string) => BridgeSession
  readonly isSessionBusy: (s: BridgeSession) => boolean
  readonly procAvailableCommandsBySession: WeakMap<AcpProcess, Map<string, ReadonlySet<string>>>
  readonly getPlanTier: () => string | null
  readonly nativeCompactRetryCooldownMs: number
  readonly getCatalog: () => readonly AcpDiscoveredModel[]
  readonly readLatestCheckpointSummary?: (acpSessionId: string, baselineStepIdx: number) => string | undefined
  readonly safeReadCheckpointStepBaseline: (acpSessionId: string | undefined) => number | undefined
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
  readonly readSessionContext: (sessionID: string) => Promise<readonly SessionMessage.Info[] | undefined>
  readonly snapshotDispatchedToolResultsFromContext: (
    s: BridgeSession,
    turn: ActiveTurn,
    preloadedContext?: readonly SessionMessage.Info[],
  ) => Promise<void>
  readonly handleToolResult: (
    sessionID: string,
    id: string,
    state: { readonly content?: readonly unknown[]; readonly error?: { readonly message?: string } },
    isError: boolean,
  ) => void
  readonly runStorageGet: (sessionID: string) => Promise<string | undefined>
  readonly runStorageRemove: (sessionID: string, expectedOwner: string) => Promise<void>
}

type SummarySource = "local" | "native" | "external"

/** The host installs a checkpoint independently of the native trajectory. */
export interface CompactionState {
  observedID?: string
  source?: SummarySource
  link?: DeferredSummary
  outcome?: "verified" | "unconfirmed" | "unavailable" | "automatic" | "cancelled" | "failed"
  /** True after foreign work, false once a handoff or primary has accounted for it.
   * An ended event alone leaves the checkpoint's relationship to agy unknown. */
  foreign?: boolean
  prepared?: {
    readonly id: string
    readonly owner: string
    readonly action: "compact" | "handoff" | "none"
    readonly source?: SummarySource
    readonly hash?: string
    readonly draft?: { turn: WeakRef<ActiveTurn>; unchanged: () => boolean }
  }
}

/** Local-only diagnostics, including when no ACP process is running. */
export function formatContextDiagnostics(s?: BridgeSession): string {
  const state = s?.compaction
  const history = s?.lastHandoffSize
  const bytes = s?.lastPromptBytes
  const idx = s?.lastCheckpointStepIdx
  return [
    `OpenCode summary: ${state?.source ?? "unknown"}`,
    `Native checkpoint: ${idx === undefined ? "unknown" : idx < 0 ? "none" : `#${idx}`} · ${state?.outcome ?? "no recent result"}`,
    `Native compaction: ${s?.compactingPromise ? "running" : s?.pendingNativeCompact ? "pending" : "idle"}`,
    `Deferred summary: ${state?.link?.native ? `linked to #${state.link.native.step}` : "none"}`,
    `Last handoff (UTF-8): ${history ? `${history.original} → ${history.sent} bytes (${history.original - history.sent} trimmed)` : "none"}`,
    `Last input (UTF-8): ${bytes === undefined ? "none" : `${bytes} bytes${oversizedPromptNotice(bytes) ? " · blocked" : ""}`}`,
  ].join("\n\n")
}

function latestContextActivityEntry(
  context: readonly SessionMessage.Info[],
  accountedID?: string,
): { readonly kind: "acp" | "foreign"; readonly id: string } | undefined {
  let switchedFrom: string | undefined
  for (let i = context.length - 1; i >= 0; i--) {
    const msg = context[i]
    if (msg.type === "model-switched" && msg.model?.providerID === ACP_PROVIDER_ID &&
      msg.previous?.providerID !== ACP_PROVIDER_ID) switchedFrom ??= msg.previous?.providerID
    if (msg.type === "compaction" && msg.status === "completed") {
      if (msg.id !== accountedID && switchedFrom && msg.model?.providerID === switchedFrom) {
        return { kind: "foreign", id: msg.id }
      }
      return
    }
    if (msg.type !== "assistant" || !msg.model?.providerID || isLocalStatusMessage(msg as any)) continue
    // Empty in-progress assistants and interrupted steers haven't answered.
    if (msg.rawFinish === "steered" && !msg.content?.some(part =>
      part.type === "tool" || (part.type === "text" && part.text.trim()))) continue
    if (!msg.content?.length && (msg.error || (!msg.finish && !msg.native && !msg.time?.completed))) continue
    return { kind: msg.model.providerID === ACP_PROVIDER_ID ? "acp" : "foreign", id: msg.id }
  }
}

/** The last real assistant takes precedence over an older checkpoint. When
 * compaction hid that assistant, require a switch back from the same provider:
 * the summary alone may have been written by agents.compaction.model. */
export function latestContextActivity(
  context: readonly SessionMessage.Info[],
  accountedID?: string,
): "acp" | "foreign" | undefined {
  return latestContextActivityEntry(context, accountedID)?.kind
}

export function latestForeignContextId(
  context: readonly SessionMessage.Info[] | undefined,
  accountedID?: string,
): string | undefined {
  if (!context?.length) return undefined
  const entry = latestContextActivityEntry(context, accountedID)
  return entry?.kind === "foreign" ? entry.id : undefined
}

/**
 * V2 publishes Started before invoking a foreground hook, but can also publish
 * it while awaiting an earlier precompute. A marker created during our read
 * belongs to that later request. On ties or missing times keep the foreground
 * guard: a plugin may have filtered its draft down to a prefix.
 */
function compactionRequest(
  context: readonly SessionMessage.Info[] | undefined,
  messages: readonly unknown[],
  startedAt: number,
): { id: string; canCompact: boolean } | "background" | undefined {
  if (!context?.length) return
  const running = context.findLast((m) => m.type === "compaction")
  const ids = new Set<string>()
  let incomplete = false
  for (const raw of messages) {
    const msg = raw as { role?: unknown; id?: unknown } | undefined
    if (msg?.role !== "user" && msg?.role !== "assistant") continue
    if (typeof msg.id === "string" && msg.id) ids.add(msg.id)
    else incomplete = true
  }
  const foreground = running?.status === "running" && running.id ? running : undefined
  if (foreground) {
    const last = context.findLast((m) => m.type === "user" || m.type === "synthetic" || m.type === "skill" ||
      (m.type === "assistant" && !m.error && m.content?.length) ||
      (m.type === "compaction" && m.status === "completed"))
    if (last && ids.has(last.id)) return { id: foreground.id, canCompact: true }
  }
  if (ids.size && !incomplete) {
    const anchor = context.findLastIndex((m) => m.type === "assistant" && !m.error &&
      m.model?.providerID === ACP_PROVIDER_ID && m.tokens &&
      (m.tokens.input ?? 0) + (m.tokens.cache?.read ?? 0) + (m.tokens.cache?.write ?? 0) > 0)
    for (let i = 0; i < anchor; i++) ids.delete(context[i].id)
    // Interrupt only a measured prefix that cannot be the foreground draft.
    if (!ids.size) {
      if (!foreground || foreground.time?.created.epochMilliseconds > startedAt) return "background"
      return
    }
  }
  if (foreground) return { id: foreground.id, canCompact: false }
}

/** Keep terminal results before OpenCode serializes the tool batch as text.
 * session.tool.* and session.context preserve the original media and win.
 * Only the normal continuation delivers results to the waiting ACP prompt. */
async function snapshotRelays(
  host: BridgeCompactionHost,
  s: BridgeSession,
  turn: ActiveTurn,
  context: readonly SessionMessage.Info[] | undefined,
  messages: readonly unknown[] | undefined,
): Promise<void> {
  if (!turn.dispatchedCallIds.size) return
  await host.snapshotDispatchedToolResultsFromContext(s, turn, context ?? [])
  if (s.activeTurn !== turn || !messages) return
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | undefined
    if ((msg?.role !== "tool" && msg?.role !== "assistant") || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part?.type !== "tool-result" || !turn.dispatchedCallIds.has(part.id) ||
        turn.pendingMcpCalls.get(part.id)?.hostResult) continue
      const result = part.result
      if (result?.type === "error" && (result.value?.error || Array.isArray(result.value?.content))) {
        host.handleToolResult(s.sessionID, part.id, result.value, true)
      } else if (result?.type === "content" && Array.isArray(result.value)) {
        host.handleToolResult(s.sessionID, part.id, { content: result.value }, false)
      } else if (result?.type === "text" || result?.type === "json" || result?.type === "error") {
        let text = result.value
        if (typeof text !== "string") {
          try { text = JSON.stringify(text) } catch { text = String(text) }
        }
        host.handleToolResult(s.sessionID, part.id, { content: [{ type: "text", text }] }, result.type === "error")
      }
    }
  }
}

export function clearNativeCompactState(s: BridgeSession): void {
  s.nativeCompactSupported = undefined
  s.nativeUsageSupported = undefined
  s.pendingNativeCompact = undefined
  s.pendingCompactHandoff = undefined
  s.hasPromptSinceLastCompact = undefined
  s.lastHandoffSize = undefined
  s.lastPromptBytes = undefined
  // A missing-session retry can reuse the ActiveTurn on a new trajectory.
  if (s.activeTurn) s.activeTurn.suppressContextOverflowUsage = false
  // Reset can fall between the hook and the completion event. Retire that
  // request even if the replacement process reuses the same session ID.
  const previous = s.compaction
  s.compaction = previous && {
    observedID: previous.observedID,
    source: previous.source,
    prepared: previous.prepared && { ...previous.prepared, action: "none" },
  }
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

function supportsCommand(host: BridgeCompactionHost, s: BridgeSession, command: "compact" | "usage"): boolean {
  if (!s.proc || !s.acpSessionId) return false
  const advertised = host.procAvailableCommandsBySession.get(s.proc)?.get(s.acpSessionId)
  return command === "compact"
    ? s.nativeCompactSupported ?? advertised?.has(command) ?? s.proc.supportsNativeCompactVersion()
    : s.nativeUsageSupported ?? advertised?.has(command) ?? s.proc.supportsNativeUsageVersion()
}

/** Query an already-live idle session, falling back to CLI usage elsewhere. */
export async function queryNativeUsage(
  host: BridgeCompactionHost,
  sessionID: string,
  options?: { readonly timeoutMs?: number },
): Promise<{ readonly markdown: string; readonly summary: string } | null> {
  if (host.isDisposed()) return null
  const s = host.getSession(sessionID)
  if (!s || host.isSessionBusy(s)) return null
  const proc = s.proc
  const acpSessionId = s.acpSessionId
  if (!proc || proc.isClosed || !acpSessionId || !supportsCommand(host, s, "usage")) return null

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
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Previous ACP command did not settle")), NATIVE_COMPACT_TIMEOUT_MS + 1_000)
          timer.unref?.()
          if (abortSignal) {
            onAbort = () => reject(abortSignal.reason ?? new Error("Aborted"))
            if (abortSignal.aborted) onAbort()
            else abortSignal.addEventListener("abort", onAbort, { once: true })
          }
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort)
    }
  }
}

export interface NativeCompactOutcome {
  readonly compactedNative: boolean
  readonly summary?: string
  readonly unsupported?: boolean
}

type CompactTarget = Pick<CompactSessionOptions, "modelID" | "variant"> & { readonly owner?: string }
const skipped = { compactedNative: false } as const

/** The only command path. Its caller holds the same barrier as primary prompts,
 * /usage, reset and teardown. Never cancel a primary prompt to acquire it. */
async function executeNativeCompact(
  host: BridgeCompactionHost,
  s: BridgeSession,
  target: CompactTarget,
  generation: number,
  interrupt: number | undefined,
): Promise<NativeCompactOutcome> {
  let proc = s.proc
  let acpSessionId = s.acpSessionId
  const current = () => !host.isDisposed() && !s.resetLock && !s.activeTurn && !s.pendingDesyncReset &&
    !s.pendingCompactHandoff && !s.compaction?.foreign &&
    host.getSession(s.sessionID) === s && s.startGeneration === generation && s.interruptGeneration === interrupt &&
    s.proc === proc && s.acpSessionId === acpSessionId && (!acpSessionId || s.lostAcpSessionId !== acpSessionId)
  if (!current()) return skipped
  for (const pending of [s.nativeUsagePromise, s.settlingPrompt]) {
    if (pending && await awaitWithTimeout(pending, SETTLING_PROMPT_TIMEOUT_MS)) return skipped
  }
  const model = target.modelID ?? s.lastOpenCodeModelId
  if (model) {
    await host.loadPersistedCooldown()
    if (host.cooldownForModel(model)) return skipped
  }
  if (!current() || s.nativeUsagePromise || s.settlingPrompt) return skipped
  if (!proc || proc.isClosed || !acpSessionId) {
    const ensured = await host.ensureAcpSession(s)
    if (ensured.freshSession || ensured.acpSessionId !== (target.owner ?? acpSessionId)) return skipped
    ;({ proc, acpSessionId } = ensured)
  }
  if (!current() || proc.isClosed || !s.acpSessionHasDispatchedPrompt || s.pendingFreshHandoff ||
    s.hasPromptSinceLastCompact === false) return skipped
  const before = host.safeReadCheckpointStepBaseline(acpSessionId)
  const state = s.compaction ??= {}
  const link = state.link
  const finished = s.completedAcpTurn
  const advanced = before !== undefined && s.lastCheckpointStepIdx !== undefined && before > s.lastCheckpointStepIdx
  let summary: string | undefined
  let checkpoint = before
  // An automatic native checkpoint can land after the last usage sample but
  // before the deferred command. It satisfies the reset, not a new summary.
  if (!advanced) {
    if (!supportsCommand(host, s, "compact")) return { ...skipped, unsupported: true }
    try {
      if (target.modelID) {
        const desired = resolveAcpModelTarget(host.getCatalog(), target.modelID, target.variant)
        if (s.lastModelId !== host.resolveAppliedModelId(proc, desired)) {
          const applied = await host.applyAcpModelTarget(proc, acpSessionId, desired)
          if (!current() || proc.isClosed) return skipped
          s.lastModelId = applied
        }
      }
      s.compactingNative = true
      const response = await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }], {
        timeoutMs: NATIVE_COMPACT_TIMEOUT_MS,
      })
      if (!current() || proc.isClosed) return skipped
      if (response?.stopReason !== "end_turn") {
        state.outcome = response?.stopReason === "cancelled" ? "cancelled" : "failed"
        if (response?.stopReason !== "cancelled") s.lastNativeCompactFailedAt = Date.now()
        return skipped
      }
    } catch (err) {
      if (!current()) return skipped
      state.outcome = "failed"
      if ((err as { readonly acpTimeout?: unknown })?.acpTimeout && s.compactingNative && !proc.isClosed) {
        try { proc.cancel(acpSessionId) } catch {}
      }
      if (isAcpSessionNotFound(err)) host.markAcpSessionLost(s, { proc, acpSessionId, generation })
      else s.lastNativeCompactFailedAt = Date.now()
      return skipped
    } finally {
      s.compactingNative = false
    }
    checkpoint = host.safeReadCheckpointStepBaseline(acpSessionId)
    if (before !== undefined) {
      // A completed RPC can leave the same window. Keep its usage, instruction
      // baseline and fork point until we see a completed checkpoint.
      if (checkpoint === undefined || checkpoint <= before) {
        state.outcome = "unconfirmed"
        s.lastNativeCompactFailedAt = Date.now()
        return skipped
      }
      try { summary = host.readLatestCheckpointSummary?.(acpSessionId, before) } catch {}
    }
  }
  if (summary && checkpoint !== undefined && link && !link.native && state.link === link &&
    link.id === state.observedID && link.owner === acpSessionId && finished?.acpSessionId === acpSessionId &&
    finished.proc === proc && finished.generation === generation) {
    link.native = { step: checkpoint, hash: fingerprint(summary), reply: finished.checkpoint }
  }
  applyNativeCheckpoint(s, checkpoint, advanced ? "automatic" : before === undefined ? "unavailable" : "verified")
  await host.persistContextSyncState(s, acpSessionId)
  if (!current()) return skipped
  host.notifyChanged(s.sessionID)
  return { compactedNative: true, summary }
}

export async function runNativeCompact(
  host: BridgeCompactionHost,
  s: BridgeSession,
  options: CompactTarget & { readonly allowDuringForegroundTurn?: boolean } = {},
): Promise<NativeCompactOutcome> {
  if (host.isDisposed() || s.resetLock || s.activeTurn || s.startLock || s.deferHandoffStorage ||
    s.pendingCompactHandoff || s.pendingDesyncReset || s.compaction?.foreign ||
    (!options.allowDuringForegroundTurn && (s.foregroundTurnCount ?? 0) > 0)) return skipped
  if (s.compactingPromise) return s.compactingPromise
  const owner = options.owner ?? s.pendingNativeCompact
  s.pendingNativeCompact = false
  if (owner && s.acpSessionId && owner !== s.acpSessionId) return skipped
  if (s.hasPromptSinceLastCompact === false || (s.lastNativeCompactFailedAt !== undefined &&
    Date.now() - s.lastNativeCompactFailedAt < host.nativeCompactRetryCooldownMs)) return skipped

  const { startGeneration, interruptGeneration, acpSessionId, proc } = s
  const operation = Promise.resolve().then(() => {
    if (s.acpSessionId !== acpSessionId || s.proc !== proc) return skipped
    return executeNativeCompact(host, s, options, startGeneration, interruptGeneration)
  }).catch(() => skipped)
  s.compactingPromise = operation
  s.foregroundCount = (s.foregroundCount ?? 0) + 1
  try {
    return await operation
  } finally {
    s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
    if (s.compactingPromise === operation) s.compactingPromise = undefined
  }
}

/** Adoption can outlive this bridge. Retire the stale mapping now, without
 * disturbing the current prompt. Startup, teardown and reload all join this
 * write. With only a stored owner, the conditional removal itself decides
 * whether to start fresh; an unconditional reset could erase a newer owner. */
function requestHandoff(host: BridgeCompactionHost, s: BridgeSession, owner = s.acpSessionId): void {
  s.completedAcpTurn = undefined
  s.pendingNativeCompact = false
  if (s.compaction) s.compaction.foreign = false
  // A parked or still-resuming owner has no live session to close. Invalidate
  // only its ID, so a different mapping can be resumed after cleanup.
  if (owner && (!s.proc || s.proc.isClosed || !s.acpSessionId)) s.lostAcpSessionId = owner
  else s.pendingCompactHandoff = owner ?? true
  if (owner) s.lostStorageCleanup = host.runStorageRemove(s.sessionID, owner)
}

export function flushDeferredNativeCompact(host: BridgeCompactionHost, s: BridgeSession): void {
  if (!s.pendingNativeCompact || host.isSessionBusy(s) || !s.proc || s.proc.isClosed || !s.acpSessionId) return
  const { proc, acpSessionId, startGeneration } = s
  void runNativeCompact(host, s).then(({ unsupported }) => {
    if (unsupported && !host.isDisposed() && s.proc === proc && s.acpSessionId === acpSessionId &&
      s.startGeneration === startGeneration && !s.resetLock) requestHandoff(host, s, acpSessionId)
  })
}

/** Shared by the ended event and the next primary request (which can arrive
 * first). Use the installed message ID; the event ID and summary model belong
 * to different things. A cold resume observes old history without replaying it. */
export function observeCompaction(
  host: BridgeCompactionHost,
  s: BridgeSession,
  checkpoint: { readonly completed?: SessionMessage.CompactionCompleted },
  context?: readonly SessionMessage.Info[],
): void {
  if (host.isDisposed() || s.resetLock || host.getSession(s.sessionID) !== s) return
  const completed = checkpoint.completed
  if (!completed?.id) return
  const id = completed.id
  const state = s.compaction ??= {}
  if (id === state.observedID) {
    // The switch back can be published after the ended event. Reconsider
    // ownership once, without replaying the checkpoint's native command.
    if (state.foreign === undefined && context && latestContextActivity(context) === "foreign") requestHandoff(host, s)
    return
  }
  const prepared = state.prepared?.id === id ? state.prepared : undefined
  const activity = context && latestContextActivity(context)
  state.observedID = id
  state.link = undefined
  state.source = prepared?.hash && prepared.hash === fingerprint(completed.summary) ? prepared.source : undefined
  if (prepared) state.prepared = undefined
  if (prepared && s.acpSessionId && prepared.owner !== s.acpSessionId) return
  if (!prepared && !activity && !state.foreign) state.foreign = undefined
  if (s.acpSessionHasDispatchedPrompt && s.apiInstructionsVersion <= s.deliveredApiInstructionsVersion) {
    s.apiInstructionsVersion++
  }
  // Late receipts can refer to a checkpoint that predates an already
  // answered ACP request. That newer window does not need another reset.
  if (prepared?.action === "none" || (!prepared && activity === "acp")) return
  if (state.foreign || activity === "foreign" || prepared?.action === "handoff") {
    return requestHandoff(host, s, prepared?.owner)
  }
  const owner = prepared?.owner ?? s.acpSessionId
  if (!owner || s.lostAcpSessionId === owner ||
    (!prepared && (!s.hasPromptSinceLastCompact || !s.acpSessionHasDispatchedPrompt))) return
  const turn = s.activeTurn
  if (turn) {
    if (turn.acpSessionId !== owner || turn.acpGeneration !== s.startGeneration) return
    if (state.source === "local" && prepared?.hash && prepared.draft?.turn.deref() === turn && prepared.draft.unchanged()) {
      state.link = { owner, id, localHash: prepared.hash }
    }
    turn.suppressContextOverflowUsage = true
  }
  s.pendingNativeCompact = owner
  flushDeferredNativeCompact(host, s)
}

export async function handleCompactionEnded(
  host: BridgeCompactionHost,
  sessionID: string,
  summary: string,
  _model?: { readonly providerID?: string; readonly id?: string; readonly variant?: string },
): Promise<void> {
  const s = host.getSession(sessionID)
  if (!s || host.isDisposed()) return
  // Invalidate the instruction epoch even on hosts lacking session.context.
  if (s.acpSessionHasDispatchedPrompt) s.apiInstructionsVersion++
  const { startGeneration, acpSessionId, interruptGeneration } = s
  const observed = s.compaction?.observedID
  const context = await host.readSessionContext(sessionID)
  if (s.startGeneration !== startGeneration || s.acpSessionId !== acpSessionId ||
    s.interruptGeneration !== interruptGeneration || s.compaction?.observedID !== observed) return
  const completed = context?.findLast(m => m.type === "compaction")
  if (completed?.status !== "completed" || completed.summary !== summary) return
  observeCompaction(host, s, { completed }, context)
  await s.lostStorageCleanup
}

/** Only an idle, aligned foreground request can synchronously produce the
 * host's summary. During a live turn the host gets a portable checkpoint and
 * agy keeps working until an adopted checkpoint can be applied at turn stop. */
export async function compactSession(
  host: BridgeCompactionHost,
  sessionID: string,
  options: CompactSessionOptions,
): Promise<CompactSessionResult> {
  // An unavailable V2 window still uses V2 filtering: its serialized recent
  // transcript can contain tool results removed from the compaction draft.
  const fallbackFor = (context: readonly SessionMessage.Info[] = [], unsent?: ReadonlyMap<string, unknown>, native?: string) => ({
    ...skipped,
    summary: !options.fallbackSummary && !options.hasExistingResult && options.inputMessages
      ? buildLocalCompactionSummary(native ? options.inputMessages.slice(2) : options.inputMessages, undefined, unsent, context, native)
      : options.fallbackSummary,
  })
  if (!sessionID || host.isDisposed()) return fallbackFor()
  const existing = host.getSession(sessionID)
  const generation = existing?.startGeneration ?? 0
  const interrupt = existing?.interruptGeneration
  const owner = existing?.acpSessionId
  const previousRequest = existing?.compaction?.prepared?.id
  const busy = existing?.activeTurn || existing?.foregroundTurnCount
  const startedAt = Date.now()
  // Capture the mapping alongside the transcript. A warm resume can install
  // that same owner while session.context is in flight.
  const [context, stored] = await Promise.all([
    host.readSessionContext(sessionID), owner ?? host.runStorageGet(sessionID),
  ])
  // Only an explicit bridge call (no hook transcript) is intrinsically manual.
  const request = options.inputMessages && compactionRequest(context, options.inputMessages, startedAt)
  if (request === "background") {
    return options.hasExistingResult || options.adoptedSummary !== undefined
      ? fallbackFor() : { ...skipped, summary: "", abortedBackground: true }
  }
  if (host.isDisposed() || (!stored && !request)) return fallbackFor(context)
  const s = existing ?? host.getOrCreateSession(sessionID)
  const stale = () => {
    if (host.isDisposed() || host.getSession(sessionID) !== s) return true
    if (!s.resetLock && (s.acpSessionId === owner || s.acpSessionId === stored) &&
      s.startGeneration === generation && s.interruptGeneration === interrupt) return false
    // Retire the ID revealed after reset, replacing an abandoned predecessor
    // but never a new request prepared by the replacement while we waited.
    if (request && stored && (!s.compaction?.prepared || s.compaction.prepared.id === previousRequest)) {
      (s.compaction ??= {}).prepared = { id: request.id, owner: stored, action: "none" }
    }
    return true
  }
  if (stale()) return fallbackFor()
  const unsent = request && rememberCompactionInputs(s, context, options.inputMessages)
  const provided = options.hasExistingResult || options.adoptedSummary !== undefined || !!options.fallbackSummary
  const link = s.compaction?.link
  const reuse = !provided && request?.canCompact && link && link.owner === stored && options.inputMessages
    ? readDeferredSummary(host, link, context, options.inputMessages) : undefined
  const fallback = fallbackFor(context, unsent, reuse)
  const active = s.activeTurn
  if (active) {
    await snapshotRelays(host, s, active, context, options.inputMessages)
    if (stale()) return reuse ? fallbackFor(context, unsent) : fallback
  }
  if (!stored || (s.acpSessionId && !s.acpSessionHasDispatchedPrompt) || s.pendingFreshHandoff) return fallback
  const state = s.compaction ??= {}
  const accountedID = state.foreign === false ? state.observedID : undefined
  const foreign = state.foreign || (context?.length
    ? latestContextActivity(context, accountedID) === "foreign" : options.hasUnseenNonAcpHistory)
  const prepared = request && {
    id: request.id, owner: stored, hash: fingerprint(options.adoptedSummary ?? fallback.summary),
    source: (provided ? "external" : "local") as SummarySource,
  }
  if (foreign) {
    if (prepared) state.prepared = { ...prepared, action: "handoff" }
    return fallback
  }
  if (busy || active || s.startLock || s.foregroundTurnCount ||
    (options.inputMessages !== undefined && !request?.canCompact)) {
    if (prepared && request.canCompact) {
      const draft = active && !provided && !unsent?.size && context && options.inputMessages &&
        coversCompactionDraft(context, options.inputMessages)
        ? { turn: new WeakRef(active), unchanged: watchCompactionDraft(options.inputMessages) } : undefined
      state.prepared = { ...prepared, action: "compact", draft }
    }
    return { ...fallback, deferred: true }
  }
  if (prepared) state.prepared = { ...prepared, action: "none" }
  if (reuse && prepared && s.hasPromptSinceLastCompact === false && options.inputMessages?.length === 2) {
    state.prepared = { ...prepared, action: "none", source: "native", hash: fingerprint(reuse) }
    return { summary: reuse, compactedNative: false }
  }
  const outcome = await runNativeCompact(host, s, { modelID: options.modelID, variant: options.variant, owner: stored })
  const summary = outcome.summary ?? fallback.summary
  if (outcome.summary && !options.hasExistingResult && prepared && state.prepared?.id === prepared.id) {
    state.prepared = { ...state.prepared, source: "native", hash: fingerprint(outcome.summary) }
  }
  if (outcome.unsupported && prepared && state.prepared?.id === prepared.id && s.acpSessionId === stored) {
    state.prepared = { ...prepared, action: "handoff" }
  }
  return { summary, compactedNative: outcome.compactedNative }
}
