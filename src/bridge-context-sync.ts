import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { AcpProcess } from "./acp-client.js"
import {
  CODE_MODE_NATIVE_BACKGROUND_TASK_GUIDANCE,
  CODE_MODE_SUBAGENT_GUIDANCE,
  CONTEXT_SYNC_STORAGE_KEY_PREFIX,
  procSupportsSystemPromptAppend,
  type BridgeSession,
  type NativeForkSource,
  type PersistedContextSyncState,
  type RevertForkBaseline,
} from "./bridge-types.js"
import {
  filterCodeModeCatalog,
  fingerprintCodeModeCatalog,
  type CodeModeCatalogFingerprint,
} from "./codemode-catalog.js"
import {
  apiInstructionHashesEqual,
  hashApiInstructionEntries,
  normalizeApiInstructionEntries,
  renderApiInstructionsAppend,
  type ApiInstructionHashes,
} from "./host-instructions.js"

export interface BridgeContextSyncHost {
  readonly ctx: Plugin.Context
  readonly readCheckpointStepBaseline?: (acpSessionId: string) => number | undefined
}

export interface ContextLaunchBaselineInput {
  readonly appliedApiInstructions: ReadonlyMap<string, string> | undefined
  readonly appliedApiFromLiveList: boolean
  readonly observedApiVersion: number
  readonly effectiveCodeModeCatalog: string | undefined
}

export interface ContextSyncSnapshot {
  readonly baselineCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly deliveredCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly baselineApiHashes?: ApiInstructionHashes
  readonly deliveredApiHashes?: ApiInstructionHashes
  readonly deliveredApiFromLiveList?: boolean
  readonly deliveredApiInstructionsVersion: number
  readonly pendingLegacyContextRebaseline: boolean
  readonly pendingPostCompactionApiReminder: boolean
  readonly adoptUnrecordedCatalogBaseline?: boolean
  readonly adoptUnrecordedApiBaseline?: boolean
  readonly lastCheckpointStepIdx?: number
}

export function captureContextSyncSnapshot(s: BridgeSession): ContextSyncSnapshot {
  return {
    baselineCodeModeCatalog: s.baselineCodeModeCatalog,
    deliveredCodeModeCatalog: s.deliveredCodeModeCatalog,
    baselineApiHashes: s.baselineApiHashes,
    deliveredApiHashes: s.deliveredApiHashes,
    deliveredApiFromLiveList: s.deliveredApiFromLiveList,
    deliveredApiInstructionsVersion: s.deliveredApiInstructionsVersion,
    pendingLegacyContextRebaseline: s.pendingLegacyContextRebaseline === true,
    pendingPostCompactionApiReminder: s.pendingPostCompactionApiReminder === true,
    adoptUnrecordedCatalogBaseline: s.adoptUnrecordedCatalogBaseline,
    adoptUnrecordedApiBaseline: s.adoptUnrecordedApiBaseline,
    lastCheckpointStepIdx: s.lastCheckpointStepIdx,
  }
}

interface SessionInstructionsEndpoint {
  readonly instructions?: {
    readonly entry?: {
      readonly list?: (args: { readonly sessionID: unknown }) => Effect.Effect<unknown, unknown, never>
    }
  }
}

export function computeEffectiveCodeModeCatalog(
  codeModeEnabled: boolean,
  rawCodeModeCatalog: string | undefined,
  excludedNamespaces: ReadonlySet<string>,
): string | undefined {
  if (!codeModeEnabled || !rawCodeModeCatalog) return undefined
  const filtered = filterCodeModeCatalog(rawCodeModeCatalog, {
    excludedNamespaces,
    stripSessionMove: true,
  })
  return filtered || undefined
}

export function isApiInstructionsDirty(s: BridgeSession): boolean {
  return s.apiInstructionsVersion > s.deliveredApiInstructionsVersion
}

export function hasLiveApiInstructionsEndpoint(ctx: Plugin.Context): boolean {
  const session = ctx.session as unknown as SessionInstructionsEndpoint | undefined
  return typeof session?.instructions?.entry?.list === "function"
}

