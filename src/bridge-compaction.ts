import {
  isAcpSessionNotFound,
  isAgyVersionAtLeast,
  MIN_AGY_NATIVE_COMPACT_VERSION,
  MIN_AGY_NATIVE_USAGE_VERSION,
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
import { ACP_PROVIDER_ID, hashCompactionSummary } from "./history-sanitizer.js"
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
  readonly snapshotDispatchedToolResultsFromContext: (
    s: BridgeSession,
    turn: ActiveTurn,
  ) => Promise<void>
  readonly runStorageGet: (sessionID: string) => Promise<string | undefined>
  readonly runStorageRemove: (sessionID: string) => Promise<void>
  readonly hasUnseenNonAcpContextHistory: (sessionID: string) => Promise<boolean | undefined>
  readonly softResetForHandoff: (
    sessionID: string,
    postReset?: { readonly pendingFreshHandoff?: boolean },
  ) => Promise<void>
}

type ProcCommandVersionProbe = AcpProcess & {
  readonly supportsNativeCompactVersion?: () => boolean
  readonly supportsNativeUsageVersion?: () => boolean
  readonly agentVersion?: string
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

export function canRunNativeCompact(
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
  const probe = proc as ProcCommandVersionProbe
  if (typeof probe.supportsNativeCompactVersion === "function") {
    return Boolean(probe.supportsNativeCompactVersion())
  }
  return typeof probe.agentVersion === "string" && isAgyVersionAtLeast(probe.agentVersion, MIN_AGY_NATIVE_COMPACT_VERSION)
}

export function canRunNativeUsage(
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
  const probe = proc as ProcCommandVersionProbe
  if (typeof probe.supportsNativeUsageVersion === "function") {
    return Boolean(probe.supportsNativeUsageVersion())
  }
  return typeof probe.agentVersion === "string" && isAgyVersionAtLeast(probe.agentVersion, MIN_AGY_NATIVE_USAGE_VERSION)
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
        proc.notifyCancel(acpSessionId)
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

export function isNativeCompactInFailureBackoff(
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

/**
 * Runs `agy acp`'s built-in `/compact` slash command against the live ACP
 * session (when supported by `agy >= 1.3.5` / advertised via
 * `available_commands_update`). Must only be called when `!s.activeTurn`.
 */
export async function runNativeCompact(
  host: BridgeCompactionHost,
  s: BridgeSession,
  options?: { readonly modelID?: string; readonly variant?: string },
): Promise<{
  readonly compactedNative: boolean
  readonly summary?: string
  readonly unsupported?: boolean
  readonly resetFresh?: boolean
}> {
  if (host.isDisposed() || s.resetLock || s.activeTurn) {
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
    for (const pendingOp of [s.nativeUsagePromise, s.settlingPrompt]) {
      if (pendingOp) await awaitWithTimeout(pendingOp, SETTLING_PROMPT_TIMEOUT_MS)
    }
    if (host.isDisposed() || s.resetLock || s.activeTurn) {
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

    const stepBaseline = host.safeReadCheckpointStepBaseline(acpSessionId)

    s.compactingNative = true
    try {
      await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }], {
        timeoutMs: NATIVE_COMPACT_TIMEOUT_MS,
      })
    } catch (err) {
      if ((err as { readonly acpTimeout?: unknown })?.acpTimeout && !proc.isClosed) {
        try {
          proc.notifyCancel(acpSessionId)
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

    if (host.isDisposed() || s.startGeneration !== compactGeneration || s.acpSessionId !== acpSessionId) {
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

/**
 * Handles OpenCode's `compaction` hook for Antigravity ACP sessions:
 * - Mid-turn: return a local summary without racing the live `session/prompt`.
 *   Only adoption of that summary schedules native compaction at turn stop.
 * - Idle (manual `/compact` or post-turn background compaction): invokes
 *   `agy acp`'s built-in `/compact` slash command when supported (`agy >= 1.3.5`
 *   or advertised via `available_commands_update`), falling back to a clean
 *   `softResetForHandoff` rotation on older `agy` versions so OpenCode never
 *   loops auto-compaction against an uncompacted underlying trajectory.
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

  // OpenCode invokes the same hook for speculative and committed compaction.
  // Snapshot relays before a checkpoint can flatten them, but keep reporting
  // occupancy until the summary actually lands (possibly many steps later).
  if (existing?.activeTurn) {
    // OpenCode commits the summary supplied by other hooks unchanged, so the
    // deferred native `/compact` must match that exact summary later.
    existing.unobservedCompactionSummaryFp = hashCompactionSummary(
      options.adoptedSummary ?? fallback,
    )
    existing.unobservedCompactionDeferred = true
    await host.snapshotDispatchedToolResultsFromContext(existing, existing.activeTurn)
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
  const ctxDiverged = await host.hasUnseenNonAcpContextHistory(sessionID)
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