export async function fetchLiveApiInstructions(
  ctx: Plugin.Context,
  s: BridgeSession,
): Promise<ReadonlyMap<string, string> | undefined> {
  const session = ctx.session as unknown as SessionInstructionsEndpoint | undefined
  const listFn = session?.instructions?.entry?.list
  if (typeof listFn !== "function") return undefined
  try {
    const res = await Effect.runPromise(listFn({ sessionID: s.sessionID }))
    const rawEntries = Array.isArray(res)
      ? res
      : res && typeof res === "object" && Array.isArray((res as { readonly data?: unknown }).data)
        ? (res as { readonly data: unknown[] }).data
        : undefined
    if (!rawEntries) return undefined
    return normalizeApiInstructionEntries(rawEntries)
  } catch {
    return undefined
  }
}

export async function resolveCurrentApiInstructions(
  ctx: Plugin.Context,
  s: BridgeSession,
): Promise<{ readonly entries: ReadonlyMap<string, string>; readonly fromLiveList: boolean }> {
  if (!s.codeModeEnabled) return { entries: new Map(), fromLiveList: false }
  const live = await fetchLiveApiInstructions(ctx, s)
  if (live !== undefined) return { entries: live, fromLiveList: true }
  return {
    entries: s.contextSnapshot?.initialApiInstructions ?? new Map(),
    fromLiveList: false,
  }
}

/**
 * Pre-warmed 0-turn ACP sessions are created before Turn 1's `context` hook
 * delivers `api/*` entries (or before an `entry.put` lands prior to Turn 1).
 * Refreshing a 0-turn session in-place ensures Turn 1 receives the full
 * `api/*` block via `_meta.antigravity.systemPrompt.append` without ever
 * tearing down an active multi-turn session.
 */
export function needsWarmZeroTurnApiRefresh(s: BridgeSession): boolean {
  if (!s.codeModeEnabled) return false
  if (s.acpSessionHasDispatchedPrompt) return false
  if (!procSupportsSystemPromptAppend(s.proc)) return false
  if (isApiInstructionsDirty(s)) return true
  if (s.deliveredApiFromLiveList) return false
  const snapApi = s.contextSnapshot?.initialApiInstructions
  if (!snapApi || snapApi.size === 0) return false
  return !apiInstructionHashesEqual(hashApiInstructionEntries(snapApi), s.deliveredApiHashes)
}

export function systemPromptAppendForSession(
  s: BridgeSession,
  proc: AcpProcess,
  apiInstructions?: ReadonlyMap<string, string>,
): string | undefined {
  if (!s.codeModeEnabled) return undefined
  if (!procSupportsSystemPromptAppend(proc)) return undefined
  const parts: string[] = []
  // Place host `api/*` context instructions before the Code Mode catalog so
  // high-priority host guidance is not buried behind a large tool catalog.
  const apiText = renderApiInstructionsAppend(
    apiInstructions ?? s.contextSnapshot?.initialApiInstructions,
  )
  if (apiText) parts.push(apiText)
  const catalog = s.contextSnapshot?.effectiveCodeModeCatalog
  if (catalog) parts.push(catalog)
  if (s.contextSnapshot?.mcpDescriptors.some((d) => d.name === "subagent")) {
    parts.push(CODE_MODE_SUBAGENT_GUIDANCE)
  }
  const hasHostTools = (s.contextSnapshot?.mcpDescriptors.length ?? 0) > 0
  if (apiText || catalog || hasHostTools) {
    parts.push(CODE_MODE_NATIVE_BACKGROUND_TASK_GUIDANCE)
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined
}

export function safeReadCheckpointStepBaseline(
  readCheckpointStepBaseline: ((acpSessionId: string) => number | undefined) | undefined,
  acpSessionId: string | undefined,
): number | undefined {
  if (!acpSessionId || !readCheckpointStepBaseline) return undefined
  try {
    const idx = readCheckpointStepBaseline(acpSessionId)
    return typeof idx === "number" && Number.isInteger(idx) && idx >= -1 ? idx : undefined
  } catch {
    return undefined
  }
}

function parseApiInstructionHashes(raw: unknown): ApiInstructionHashes | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === "string" && key.length > 0 && typeof value === "string" && value.length > 0) {
      out[key] = value
    }
  }
  return out
}

function parseCodeModeCatalogFingerprint(raw: unknown): CodeModeCatalogFingerprint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const rec = raw as {
    readonly hash?: unknown
    readonly preambleHash?: unknown
    readonly namespaces?: unknown
  }
  if (typeof rec.hash !== "string" || !rec.hash) return undefined
  const preambleHash =
    typeof rec.preambleHash === "string" && rec.preambleHash.length > 0
      ? rec.preambleHash
      : undefined
  const namespaces: Record<string, { readonly name: string; readonly hash: string }> = {}
  if (rec.namespaces && typeof rec.namespaces === "object" && !Array.isArray(rec.namespaces)) {
    for (const [key, entry] of Object.entries(rec.namespaces as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const ns = entry as { readonly name?: unknown; readonly hash?: unknown }
      if (typeof ns.name === "string" && ns.name && typeof ns.hash === "string" && ns.hash) {
        namespaces[key] = { name: ns.name, hash: ns.hash }
      }
    }
  }
  return {
    hash: rec.hash,
    ...(preambleHash !== undefined ? { preambleHash } : {}),
    namespaces,
  }
}

function hasPersistableContextSyncState(s: BridgeSession): boolean {
  return (
    s.baselineApiHashes !== undefined ||
    s.baselineCodeModeCatalog !== undefined ||
    s.deliveredApiHashes !== undefined ||
    s.deliveredCodeModeCatalog !== undefined ||
    s.pendingLegacyContextRebaseline === true ||
    s.pendingPostCompactionApiReminder === true ||
    s.lastCheckpointStepIdx !== undefined
  )
}

function contextSyncState(s: BridgeSession, acpSessionId: string): PersistedContextSyncState {
  return {
    version: 2,
    acpSessionId,
    ...(s.baselineApiHashes !== undefined ? { baselineApiHashes: s.baselineApiHashes } : {}),
    ...(s.baselineCodeModeCatalog !== undefined
      ? { baselineCodeModeCatalog: s.baselineCodeModeCatalog }
      : {}),
    ...(s.deliveredApiHashes !== undefined ? { deliveredApiHashes: s.deliveredApiHashes } : {}),
    ...(s.deliveredCodeModeCatalog !== undefined
      ? { deliveredCodeModeCatalog: s.deliveredCodeModeCatalog }
      : {}),
    ...(s.pendingLegacyContextRebaseline === true
      ? { pendingLegacyContextRebaseline: true }
      : {}),
    ...(s.pendingPostCompactionApiReminder === true
      ? { pendingPostCompactionApiReminder: true }
      : {}),
    ...(s.lastCheckpointStepIdx !== undefined
      ? { lastCheckpointStepIdx: s.lastCheckpointStepIdx }
      : {}),
  }
}

export async function readPersistedContextSyncState(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<PersistedContextSyncState | undefined> {
  try {
    const raw = await Effect.runPromise(
      ctx.storage.get(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${sessionID}`),
    )
    if (typeof raw !== "string" || !raw) return undefined
    const parsed = JSON.parse(raw) as Partial<PersistedContextSyncState> | null
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 2 ||
      typeof parsed.acpSessionId !== "string" ||
      !parsed.acpSessionId
    ) {
      return undefined
    }
    const baselineApiHashes = parseApiInstructionHashes(parsed.baselineApiHashes)
    const baselineCodeModeCatalog = parseCodeModeCatalogFingerprint(
      parsed.baselineCodeModeCatalog,
    )
    const deliveredApiHashes = parseApiInstructionHashes(parsed.deliveredApiHashes)
    const deliveredCodeModeCatalog = parseCodeModeCatalogFingerprint(
      parsed.deliveredCodeModeCatalog,
    )
    const lastCheckpointStepIdx =
      typeof parsed.lastCheckpointStepIdx === "number" &&
      Number.isInteger(parsed.lastCheckpointStepIdx) &&
      parsed.lastCheckpointStepIdx >= -1
        ? parsed.lastCheckpointStepIdx
        : undefined
    return {
      version: 2,
      acpSessionId: parsed.acpSessionId,
      ...(baselineApiHashes !== undefined ? { baselineApiHashes } : {}),
      ...(baselineCodeModeCatalog !== undefined ? { baselineCodeModeCatalog } : {}),
      ...(deliveredApiHashes !== undefined ? { deliveredApiHashes } : {}),
      ...(deliveredCodeModeCatalog !== undefined ? { deliveredCodeModeCatalog } : {}),
      ...(parsed.pendingLegacyContextRebaseline === true
        ? { pendingLegacyContextRebaseline: true }
        : {}),
      ...(parsed.pendingPostCompactionApiReminder === true
        ? { pendingPostCompactionApiReminder: true }
        : {}),
      ...(lastCheckpointStepIdx !== undefined ? { lastCheckpointStepIdx } : {}),
    }
  } catch {
    return undefined
  }
}

export function persistContextSyncState(
  ctx: Plugin.Context,
  s: BridgeSession,
  acpSessionId = s.acpSessionId,
  opts?: { readonly allowClear?: boolean },
): Promise<void> {
  if (!acpSessionId) return Promise.resolve()
  const persistable = hasPersistableContextSyncState(s)
  if (!persistable && !opts?.allowClear) return Promise.resolve()
  const writeGeneration = s.startGeneration
  const payload = persistable ? JSON.stringify(contextSyncState(s, acpSessionId)) : undefined
  const write = (s.contextSyncWrite ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (
        s.resetLock ||
        s.startGeneration !== writeGeneration ||
        (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)
      ) {
        return
      }
      try {
        if (payload !== undefined) {
          await Effect.runPromise(
            ctx.storage.set(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${s.sessionID}`, payload),
          )
        } else {
          await Effect.runPromise(
            ctx.storage.remove(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${s.sessionID}`),
          )
        }
      } catch {}
    })
  s.contextSyncWrite = write
  void write.then(() => {
    if (s.contextSyncWrite === write) s.contextSyncWrite = undefined
  })
  return write
}

export function clearContextSyncState(
  s: BridgeSession,
  opts?: { readonly preservePendingLegacy?: boolean },
): void {
  s.baselineApiHashes = undefined
  s.baselineCodeModeCatalog = undefined
  s.deliveredApiHashes = undefined
  s.deliveredCodeModeCatalog = undefined
  s.deliveredApiFromLiveList = undefined
  s.deliveredApiInstructionsVersion = 0
  s.adoptUnrecordedCatalogBaseline = undefined
  s.adoptUnrecordedApiBaseline = undefined
  s.lastCheckpointStepIdx = undefined
  if (!opts?.preservePendingLegacy) {
    s.pendingLegacyContextRebaseline = undefined
    s.pendingPostCompactionApiReminder = undefined
  }
}

export function installFreshContextBaseline(
  host: BridgeContextSyncHost,
  s: BridgeSession,
  launch: ContextLaunchBaselineInput,
  acpSessionId: string,
  opts?: { readonly freshSession?: boolean },
): void {
  const apiHashes =
    s.codeModeEnabled && s.systemPromptAppendSupported
      ? hashApiInstructionEntries(launch.appliedApiInstructions)
      : undefined
  const catalogFp = s.codeModeEnabled
    ? fingerprintCodeModeCatalog(launch.effectiveCodeModeCatalog)
    : undefined
  s.baselineApiHashes = apiHashes
  s.baselineCodeModeCatalog = catalogFp
  s.deliveredApiHashes = apiHashes ? { ...apiHashes } : undefined
  s.deliveredCodeModeCatalog = catalogFp
  s.deliveredApiFromLiveList = launch.appliedApiFromLiveList
  s.deliveredApiInstructionsVersion = launch.observedApiVersion
  s.pendingLegacyContextRebaseline = false
  s.pendingPostCompactionApiReminder = false
  s.adoptUnrecordedCatalogBaseline = undefined
  s.adoptUnrecordedApiBaseline = undefined
  const checkpointIdx = safeReadCheckpointStepBaseline(host.readCheckpointStepBaseline, acpSessionId)
  // Brand-new `session/new` trajectories have no SQLite DB file yet, so `-1`
  // is the exact initial checkpoint watermark (avoiding missed first-turn
  // internal auto-compactions). Forked sessions keep `undefined` until the
  // copied DB is readable so they never falsely treat inherited checkpoints
  // as newly triggered.
  s.lastCheckpointStepIdx = checkpointIdx ?? (opts?.freshSession ? -1 : undefined)
}

/**
 * Initializes context-sync state for a native `session/fork` trajectory.
 * `agy` copies the source trajectory's immutable `S0` (`trajectory_metadata_blob`)
 * rather than replacing it with the fork request's `systemPrompt.append`, so
 * `baseline*` must track the source's true `S0` (or remain `undefined` when
 * unknown so future compactions conservatively re-baseline).
 */
function installForkedContextBaseline(
  host: BridgeContextSyncHost,
  s: BridgeSession,
  launch: ContextLaunchBaselineInput,
  acpSessionId: string,
  forkSource?: NativeForkSource,
): void {
  s.lastCheckpointStepIdx = safeReadCheckpointStepBaseline(host.readCheckpointStepBaseline, acpSessionId)
  if (!s.codeModeEnabled) {
    s.baselineApiHashes = undefined
    s.baselineCodeModeCatalog = undefined
    s.deliveredApiHashes = undefined
    s.deliveredCodeModeCatalog = undefined
    s.deliveredApiFromLiveList = false
    s.deliveredApiInstructionsVersion = 0
    s.pendingLegacyContextRebaseline = false
    s.pendingPostCompactionApiReminder = false
    s.adoptUnrecordedCatalogBaseline = undefined
    s.adoptUnrecordedApiBaseline = undefined
    return
  }

  const baselineApi =
    s.systemPromptAppendSupported && forkSource?.baselineApiHashes !== undefined
      ? { ...forkSource.baselineApiHashes }
      : undefined
  const baselineCatalog = forkSource?.baselineCodeModeCatalog
  s.baselineApiHashes = baselineApi
  s.baselineCodeModeCatalog = baselineCatalog
  s.pendingLegacyContextRebaseline = false
  s.pendingPostCompactionApiReminder = false
  s.adoptUnrecordedCatalogBaseline = undefined
  s.adoptUnrecordedApiBaseline = undefined

  if (baselineApi !== undefined || baselineCatalog !== undefined) {
    if (forkSource?.isHeadFork) {
      s.deliveredApiHashes =
        s.systemPromptAppendSupported && forkSource.deliveredApiHashes !== undefined
          ? { ...forkSource.deliveredApiHashes }
          : baselineApi
            ? { ...baselineApi }
            : undefined
      s.deliveredCodeModeCatalog = forkSource.deliveredCodeModeCatalog ?? baselineCatalog
    } else {
      s.deliveredApiHashes = baselineApi ? { ...baselineApi } : undefined
      s.deliveredCodeModeCatalog = baselineCatalog
    }
    s.deliveredApiFromLiveList = false
    s.deliveredApiInstructionsVersion = 0
    s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
    return
  }

  const catalogFp = fingerprintCodeModeCatalog(launch.effectiveCodeModeCatalog)
  s.deliveredCodeModeCatalog = catalogFp
  s.adoptUnrecordedCatalogBaseline = catalogFp === undefined ? true : undefined
  const liveListEndpoint = hasLiveApiInstructionsEndpoint(host.ctx)
  const hasApiBaseline =
    s.systemPromptAppendSupported &&
    (launch.appliedApiFromLiveList || (!liveListEndpoint && s.contextSnapshot !== undefined))
  s.deliveredApiHashes = hasApiBaseline
    ? hashApiInstructionEntries(launch.appliedApiInstructions)
    : undefined
  s.adoptUnrecordedApiBaseline =
    s.systemPromptAppendSupported && !hasApiBaseline ? true : undefined
  s.deliveredApiFromLiveList = launch.appliedApiFromLiveList
  s.deliveredApiInstructionsVersion = launch.observedApiVersion
  if (s.systemPromptAppendSupported && liveListEndpoint && !launch.appliedApiFromLiveList) {
    s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
  }
}

/**
 * Mirrors what `agy` actually keeps vs drops across a compaction checkpoint
 * (`runNativeCompact` or `agy`'s internal auto-compaction):
 * - `agy` retains the immutable `S0` `systemPrompt.append` in
 *   `trajectory_metadata_blob`, but drops/summarizes pre-checkpoint
 *   `<USER_REQUEST>` delta messages.
 * - When `S0` (`baseline*`) is known, revert `D_cur` (`delivered*`) back to
 *   `S0` so the next prompt sends ONLY `diff(S0, Live)` (zero duplication of
 *   unchanged entries, exact restoration of modified/added entries, and
 *   explicit invalidation of removed entries).
 * - Only when a legacy session has no recorded `S0` baseline do we fall back
 *   to a one-time conservative refresh (`pendingLegacyContextRebaseline`).
 */
function revertDeliveredContextToBaseline(
  s: BridgeSession,
  checkpointStepIdx?: number,
): void {
  if (checkpointStepIdx !== undefined) {
    s.lastCheckpointStepIdx = checkpointStepIdx
  }
  if (!s.codeModeEnabled) return
  if (s.baselineApiHashes !== undefined || s.baselineCodeModeCatalog !== undefined) {
    s.deliveredApiHashes = s.baselineApiHashes ? { ...s.baselineApiHashes } : undefined
    s.deliveredCodeModeCatalog = s.baselineCodeModeCatalog
    s.deliveredApiFromLiveList = false
    s.deliveredApiInstructionsVersion = 0
    s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
    s.pendingLegacyContextRebaseline = false
    s.pendingPostCompactionApiReminder =
      s.baselineApiHashes !== undefined && Object.keys(s.baselineApiHashes).length > 0
    s.adoptUnrecordedCatalogBaseline = undefined
    s.adoptUnrecordedApiBaseline = undefined
    return
  }
  if (s.acpSessionHasDispatchedPrompt) {
    const alreadyPending =
      s.pendingLegacyContextRebaseline === true &&
      s.deliveredApiHashes === undefined &&
      s.deliveredCodeModeCatalog === undefined
    s.deliveredApiHashes = undefined
    s.deliveredCodeModeCatalog = undefined
    s.deliveredApiFromLiveList = false
    s.deliveredApiInstructionsVersion = 0
    s.pendingLegacyContextRebaseline = true
    s.pendingPostCompactionApiReminder = false
    s.adoptUnrecordedCatalogBaseline = undefined
    s.adoptUnrecordedApiBaseline = undefined
    if (!alreadyPending) s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
  }
}

/** An automatically installed window and an explicit /compact satisfy the
 * same pending reset. A live prompt can keep producing new work afterwards. */
export function applyNativeCheckpoint(s: BridgeSession, step: number | undefined, outcome: "automatic" | "verified" | "unavailable") {
  const state = s.compaction ??= {}
  state.outcome = outcome
  if (step === undefined || state.link?.native?.step !== step) state.link = undefined
  s.lastNativeCompactFailedAt = undefined
  s.pendingNativeCompact = false
  if (s.activeTurn) {
    if (s.activeTurn.suppressContextOverflowUsage && !state.foreign) s.pendingCompactHandoff = false
    s.activeTurn.suppressContextOverflowUsage = false
  } else {
    s.hasPromptSinceLastCompact = false
    s.completedAcpTurn = undefined
    if (outcome !== "unavailable") s.contextUsage = undefined
  }
  revertDeliveredContextToBaseline(s, step)
}

/**
 * Reconciles `s.lastCheckpointStepIdx` against `agy`'s live `step_type = 23`
 * checkpoint watermark. Returns `true` when context-sync state changed and
 * should be persisted.
 */
export function syncCheckpointAdvancement(
  host: BridgeContextSyncHost,
  s: BridgeSession,
  acpSessionId: string,
): boolean {
  const liveCheckpointIdx = safeReadCheckpointStepBaseline(host.readCheckpointStepBaseline, acpSessionId)
  if (liveCheckpointIdx === undefined) return false
  if (s.lastCheckpointStepIdx !== undefined && liveCheckpointIdx > s.lastCheckpointStepIdx) {
    applyNativeCheckpoint(s, liveCheckpointIdx, "automatic")
    return true
  }
  if (s.lastCheckpointStepIdx === undefined) {
    s.lastCheckpointStepIdx = liveCheckpointIdx
    return true
  }
  return false
}

/**
 * Restores or initializes dual-baseline (`S0`/`D_cur`) context-sync state when
 * an ACP session is installed in `ensureAcpSession`. Returns `true` when the
 * updated context-sync state should be persisted to storage.
 */
export function applyInstalledContextSyncState(
  host: BridgeContextSyncHost,
  s: BridgeSession,
  params: {
    readonly acpSessionId: string
    readonly resumedExisting: boolean
    readonly forked: boolean
    readonly freshSession: boolean
    readonly prevAcpSid: string | undefined
    readonly previous: ContextSyncSnapshot
    readonly persistedContextSync: PersistedContextSyncState | undefined
    readonly launch: ContextLaunchBaselineInput
    readonly forkSource?: NativeForkSource
  },
): boolean {
  const {
    acpSessionId,
    resumedExisting,
    forked,
    freshSession,
    prevAcpSid,
    previous,
    persistedContextSync,
    launch,
    forkSource,
  } = params

  // On resume, `agy` keeps the persisted `S0` `systemPrompt.append` from
  // `session/new` across both `/compact` and `session/resume`. Restore
  // both `S0` (`baseline*`) and `D_cur` (`delivered*`) so normal turns
  // send only `diff(D_cur, Live)` and post-compaction turns send only
  // `diff(S0, Live)` — without false drift when resuming before a
  // `context` hook has delivered `contextSnapshot`.
  if (resumedExisting && prevAcpSid !== undefined && prevAcpSid === acpSessionId) {
    let shouldPersistContextSync = false
    s.baselineCodeModeCatalog = previous.baselineCodeModeCatalog
    s.deliveredCodeModeCatalog = previous.deliveredCodeModeCatalog
    s.baselineApiHashes = previous.baselineApiHashes
    s.deliveredApiHashes = previous.deliveredApiHashes
    s.deliveredApiFromLiveList = previous.deliveredApiFromLiveList
    s.deliveredApiInstructionsVersion = previous.deliveredApiInstructionsVersion
    s.pendingLegacyContextRebaseline = previous.pendingLegacyContextRebaseline
    s.pendingPostCompactionApiReminder = previous.pendingPostCompactionApiReminder
    s.adoptUnrecordedCatalogBaseline = previous.adoptUnrecordedCatalogBaseline
    s.adoptUnrecordedApiBaseline = previous.adoptUnrecordedApiBaseline
    s.lastCheckpointStepIdx = previous.lastCheckpointStepIdx
    if (syncCheckpointAdvancement(host, s, acpSessionId)) {
      shouldPersistContextSync = true
    }
    if (s.codeModeEnabled && s.systemPromptAppendSupported) {
      const liveListEndpoint = hasLiveApiInstructionsEndpoint(host.ctx)
      const shouldRetryLiveList = liveListEndpoint && !launch.appliedApiFromLiveList
      const canCompareApi =
        launch.appliedApiFromLiveList || (!liveListEndpoint && s.contextSnapshot !== undefined)
      if (
        (shouldRetryLiveList ||
          (canCompareApi &&
            !apiInstructionHashesEqual(
              previous.deliveredApiHashes,
              hashApiInstructionEntries(launch.appliedApiInstructions),
            ))) &&
        s.apiInstructionsVersion <= previous.deliveredApiInstructionsVersion
      ) {
        s.apiInstructionsVersion = previous.deliveredApiInstructionsVersion + 1
      }
    }
    return shouldPersistContextSync
  }

  if (resumedExisting) {
    const persisted =
      persistedContextSync?.acpSessionId === acpSessionId ? persistedContextSync : undefined
    if (persisted) {
      s.baselineApiHashes = persisted.baselineApiHashes
      s.baselineCodeModeCatalog = persisted.baselineCodeModeCatalog
      s.deliveredApiHashes = persisted.deliveredApiHashes
      s.deliveredCodeModeCatalog = persisted.deliveredCodeModeCatalog
      s.pendingLegacyContextRebaseline =
        previous.pendingLegacyContextRebaseline || persisted.pendingLegacyContextRebaseline === true
      s.pendingPostCompactionApiReminder =
        previous.pendingPostCompactionApiReminder ||
        persisted.pendingPostCompactionApiReminder === true
      s.adoptUnrecordedCatalogBaseline = undefined
      s.adoptUnrecordedApiBaseline = undefined
      s.lastCheckpointStepIdx = persisted.lastCheckpointStepIdx
      s.deliveredApiFromLiveList = false
      s.deliveredApiInstructionsVersion = 0
      // Re-check live `entry.list` once on the next prompt to pick up
      // any per-key drift that happened while the plugin was unloaded.
      s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
      return syncCheckpointAdvancement(host, s, acpSessionId)
    }

    // Legacy pre-v2 session without a recorded `S0` baseline: assume
    // `agy` already holds its original append and avoid re-sending a
    // full copy unless a compaction already marked legacy rebaseline.
    s.baselineApiHashes = undefined
    s.baselineCodeModeCatalog = undefined
    s.lastCheckpointStepIdx = safeReadCheckpointStepBaseline(
      host.readCheckpointStepBaseline,
      acpSessionId,
    )
    if (previous.pendingLegacyContextRebaseline) {
      s.deliveredApiHashes = undefined
      s.deliveredCodeModeCatalog = undefined
      s.deliveredApiFromLiveList = false
      s.deliveredApiInstructionsVersion = 0
      s.pendingLegacyContextRebaseline = true
      s.adoptUnrecordedCatalogBaseline = undefined
      s.adoptUnrecordedApiBaseline = undefined
      s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
    } else {
      const catalogFp = s.codeModeEnabled
        ? fingerprintCodeModeCatalog(launch.effectiveCodeModeCatalog)
        : undefined
      s.deliveredCodeModeCatalog = catalogFp
      s.adoptUnrecordedCatalogBaseline =
        s.codeModeEnabled && catalogFp === undefined ? true : undefined
      const liveListEndpoint = hasLiveApiInstructionsEndpoint(host.ctx)
      const hasApiBaseline =
        s.codeModeEnabled &&
        s.systemPromptAppendSupported &&
        (launch.appliedApiFromLiveList || (!liveListEndpoint && s.contextSnapshot !== undefined))
      s.deliveredApiHashes = hasApiBaseline
        ? hashApiInstructionEntries(launch.appliedApiInstructions)
        : undefined
      s.adoptUnrecordedApiBaseline =
        s.codeModeEnabled && s.systemPromptAppendSupported && !hasApiBaseline
          ? true
          : undefined
      s.deliveredApiFromLiveList = launch.appliedApiFromLiveList
      s.deliveredApiInstructionsVersion = launch.observedApiVersion
      if (
        s.codeModeEnabled &&
        s.systemPromptAppendSupported &&
        liveListEndpoint &&
        !launch.appliedApiFromLiveList
      ) {
        s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
      }
      s.pendingLegacyContextRebaseline = false
    }
    return true
  }

  if (forked) {
    installForkedContextBaseline(host, s, launch, acpSessionId, forkSource)
    return true
  }

  installFreshContextBaseline(host, s, launch, acpSessionId, { freshSession })
  return true
}

export async function snapshotRevertForkBaseline(
  ctx: Plugin.Context,
  runStorageGet: (sessionID: string) => Promise<string | undefined>,
  sessionID: string,
  existing?: BridgeSession,
): Promise<{ readonly storedId?: string; readonly baseline?: RevertForkBaseline }> {
  if (existing?.acpSessionId) {
    const hasBaseline =
      existing.baselineApiHashes !== undefined || existing.baselineCodeModeCatalog !== undefined
    return {
      storedId: existing.acpSessionId,
      baseline: hasBaseline
        ? {
            acpSessionId: existing.acpSessionId,
            ...(existing.baselineApiHashes !== undefined
              ? { baselineApiHashes: { ...existing.baselineApiHashes } }
              : {}),
            ...(existing.baselineCodeModeCatalog !== undefined
              ? { baselineCodeModeCatalog: existing.baselineCodeModeCatalog }
              : {}),
          }
        : undefined,
    }
  }
  const storedId = await runStorageGet(sessionID)
  if (!storedId) return {}
  const persistedSync = await readPersistedContextSyncState(ctx, sessionID)
  const hasBaseline =
    persistedSync?.acpSessionId === storedId &&
    (persistedSync.baselineApiHashes !== undefined ||
      persistedSync.baselineCodeModeCatalog !== undefined)
  return {
    storedId,
    baseline: hasBaseline
      ? {
          acpSessionId: storedId,
          ...(persistedSync.baselineApiHashes !== undefined
            ? { baselineApiHashes: persistedSync.baselineApiHashes }
            : {}),
          ...(persistedSync.baselineCodeModeCatalog !== undefined
            ? { baselineCodeModeCatalog: persistedSync.baselineCodeModeCatalog }
            : {}),
        }
      : undefined,
  }
}
