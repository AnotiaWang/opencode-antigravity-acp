import type {
  JSONObject,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import type { Agent } from "@opencode/schema/agent"
import type { Form } from "@opencode/schema/form"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  MIN_AGY_FORK_POINT_VERSION,
  MIN_AGY_RESUME_CWD_VERSION,
  buildModelCatalog,
  discoverAcpModels,
  extractAcpAutoReview,
  extractAcpPlanTier,
  isAcpSessionNotFound,
  isAgyVersionAtLeast,
  resolveAcpModelTarget,
  sanitizeAcpAutoReviewDisplay,
  sanitizeApprovalDisplayText,
  selectAcpAllowOption,
  supportsAcpNativeSteer,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpMcpServer,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import { AcpSessionLeaseManager } from "./acp-session-lease.js"
import { acpEditDiffs } from "./acp-edit-diff.js"
import type { AgyMcpServerDescriptor } from "./agy-mcp-discovery.js"
import {
  AgySubagentProgressWatcher,
  formatSubagentProgressLine,
  getAgyTranscriptEndOffset,
} from "./agy-subagent-transcript.js"
import {
  readAgyCheckpointStepBaseline,
  readAgyLatestCheckpointSummary,
  readAgyLatestContextUsage,
  readAgyToolStep,
  readAgyUsageBaselineMaxIdx,
  readAgyUsageDeltaWithCursor,
  type AgyUsageDeltaWithCursor,
  type DecodedGenMetadataUsage,
} from "./agy-usage-db.js"
import {
  clearNativeCompactState,
  compactSession as runCompactSession,
  extractAvailableCommandNames,
  flushDeferredNativeCompact,
  formatContextDiagnostics,
  handleCompactionEnded as runHandleCompactionEnded,
  latestContextActivity,
  latestForeignContextId,
  observeCompaction,
  queryNativeUsage as runQueryNativeUsage,
  recordProcAvailableCompact,
  runNativeCompact,
  waitForCompactingBarrier,
  type BridgeCompactionHost,
} from "./bridge-compaction.js"
import { readDeferredSummary } from "./checkpoint-reuse.js"
import {
  applyInstalledContextSyncState,
  captureContextSyncSnapshot,
  clearContextSyncState,
  fetchLiveApiInstructions,
  hasLiveApiInstructionsEndpoint,
  installFreshContextBaseline,
  isApiInstructionsDirty,
  needsWarmZeroTurnApiRefresh,
  persistContextSyncState,
  readPersistedContextSyncState,
  resolveCurrentApiInstructions,
  safeReadCheckpointStepBaseline,
  snapshotRevertForkBaseline,
  syncCheckpointAdvancement,
  systemPromptAppendForSession,
  type BridgeContextSyncHost,
} from "./bridge-context-sync.js"
import {
  createCooldownStream,
  createDisposedStream,
  createImmediateTextStream,
  runIsolatedGenerateStream,
  type BridgeIsolatedGenerateHost,
} from "./bridge-isolated-generate.js"
import {
  acpToolsSignatureForSession,
  applyContextSnapshotUpdate,
  buildMcpServersForSession,
  canSoftAcceptAcpToolDrift,
  enrichMcpToolDescription,
  ensureFreshDescriptors,
  hasActiveHttpPassthrough,
  isOcRelayToolCall,
  liveCodeModeCatalogForSession,
  loadPersistedPassthroughMcps as runLoadPersistedPassthroughMcps,
  persistPassthroughMcps,
  resolveEffectivePassthroughMcps,
  shouldMountOcRelay,
  syncHttpProxyTargets,
  type BridgeMcpPassthroughHost,
} from "./bridge-mcp-passthrough.js"
import {
  ACP_STREAM_META,
  API_ERROR_TOOL_FALLBACK,
  BACKGROUND_TEXT_IDLE_FLUSH_MS,
  CODE_MODE_SUBAGENT_GUIDANCE,
  COOLDOWN_BUCKETS,
  COOLDOWN_STORAGE_KEY,
  CONTEXT_SYNC_STORAGE_KEY_PREFIX,
  FORK_STORAGE_KEY_PREFIX,
  MAX_IDLE_WARMED_SESSIONS,
  MODEL_CATALOG_STORAGE_KEY,
  MODEL_CATALOG_TTL_MS,
  NATIVE_COMPACT_RETRY_COOLDOWN_MS,
  OPENCODE_QUESTION_TOOL,
  PASSIVE_WAIT_NATIVE_TOOLS,
  PLUGIN_RELOAD_TOOL_FALLBACK,
  PREAMBLE_STORAGE_KEY_PREFIX,
  RELAYED_TOOL_DRAIN_TIMEOUT_MS,
  SETTLING_PROMPT_TIMEOUT_MS,
  STEER_CANCEL_SETTLE_TIMEOUT_MS,
  STEER_RELAY_ACK_TIMEOUT_MS,
  STORAGE_KEY_PREFIX,
  PluginDisposedError,
  StaleAcpStartError,
  awaitWithTimeout,
  canReuseWarmSpareExtraDirs,
  catalogSignature,
  closeStreamReasoningBlock,
  closeStreamTextBlock,
  emitStreamReasoningDelta,
  emitStreamTextDelta,
  extractToolContentText,
  hasBlockingNativeTools,
  hasBlockingToolsForSteer,
  hasPendingInteraction,
  isEffectiveForkMessage,
  isForkNotice,
  isGlobalBreakerError,
  isTerminalToolStatus,
  isTurnClosing,
  isValidCatalog,
  isVisibleStepStreamPart,
  isWaitingForHost,
  normalizeCatalog,
  parseSwarmToolAction,
  procNeedsProcessPerSessionFallback,
  procPromptMediaCapabilities,
  procSupportsAdditionalDirectories,
  procSupportsSystemPromptAppend,
  quotaBucketForModel,
  readForkCheckpoint,
  resolvePluginReloadGraceMs,
  resolveTurnSteerMode,
  steeredFinishReason,
  type AcpSessionOwner,
  type ActiveTurn,
  type BridgeSession,
  type CompactSessionOptions,
  type CompactSessionResult,
  type CooldownBucket,
  type NativeForkSource,
  type PendingMcpCall,
  type QuotaBucket,
  type RevertForkBaseline,
  type SessionBridgeOptions as BaseSessionBridgeOptions,
  type SessionContextSnapshot,
  type SessionPublicState,
  type WarmSpare,
} from "./bridge-types.js"
import {
  beginPromptUsage,
  buildUsage,
  consumeIntermediateStepUsage,
  finalizeTurnStop,
  finishStreamedPrompt,
  handleUsageUpdate,
  hasPromptUsageMetrics,
  recordPromptResultUsage,
  observeToolStep,
  recordStreamedUsage,
  resolveTurnUsage,
  type BridgeUsageHost,
  type FinalizeTurnStopHost,
} from "./bridge-usage.js"
import {
  buildCodeModeCatalogDeltaFromFingerprint,
  codeModeCatalogFingerprintsEqual,
  fingerprintCodeModeCatalog,
} from "./codemode-catalog.js"
import {
  normalizeExtraDirs,
  parseAcpMode,
  resolvePluginConfig,
  type OpenCodeMcpServerConfig,
  type ResolvedPluginConfig,
} from "./config.js"
import { logNativeTool } from "./debug-tools-log.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  OPENCODE_TOOL_MEDIA_PLACEHOLDER,
  TRAJECTORY_DESYNC_ERROR_PATTERN,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  countUnseenNonAcpAssistants,
  extractToolResultsFromPrompt,
  extractTrajectoryDesyncChunk,
  extractUpstreamApiErrorChunk,
  hasNonAcpAssistantHistory,
  hasUnseenNonAcpAssistantHistory,
  isTransientNotFound404Chunk,
  oversizedPromptNotice,
  promptTextBytes,
  separateAdjacentTextBlocks,
} from "./history-sanitizer.js"
import {
  acknowledgePromptInput, clearPromptInputs, handoffSources, preparePromptInputs, queuedPrefix,
  releasePromptBatch, resolvePromptInput, retainHandoffInputs, type PromptInput,
} from "./prompt-input.js"
import {
  apiInstructionHashesEqual,
  buildApiInstructionsBaseline,
  buildApiInstructionsDeltaFromHashes,
  buildPostCompactionApiReminder,
  hashApiInstructionEntries,
} from "./host-instructions.js"
import { McpRelayServer, type McpCallToolResult } from "./mcp-relay.js"
import { mapNativeTool } from "./native-tool-map.js"
import { formatNativeUsageMarkdown, formatNativeUsageSummary } from "./native-usage-format.js"
import { readAcpPreamble } from "./preamble.js"
import {
  elicitationToForm,
  elicitationToQuestions,
  formAnswers,
  parseQuestionToolAnswers,
  type OpenCodeQuestion,
} from "./question-bridge.js"
import type { AcpMcpPassthroughMode, AcpMcpServerSummary, AcpMode } from "./rpc.js"

export {
  CODE_MODE_SUBAGENT_GUIDANCE,
  buildUsage,
  enrichMcpToolDescription,
  formatNativeUsageMarkdown,
  formatNativeUsageSummary,
  quotaBucketForModel,
}
export interface SessionBridgeOptions extends BaseSessionBridgeOptions {
  /** Optional host logger warning sink (defaults to `console.warn` for standalone tests). */
  readonly warn?: (message: string) => void
}

export type {
  CompactSessionOptions,
  CompactSessionResult,
  QuotaBucket,
  SessionContextSnapshot,
  SessionPublicState,
}

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined
let sharedCatalogUpdatedAt = 0
let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

export function resetSharedCatalogForTests(): void {
  sharedCatalog = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
}

export class SessionBridgeManager {
  readonly mcpRelay: McpRelayServer
  private sessions = new Map<string, BridgeSession>()
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private onStateChanged?: (sessionID: string) => void
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private cooldownLoadPromise?: Promise<void> | null
  private disposed = false
  private reloadDraining = false
  private reloadDisposePromise?: Promise<void>
  private disposePromise?: Promise<void>
  private activeProcs = new Set<AcpProcess>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  private procTurboFlag = new WeakMap<AcpProcess, boolean>()
  private procAvailableCommandsBySession = new WeakMap<AcpProcess, Map<string, ReadonlySet<string>>>()
  private warmSpare?: WarmSpare
  private warmSpareLock?: Promise<void>
  /**
   * Flipped to `true` when single-process `agy acp` reports it lacks HTTP MCP
   * support (`agy < 1.5.26` or explicit `mcpCapabilities.http: false`), so
   * subsequent spawns automatically fall back to `--process-per-session`.
   */
  private legacyHttpMcpFallback = false
  /**
   * OpenCode session IDs whose proc was installed by a background warm and
   * which have not run a real turn yet (LRU order, oldest first). Bounded by
   * MAX_IDLE_WARMED_SESSIONS so clicking across sessions can't accumulate
   * unbounded idle `agy acp` children.
   */
  private warmedIdleSessions: string[] = []
  private readonly readPreamble: typeof readAcpPreamble
  private readonly readUsageDbBaselineFn: (acpSessionId: string) => number | undefined
  private readonly readUsageDbDeltaWithCursorFn: (
    acpSessionId: string,
    baselineMaxIdx: number | undefined,
  ) => AgyUsageDeltaWithCursor | undefined
  private readonly readLatestContextUsageFn?: (
    acpSessionId: string,
  ) => { readonly idx: number; readonly usage: DecodedGenMetadataUsage } | undefined
  private readonly readCheckpointStepBaselineFn?: (acpSessionId: string) => number | undefined
  private readonly readToolStepFn: typeof readAgyToolStep
  private readonly readLatestCheckpointSummaryFn?: (
    acpSessionId: string,
    baselineStepIdx?: number,
  ) => string | undefined
  private readonly nativeCompactRetryCooldownMs: number
  private readonly pluginConfig: ResolvedPluginConfig
  private readonly discoverAgyMcpsOverride?: (cwd: string) => readonly AgyMcpServerDescriptor[]
  private readonly relayedToolDrainTimeoutMs: number
  private readonly backgroundTextIdleFlushMs: number
  private readonly backgroundCommandPollMs: number
  private readonly steerRelayAckTimeoutMs: number
  private readonly warnFn: (message: string) => void
  private readonly sessionLease: AcpSessionLeaseManager
  private readonly onProcessExit: () => void
  private availableMcpConfigs = new Map<string, OpenCodeMcpServerConfig>()
  private mcpPassthroughMode: AcpMcpPassthroughMode
  private passthroughMcpNames = new Set<string>()
  private passthroughLoadPromise?: Promise<void> | null
  private planTier: string | null = null
  private lastKnownAgentVersion?: string
  private readonly usageHost: BridgeUsageHost
  private readonly finalizeTurnHost: FinalizeTurnStopHost
  private readonly contextSyncHost: BridgeContextSyncHost
  private readonly mcpPassthroughHost: BridgeMcpPassthroughHost
  private readonly isolatedGenerateHost: BridgeIsolatedGenerateHost
  private readonly compactionHost: BridgeCompactionHost

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: SessionBridgeOptions,
  ) {
    this.onStateChanged = onStateChanged
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? ((cwd) => discoverAcpModels(cwd))
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    this.readPreamble = options?.readPreamble ?? readAcpPreamble
    this.readUsageDbBaselineFn =
      options?.readUsageDbBaseline ?? ((sid) => readAgyUsageBaselineMaxIdx(sid))
    this.readUsageDbDeltaWithCursorFn =
      options?.readUsageDbDeltaWithCursor ??
      ((sid, baseline) => readAgyUsageDeltaWithCursor(sid, baseline))
    this.readLatestContextUsageFn =
      options?.readLatestContextUsage ??
      (options?.readUsageDbDeltaWithCursor
        ? undefined
        : (sid) => readAgyLatestContextUsage(sid))
    this.readToolStepFn = options?.readToolStep ?? readAgyToolStep
    this.readCheckpointStepBaselineFn =
      options?.readCheckpointStepBaseline ?? ((sid) => readAgyCheckpointStepBaseline(sid))
    this.readLatestCheckpointSummaryFn =
      options?.readLatestCheckpointSummary ??
      ((sid, baseline) => readAgyLatestCheckpointSummary(sid, baseline))
    this.nativeCompactRetryCooldownMs =
      options?.nativeCompactRetryCooldownMs ?? NATIVE_COMPACT_RETRY_COOLDOWN_MS
    this.pluginConfig =
      options?.pluginConfig ?? resolvePluginConfig((ctx as any)?.options as Record<string, unknown> | undefined)
    this.discoverAgyMcpsOverride = options?.discoverAgyMcps
    this.mcpPassthroughMode = this.pluginConfig.mcpPassthroughMode
    this.relayedToolDrainTimeoutMs =
      options?.relayedToolDrainTimeoutMs ?? RELAYED_TOOL_DRAIN_TIMEOUT_MS
    this.backgroundTextIdleFlushMs =
      options?.backgroundTextIdleFlushMs ?? BACKGROUND_TEXT_IDLE_FLUSH_MS
    this.backgroundCommandPollMs =
      options?.backgroundCommandPollMs ?? 1_000
    this.steerRelayAckTimeoutMs =
      options?.steerRelayAckTimeoutMs ?? STEER_RELAY_ACK_TIMEOUT_MS
    this.warnFn = options?.warn ?? ((message) => console.warn(message))
    this.sessionLease = options?.sessionLease ?? new AcpSessionLeaseManager()
    this.onProcessExit = () => {
      this.sessionLease.releaseAll()
    }
    process.once("exit", this.onProcessExit)
    for (const name of this.pluginConfig.passthroughMcpServers) {
      this.passthroughMcpNames.add(name)
    }
    if (sharedCatalog && sharedCatalog.length > 0) {
      this.catalog = sharedCatalog
    }
    this.mcpRelay = new McpRelayServer({
      warn: this.warnFn,
      getTools: (sessionID) => {
        const s = this.sessions.get(sessionID)
        if (s) ensureFreshDescriptors(this.mcpPassthroughHost, s)
        return s?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
      onProxyAuthStateChanged: () => {
        if (this.disposed) return
        for (const s of this.sessions.values()) {
          ensureFreshDescriptors(this.mcpPassthroughHost, s)
        }
        for (const sid of this.sessions.keys()) {
          this.notifyChanged(sid)
        }
      },
    })
    this.usageHost = {
      getCatalog: () => this.catalog,
      pluginConfig: this.pluginConfig,
      readUsageDbDeltaWithCursor: this.readUsageDbDeltaWithCursorFn,
      readLatestContextUsage: this.readLatestContextUsageFn,
      readToolStep: this.readToolStepFn,
      syncNativeCheckpoint: (s, acpSessionId) => {
        if (syncCheckpointAdvancement(this.contextSyncHost, s, acpSessionId)) {
          void persistContextSyncState(this.ctx, s, acpSessionId)
        }
      },
      notifyChanged: (sessionID) => this.notifyChanged(sessionID),
    }
    this.finalizeTurnHost = {
      ...this.usageHost,
      drainTurnPendingResources: (turn, message) => this.drainTurnPendingResources(turn, message),
      closeOpenBlocks: (turn) => this.closeOpenBlocks(turn),
      finishUnconfirmedNativeTools: (turn) => this.finishUnconfirmedNativeTools(turn),
      emitPart: (turn, part) => this.emitPart(turn, part),
      detachController: (turn) => this.detachController(turn),
      flushDeferredNativeCompact: (s) => flushDeferredNativeCompact(this.compactionHost, s),
    }
    this.contextSyncHost = {
      ctx: this.ctx,
      readCheckpointStepBaseline: this.readCheckpointStepBaselineFn,
    }
    this.mcpPassthroughHost = {
      ctx: this.ctx,
      defaultCwd: this.defaultCwd,
      mcpRelay: this.mcpRelay,
      sessions: this.sessions,
      getAvailableMcpConfigs: () => this.availableMcpConfigs,
      discoverAgyMcpsOverride: this.discoverAgyMcpsOverride,
      getMcpPassthroughMode: () => this.mcpPassthroughMode,
      setMcpPassthroughModeValue: (mode) => {
        this.mcpPassthroughMode = mode
      },
      getPassthroughMcpNames: () => this.passthroughMcpNames,
      replacePassthroughMcpNames: (names) => {
        this.passthroughMcpNames = names
      },
      getPassthroughLoadPromise: () => this.passthroughLoadPromise,
      setPassthroughLoadPromise: (p) => {
        this.passthroughLoadPromise = p
      },
    }
    this.isolatedGenerateHost = {
      ctx: this.ctx,
      defaultCwd: this.defaultCwd,
      pluginConfig: this.pluginConfig,
      getCatalog: () => this.catalog,
      isDisposed: () => this.disposed,
      isReloadDraining: () => this.reloadDraining,
      loadPersistedCooldown: () => this.loadPersistedCooldown(),
      cooldownForModel: (modelID) => this.cooldownForModel(modelID),
      tripCircuitBreaker: (reason, bucket) => this.tripCircuitBreaker(reason, bucket),
      getSessionCwd: (sessionID) => this.sessions.get(sessionID)?.cwd,
      createProc: (opts) => this.createProcFn(opts),
      trackActiveProc: (proc) => {
        this.activeProcs.add(proc)
      },
      disposeProcWithoutCancel: (proc, opts) => this.disposeProcWithoutCancel(proc, opts),
      authenticateProc: (proc) => this.authenticateProc(proc),
      capturePlanTier: (res) => this.capturePlanTier(res),
      applyAcpModelTarget: (proc, sid, target) => this.applyAcpModelTarget(proc, sid, target),
      readUsageDbBaseline: this.readUsageDbBaselineFn,
      readUsageDbDeltaWithCursor: this.readUsageDbDeltaWithCursorFn,
    }
    this.compactionHost = {
      isDisposed: () => this.disposed,
      getSession: (sessionID) => this.sessions.get(sessionID),
      getOrCreateSession: (sessionID) => this.getOrCreateSession(sessionID),
      isSessionBusy: (s) => this.isSessionBusy(s),
      procAvailableCommandsBySession: this.procAvailableCommandsBySession,
      getPlanTier: () => this.getPlanTier(),
      nativeCompactRetryCooldownMs: this.nativeCompactRetryCooldownMs,
      getCatalog: () => this.catalog,
      readLatestCheckpointSummary: this.readLatestCheckpointSummaryFn,
      safeReadCheckpointStepBaseline: (acpSessionId) =>
        safeReadCheckpointStepBaseline(this.readCheckpointStepBaselineFn, acpSessionId),
      persistContextSyncState: (s, acpSessionId) =>
        persistContextSyncState(this.ctx, s, acpSessionId),
      notifyChanged: (sessionID) => this.notifyChanged(sessionID),
      markAcpSessionLost: (s, owner) => this.markAcpSessionLost(s, owner),
      ensureAcpSession: (s) => this.ensureAcpSession(s, { markFreshHandoff: true, retryOnStale: false }),
      loadPersistedCooldown: () => this.loadPersistedCooldown(),
      cooldownForModel: (modelID) => this.cooldownForModel(modelID),
      resolveAppliedModelId: (proc, target) => this.resolveAppliedModelId(proc, target),
      applyAcpModelTarget: (proc, sid, target) => this.applyAcpModelTarget(proc, sid, target),
      readSessionContext: (sessionID) => this.readSessionContext(sessionID),
      snapshotDispatchedToolResultsFromContext: (s, turn, preloadedContext) =>
        this.snapshotDispatchedToolResultsFromContext(s, turn, undefined, preloadedContext),
      handleToolResult: (sid, id, state, isError) => this.handleToolResult(sid, id, state, isError),
      runStorageGet: (sessionID) => this.runStorageGet(sessionID),
      runStorageRemove: (sessionID, owner) => this.runStorageRemove(sessionID, owner),
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  getPluginConfig(): ResolvedPluginConfig {
    return this.pluginConfig
  }

  getPlanTier(): string | null {
    return this.planTier
  }

  private capturePlanTier(response: unknown): void {
    const tier = extractAcpPlanTier(response)
    if (tier) this.planTier = tier
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    if (sharedCatalog && sharedCatalog.length > 0) {
      const prevSig = catalogSignature(this.catalog)
      this.catalog = sharedCatalog
      return {
        stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
        changed: prevSig !== catalogSignature(sharedCatalog),
      }
    }

    try {
      const raw = (await Effect.runPromise(
        this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY),
      )) as { readonly updatedAt?: unknown; readonly models?: unknown } | undefined
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const normalized = normalizeCatalog(raw.models)
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
        const prevSig = catalogSignature(this.catalog)
        sharedCatalog = normalized
        sharedCatalogUpdatedAt = updatedAt
        this.catalog = normalized
        return {
          stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS,
          changed: prevSig !== catalogSignature(normalized),
        }
      }
    } catch {}

    return { stale: true, changed: false }
  }

  private async persistCatalog(
    models: readonly AcpDiscoveredModel[],
    updatedAt: number,
  ): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
          version: 1,
          updatedAt,
          models: models as unknown as any,
        }),
      )
    } catch {}
  }

  async refreshModels(options?: {
    readonly force?: boolean
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    if (
      !options?.force &&
      sharedCatalog &&
      sharedCatalog.length > 0 &&
      Date.now() - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS
    ) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog)
      this.catalog = sharedCatalog
      return { models: this.catalog, changed }
    }

    if (!sharedDiscoveryPromise) {
      sharedDiscoveryPromise = (async () => {
        const discovered = await this.discoverModelsFn(this.defaultCwd)
        const normalized = normalizeCatalog(discovered)
        if (normalized.length > 0) {
          const updatedAt = Date.now()
          sharedCatalog = normalized
          sharedCatalogUpdatedAt = updatedAt
          await this.persistCatalog(normalized, updatedAt)
        }
        return normalized
      })().finally(() => {
        sharedDiscoveryPromise = undefined
      })
    }

    const normalized = await sharedDiscoveryPromise
    if (normalized.length === 0) {
      return { models: this.catalog, changed: false }
    }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    const changed = prevSig !== catalogSignature(normalized)
    return { models: normalized, changed }
  }

  async refreshModelsInBackground(): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels({ force: false })
      if (!this.disposed && changed) {
        this.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  isSteerEnabled(): boolean {
    return this.pluginConfig.steerEnabled
  }

  /**
   * Loads persisted per-bucket cooldowns once and shares the in-flight read:
   * concurrent callers await the same promise, so nobody proceeds on a
   * half-hydrated map and the storage read happens exactly once.
   */
  private loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        const read = async (key: string): Promise<unknown> => {
          try {
            return await Effect.runPromise(this.ctx.storage.get(key))
          } catch {
            return undefined
          }
        }
        const applyRecord = (bucket: CooldownBucket, val: unknown) => {
          if (val && typeof val === "object") {
            const { until, reason } = val as { readonly until?: unknown; readonly reason?: unknown }
            if (typeof until === "number" && until > Date.now()) {
              const cur = this.cooldownsByBucket.get(bucket)
              if (!cur || until > cur.until) {
                this.cooldownsByBucket.set(bucket, {
                  until,
                  reason: typeof reason === "string" ? reason : "upstream error",
                })
              }
            }
          }
        }
        // Legacy single-key shape (pre-bucket) migrates into the global bucket.
        applyRecord("global", await read(COOLDOWN_STORAGE_KEY))
        for (const bucket of COOLDOWN_BUCKETS) {
          applyRecord(bucket, await read(`${COOLDOWN_STORAGE_KEY}:${bucket}`))
        }
      })()
    }
    return this.cooldownLoadPromise
  }

  private persistCooldownForBucket(bucket: CooldownBucket, until: number, reason: string): void {
    try {
      Effect.runFork(
        this.ctx.storage
          .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason })
          .pipe(Effect.catch(() => Effect.void)),
      )
    } catch {}
  }

  private tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
  ): { until: number; reason: string } {
    const until = Date.now() + 60_000
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
    return { until, reason: trimmed }
  }

  /** Effective cooldown for a model: the global breaker wins, else its quota pool. */
  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  private activeCooldownForSession(s: BridgeSession | undefined): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const bucket = s?.lastModelId ? quotaBucketForModel(s.lastModelId) : undefined
    if (bucket) {
      const b = this.cooldownsByBucket.get(bucket)
      if (b && b.until > now) return b
    }
    return undefined
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        mode: this.pluginConfig.defaultMode,
        codeModeEnabled: true,
        lastError: null,
        startGeneration: 0,
        apiInstructionsVersion: 0,
        deliveredApiInstructionsVersion: 0,
      }
      this.sessions.set(sessionID, s)
    }
    return s
  }

  private shouldUseProcessPerSession(): boolean {
    return this.pluginConfig.processPerSession || this.legacyHttpMcpFallback
  }

  private eagerMcpServersForLaunch(
    mcpServers: readonly AcpMcpServer[],
    relayName?: string,
  ): readonly string[] | undefined {
    if (this.pluginConfig.eagerMcpServers.length === 0 || mcpServers.length === 0) {
      return undefined
    }
    const mountedNames = new Set(mcpServers.map((srv) => srv.name))
    const matched = this.pluginConfig.eagerMcpServers
      .map(name => name === "oc" && relayName ? relayName : name)
      .filter(name => mountedNames.has(name))
    return matched.length > 0 ? matched : undefined
  }

  /**
   * Marks `api/*` session instructions dirty for a session when OpenCode emits
   * `session.instructions.updated` touching at least one `api/*` key.
   */
  markApiInstructionsDirty(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (!s) return
    s.apiInstructionsVersion++
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly runInLocation?: typeof Effect.runPromise
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
      readonly codeModeCatalog?: string
      readonly apiInstructions?: ReadonlyMap<string, string>
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    s.runInLocation = input.runInLocation
    applyContextSnapshotUpdate(this.mcpPassthroughHost, s, input)
  }

  /** Returns original OpenCode tool names currently relayed through the `oc` MCP bridge. */
  getRelayedToolNames(sessionID: string): string[] {
    const s = this.sessions.get(sessionID)
    if (!s) return []
    ensureFreshDescriptors(this.mcpPassthroughHost, s)
    const snap = s.contextSnapshot
    if (!snap) return []
    return [...snap.mcpSafeToOriginal.values()]
  }

  isCircuitOpen(): boolean {
    const now = Date.now()
    for (const rec of this.cooldownsByBucket.values()) {
      if (rec.until > now) return true
    }
    return false
  }

  isCircuitOpenForModel(modelID?: string): boolean {
    if (!modelID) return this.isCircuitOpen()
    return this.cooldownForModel(modelID) !== undefined
  }

  handleSessionFork(sessionID: string, parentID?: Session.ID, boundary?: Session.ForkBoundary): void {
    if (!sessionID || this.disposed) return
    const s = this.getOrCreateSession(sessionID)
    if (s.forkResolved || s.acpSessionHasDispatchedPrompt || s.activeTurn) return
    s.forkPending = true
    s.forkNeedsStorageProof = true
    if (parentID && boundary?.messageID && (boundary.type === "before" || boundary.type === "through")) {
      s.forkOrigin ??= { sessionID: parentID, boundary }
    }
  }

  clearCompletedAcpTurn(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (!s) return
    clearPromptInputs(s)
    s.completedAcpTurn = undefined
    // Only the non-ACP primary context hook calls this. Remember that request
    // across a host checkpoint which may hide the other provider's response.
    if (s.acpSessionHasDispatchedPrompt) (s.compaction ??= {}).foreign = true
    // If an ACP turn yielded for native steer and a non-ACP provider took over
    // the next step, stop the orphaned ACP prompt immediately instead of letting
    // agy keep executing concurrently against the same workspace.
    const turn = s.activeTurn
    if (turn && !turn.controller && turn.awaitingSteer && !turn.dispatchedCallIds.size && !isTurnClosing(turn)) {
      void this.handleInterrupt(sessionID, "Switched to another provider")
    }
  }

  needsHistoryOrigins(sessionID: string): boolean {
    const s = this.sessions.get(sessionID)
    return !s?.acpSessionHasDispatchedPrompt || !!(s.activeTurn?.queuedInput || s.steeredInput ||
      s.compaction?.foreign || s.pendingFreshHandoff || s.pendingCompactHandoff || s.pendingDesyncReset || s.lostAcpSessionId)
  }

  async preparePromptInputs(sessionID: string): Promise<void> {
    if (!sessionID || this.disposed || this.reloadDraining) return
    await preparePromptInputs(this.getOrCreateSession(sessionID), () => this.readSessionContext(sessionID))
  }

  private async readSessionContext(sessionID: string): Promise<readonly SessionMessage.Info[] | undefined> {
    try {
      return await Effect.runPromise(this.ctx.session.context({ sessionID: sessionID as Session.ID }))
    } catch {
      return undefined
    }
  }

  private hasUnseenNonAcpInContextMessages(context: readonly SessionMessage.Info[], observedID?: string): boolean {
    return latestContextActivity(context, observedID) === "foreign"
  }

  private async resolveForegroundFork(s: BridgeSession): Promise<void> {
    if (s.forkResolved || s.acpSessionHasDispatchedPrompt) return
    try {
      const info = await Effect.runPromise(this.ctx.session.get({ sessionID: s.sessionID as Session.ID }))
      if (info?.fork) this.handleSessionFork(s.sessionID, info.fork.sessionID, info.fork.boundary)
    } catch {}
    if (!s.forkPending || s.forkResolved) return
    if (s.startLock) await s.startLock.catch(() => {})
    if (s.resetLock) await s.resetLock.catch(() => {})
    if (s.acpSessionId && !s.acpSessionHasDispatchedPrompt && !s.activeTurn) {
      // A warm that started before the fork was visible can only own an empty session.
      await this.softResetForHandoff(s.sessionID)
    }
  }

  private ownsAcpSession(s: BridgeSession, owner: AcpSessionOwner): boolean {
    return this.sessions.get(s.sessionID) === s &&
      s.proc === owner.proc && !owner.proc.isClosed &&
      s.acpSessionId === owner.acpSessionId && s.startGeneration === owner.generation
  }

  private ownsTurn(s: BridgeSession, turn: ActiveTurn, detached = false): boolean {
    return !this.disposed && !s.resetLock && s.activeTurn === (detached ? undefined : turn) &&
      (s.interruptGeneration ?? 0) === turn.interruptGeneration &&
      this.ownsAcpSession(s, { proc: turn.proc, acpSessionId: turn.acpSessionId, generation: turn.acpGeneration })
  }

  private clearNativeSwarm(s: BridgeSession): void {
    s.nativeSwarm = undefined
  }

  private markAcpSessionLost(s: BridgeSession, owner: AcpSessionOwner): boolean {
    if (!this.ownsAcpSession(s, owner) || s.resetLock || this.disposed) return false
    s.completedAcpTurn = undefined
    this.clearNativeSwarm(s)
    if (s.lostAcpSessionId !== owner.acpSessionId) {
      s.lostAcpSessionId = owner.acpSessionId
      s.lastModelId = undefined
      s.lostStorageCleanup = this.runStorageRemove(s.sessionID)
    }
    return true
  }

  private async resolveNativeFork(
    child: BridgeSession,
    prompt: LanguageModelV3CallOptions["prompt"],
    proc: AcpProcess,
  ): Promise<NativeForkSource | undefined> {
    const origin = child.forkOrigin
    if (!origin || hasNonAcpAssistantHistory(prompt)) return
    const parent = this.sessions.get(origin.sessionID)
    const completed = parent?.completedAcpTurn
    if (!parent || parent === child || !completed) return
    const isCurrent = () =>
      this.ownsAcpSession(parent, completed) && parent.completedAcpTurn === completed &&
      this.sessionLease.hasLease(completed.acpSessionId) &&
      !parent.activeTurn && !parent.foregroundCount && !parent.settlingPrompt &&
      !parent.startLock && !parent.resetLock && !parent.pendingDesyncReset && !parent.pendingFreshHandoff &&
      !parent.lostAcpSessionId
    if (!isCurrent()) return
    const [parentContext, childContext] = await Promise.all([
      this.readSessionContext(parent.sessionID),
      this.readSessionContext(child.sessionID),
    ])
    if (!parentContext || !childContext || !isCurrent()) return
    const boundary = parentContext.findIndex((message) => message.id === origin.boundary.messageID)
    const parentEnd = parentContext.findLastIndex(isEffectiveForkMessage)
    if (boundary < 0 || readForkCheckpoint(parentContext[parentEnd])?.checkpoint !== completed.checkpoint) return
    if (parentContext.some((message) => message.type === "assistant" && message.model.providerID !== ACP_PROVIDER_ID)) return
    const end = boundary + (origin.boundary.type === "through" ? 1 : 0)
    const inherited = parentContext.slice(0, end).findLast(isEffectiveForkMessage)
    const source = readForkCheckpoint(inherited)
    if (!source) return
    const childHistory = childContext.filter((message) => isEffectiveForkMessage(message) && !isForkNotice(message, child.sessionID))
    // Only new user input may follow the copied assistant. Its checkpoint
    // proves OpenCode had committed the exact turn that agy is about to copy.
    const childEnd = childHistory.findLast((message) => message.type !== "user")
    const copy = readForkCheckpoint(childEnd)
    if (copy?.checkpoint !== source.checkpoint) return
    const parentBaseline = {
      ...(parent.baselineApiHashes !== undefined ? { baselineApiHashes: { ...parent.baselineApiHashes } } : {}),
      ...(parent.baselineCodeModeCatalog !== undefined ? { baselineCodeModeCatalog: parent.baselineCodeModeCatalog } : {}),
    }
    if (end > parentEnd) {
      return {
        id: completed.acpSessionId,
        isHeadFork: true,
        ...parentBaseline,
        ...(parent.deliveredApiHashes !== undefined ? { deliveredApiHashes: { ...parent.deliveredApiHashes } } : {}),
        ...(parent.deliveredCodeModeCatalog !== undefined ? { deliveredCodeModeCatalog: parent.deliveredCodeModeCatalog } : {}),
        isCurrent,
      }
    }
    // A step key is only meaningful in the trajectory that emitted it. Never
    // substitute the parent's head when an earlier turn can't be verified.
    if (!isAgyVersionAtLeast(proc.agentVersion, MIN_AGY_FORK_POINT_VERSION) ||
      source.point?.sessionId !== completed.acpSessionId ||
      copy.point?.sessionId !== source.point.sessionId || copy.point.messageId !== source.point.messageId) return
    return {
      id: completed.acpSessionId,
      messageId: source.point.messageId,
      isHeadFork: false,
      ...parentBaseline,
      isCurrent,
    }
  }

  private async forkHandoffUserCount(s: BridgeSession): Promise<number | undefined> {
    const origin = s.forkOrigin
    if (!origin) return
    const [parent, child] = await Promise.all([
      this.readSessionContext(origin.sessionID),
      this.readSessionContext(s.sessionID),
    ])
    if (!parent || !child) return
    const boundary = parent.findIndex((message) => message.id === origin.boundary.messageID)
    if (boundary < 0) return
    const end = boundary + (origin.boundary.type === "through" ? 1 : 0)
    const inherited = parent.slice(0, end).findLast(isEffectiveForkMessage)
    if (inherited?.type !== "user") return
    const notice = child.findIndex((message) => isForkNotice(message, s.sessionID))
    const copied = notice < 0 ? child.findIndex((message) => message.id === inherited.id) : notice - 1
    if (copied < 0) return
    const newEntries = child.slice(copied + 1).filter(isEffectiveForkMessage)
    if (newEntries.some((message) => message.type === "user") &&
      newEntries.every((message) => message.type === "user" || isForkNotice(message, s.sessionID))) return newEntries.length
  }

  /**
   * Resolves a native `session/fork` target for a reverted OpenCode session by
   * locating the last surviving non-input message in post-revert history and
   * verifying it is an ACP assistant turn carrying a valid `forkPoint`.
   * Returns `undefined` (triggering plain-text handoff fallback) when any
   * non-ACP assistant history exists, `agy` is older than
   * `MIN_AGY_FORK_POINT_VERSION`, or no verified `forkPoint` is available.
   */
  private async resolveNativeRevertFork(
    s: BridgeSession,
    prompt: LanguageModelV3CallOptions["prompt"],
    proc: AcpProcess,
  ): Promise<NativeForkSource | undefined> {
    if (hasNonAcpAssistantHistory(prompt)) return
    if (!isAgyVersionAtLeast(proc.agentVersion, MIN_AGY_FORK_POINT_VERSION)) return
    const context = await this.readSessionContext(s.sessionID)
    if (!context || context.length === 0) return
    if (context.some((message) => message.type === "assistant" && message.model.providerID !== ACP_PROVIDER_ID)) {
      return
    }
    const lastNonInput = context
      .filter(isEffectiveForkMessage)
      .findLast(
        (message) =>
          message.type !== "user" &&
          message.type !== "synthetic" &&
          message.type !== "system" &&
          message.type !== "model-switched" &&
          message.type !== "agent-switched",
      )
    const source = readForkCheckpoint(lastNonInput)
    if (!source?.point?.sessionId || !source.point.messageId) return
    const sourceSessionId = source.point.sessionId
    const sourceMessageId = source.point.messageId
    const isCurrent = () =>
      !this.disposed &&
      !s.resetLock &&
      !this.sessionLease.hasLease(sourceSessionId) &&
      ![...this.sessions.values()].some((other) => other.acpSessionId === sourceSessionId)
    if (!isCurrent()) return
    const matchedBaseline =
      s.revertForkBaseline?.acpSessionId === sourceSessionId ? s.revertForkBaseline : undefined
    return {
      id: sourceSessionId,
      messageId: sourceMessageId,
      isHeadFork: false,
      ...(matchedBaseline?.baselineApiHashes !== undefined
        ? { baselineApiHashes: { ...matchedBaseline.baselineApiHashes } }
        : {}),
      ...(matchedBaseline?.baselineCodeModeCatalog !== undefined
        ? { baselineCodeModeCatalog: matchedBaseline.baselineCodeModeCatalog }
        : {}),
      isCurrent,
    }
  }

  /**
   * Handles OpenCode `session.revert.committed`: invalidates the pre-revert
   * `acpSessionId` (without respawning the live `agy` proc when already
   * running) and arms `pendingRevertFork` so the next foreground turn prefers
   * native `session/fork` at the last surviving ACP assistant turn's
   * `forkPoint`, falling back cleanly to plain-text handoff when unavailable.
   * Also clears persisted storage when the session is not yet loaded in memory
   * so a post-restart revert cannot resume the pre-revert ACP session.
   */
  async handleSessionRevert(sessionID: string): Promise<void> {
    if (!sessionID || this.disposed) return
    const existing = this.sessions.get(sessionID)
    const snap = await snapshotRevertForkBaseline(
      this.ctx,
      (sid) => this.runStorageGet(sid),
      sessionID,
      existing,
    )
    if (!existing) {
      await this.runStorageRemove(sessionID)
      if (snap.storedId && !this.disposed) {
        const cur = this.getOrCreateSession(sessionID)
        cur.pendingFreshHandoff = true
        cur.pendingRevertFork = true
        cur.revertForkBaseline = snap.baseline
        this.notifyChanged(sessionID)
      }
      return
    }
    await this.softResetForHandoff(sessionID, {
      pendingFreshHandoff: true,
      pendingRevertFork: true,
      revertForkBaseline: snap.baseline,
    })
  }

  private recordProcAgentVersion(proc: AcpProcess): void {
    const version = proc.agentVersion?.trim()
    if (version) {
      this.lastKnownAgentVersion = version
    }
  }

  private supportsResumeCwdChange(proc?: AcpProcess): boolean {
    if (proc) {
      if (typeof proc.supportsResumeCwdChange === "function") {
        return proc.supportsResumeCwdChange()
      }
      return isAgyVersionAtLeast(proc.agentVersion, MIN_AGY_RESUME_CWD_VERSION)
    }
    return isAgyVersionAtLeast(this.lastKnownAgentVersion, MIN_AGY_RESUME_CWD_VERSION)
  }

  /**
   * Handles OpenCode `session.moved` (e.g. moving a session into a git worktree):
   * `agy acp` binds process cwd, `--add-dir` (`extraDirs`), and cwd-scoped MCP
   * discovery at spawn time, so a directory change always updates `s.cwd` and
   * tears down the old process.
   *
   * - On `agy >= 1.6.1`, `session/resume` updates shell/workspace execution to
   *   the new `cwd`, so we preserve the persisted `acpSessionId` and native
   *   context-sync state to resume directly in the new directory (falling back
   *   to text handoff automatically if `session/resume` fails).
   * - On older `agy` (or unknown version), we also drop the stored
   *   `acpSessionId` and mark `pendingFreshHandoff` so the next turn starts a
   *   fresh session in the new directory with plain-text handoff.
   */
  async handleSessionMoved(sessionID: string, nextDirectory?: string): Promise<void> {
    if (!sessionID || this.disposed) return
    let dir = typeof nextDirectory === "string" ? nextDirectory.trim() : ""
    if (!dir) {
      try {
        const info = await Effect.runPromise(
          this.ctx.session.get({ sessionID: sessionID as any }),
        )
        const resolved = (info as any)?.location?.directory ?? (info as any)?.directory
        if (typeof resolved === "string") dir = resolved.trim()
      } catch {}
    }
    if (!dir) return

    const s = this.sessions.get(sessionID)
    if (!s) {
      // Cold sessions can keep their stored ACP session id on `agy >= 1.6.1`
      // so the next turn resumes directly in the new directory. Older/unknown
      // builds drop the stored id to guarantee a fresh session in the new cwd.
      if (!this.supportsResumeCwdChange()) {
        await this.runStorageRemove(sessionID)
      }
      return
    }
    if (s.cwd === dir) return

    const canPreserveNative =
      this.supportsResumeCwdChange(s.proc) &&
      !s.deferHandoffStorage &&
      !s.pendingFreshHandoff &&
      !(s.forkPending && !s.forkResolved) &&
      !s.pendingRevertFork

    s.cwd = dir
    if (canPreserveNative) {
      await this.teardownSession(sessionID, {
        disposeProc: true,
        preserveAcpSession: true,
        interruptReason: "Session directory moved",
        postReset: { pendingFreshHandoff: true },
      })
    } else {
      await this.resetSession(sessionID)
    }
    const cur = this.sessions.get(sessionID)
    if (cur) {
      cur.cwd = dir
      if (!canPreserveNative) {
        cur.pendingFreshHandoff = true
      }
      ensureFreshDescriptors(this.mcpPassthroughHost, cur)
      this.notifyChanged(sessionID)
    }
  }

  private isSessionBusy(s: BridgeSession): boolean {
    return Boolean(
      s.resetLock ||
        s.activeTurn ||
        s.startLock ||
        s.settlingPrompt ||
        s.compactingPromise ||
        s.nativeUsagePromise ||
        (s.foregroundCount && s.foregroundCount > 0) ||
        (s.foregroundTurnCount && s.foregroundTurnCount > 0),
    )
  }

  /**
   * Tears down a proc that is being disposed or killed immediately without
   * firing a redundant `session/cancel` or `session/close` right before
   * `SIGTERM` / `killImmediate()` (which would race shutdown in `agy acp`).
   */
  private async disposeProcWithoutCancel(
    proc: AcpProcess,
    opts?: { readonly owner?: BridgeSession; readonly immediate?: boolean },
  ): Promise<void> {
    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
    if (opts?.owner && opts.owner.proc === proc) opts.owner.proc = undefined
    if (opts?.immediate && typeof proc.killImmediate === "function") {
      try {
        proc.killImmediate()
      } catch {}
      return
    }
    if (!proc.isClosed) {
      try {
        await proc.dispose()
      } catch {}
    }
  }

  private async disposeSupersededProc(proc: AcpProcess, owner?: BridgeSession): Promise<void> {
    await this.disposeProcWithoutCancel(proc, { owner })
  }

  private clearBoundAcpState(
    s: BridgeSession,
    opts?: { readonly preservePendingLegacy?: boolean; readonly clearProc?: boolean },
  ): void {
    if (opts?.clearProc) s.proc = undefined
    s.acpSessionId = undefined
    s.acpToolsSignature = undefined
    s.systemPromptAppendSupported = undefined
    s.acpAttachedServerNames = undefined
    s.acpRelayName = undefined
    clearContextSyncState(s, { preservePendingLegacy: opts?.preservePendingLegacy })
    s.acpSessionHasDispatchedPrompt = undefined
    s.nativeCompactSupported = undefined
    s.nativeUsageSupported = undefined
    s.lastModelId = undefined
    this.clearNativeSwarm(s)
  }

  /**
   * Disposes only the in-memory `agy acp` child process for an idle session
   * while preserving its persisted `acpSessionId` so a future turn can
   * seamlessly `session/resume`. Serializes with `ensureAcpSession` /
   * `resetSession` via `s.resetLock` and never interrupts an active turn, an
   * in-flight start, a settling prompt, or a foreground-reserved turn.
   */
  async parkSessionProc(sessionID: string): Promise<boolean> {
    if (!sessionID || this.disposed) return false
    const s = this.sessions.get(sessionID)
    if (!s || this.isSessionBusy(s)) {
      return false
    }
    this.untrackWarmedIdle(sessionID)
    const proc = s.proc
    const parkedAcpSid = s.acpSessionId
    if (!proc) {
      if (parkedAcpSid) {
        this.releaseSessionLease(parkedAcpSid, s)
      }
      return false
    }
    let releasePark!: () => void
    const parkGate = new Promise<void>((r) => {
      releasePark = r
    })
    s.resetLock = parkGate
    try {
      if (s.proc === proc) {
        s.lastModelId = undefined
        s.systemPromptAppendSupported = undefined
        this.clearNativeSwarm(s)
      }
      await this.disposeSupersededProc(proc, s)
      if (parkedAcpSid && !s.proc && !s.startLock) {
        // A handoff only needs to close the live owner. Its mapping was
        // conditionally removed at adoption; avoid resetting a successor.
        if (s.pendingCompactHandoff === parkedAcpSid || s.pendingCompactHandoff === true) {
          s.lostAcpSessionId = parkedAcpSid
          s.pendingCompactHandoff = false
        }
        this.releaseSessionLease(parkedAcpSid, s)
      }
    } finally {
      if (s.resetLock === parkGate) s.resetLock = undefined
      releasePark()
    }
    this.notifyChanged(sessionID)
    return true
  }

  /**
   * Handles OpenCode `session.archived`: parks any idle `agy acp` process to
   * free memory while keeping the persisted `acpSessionId` resumable.
   */
  async handleSessionArchived(sessionID: string): Promise<void> {
    if (!sessionID || this.disposed) return
    if (!this.sessions.has(sessionID)) return
    await this.parkSessionProc(sessionID)
  }

  /**
   * Handles OpenCode `experimental.idle`: reclaims idle `agy acp` child
   * processes for child/subagent sessions (those with a `parentID`) once no
   * background work remains. Main top-level sessions stay warm for fast replies.
   */
  async handleSessionIdle(
    sessionID: string,
    background: ReadonlyArray<unknown> = [],
  ): Promise<void> {
    if (!sessionID || this.disposed) return
    const s = this.sessions.get(sessionID)
    // If OpenCode returned to idle while an ACP turn was paused awaiting a
    // steered follow-up (e.g. withdrawn steer or provider switch), clean up the
    // orphaned turn without racing an in-flight Step 2 doStream().
    const orphanedTurn = s?.activeTurn
    if (
      s &&
      orphanedTurn &&
      !s.resetLock &&
      !(s.foregroundTurnCount ?? 0) &&
      !isTurnClosing(orphanedTurn) &&
      orphanedTurn.awaitingSteer &&
      !orphanedTurn.controller &&
      !orphanedTurn.dispatchedCallIds.size
    ) {
      if (orphanedTurn.promptSettled) {
        orphanedTurn.finished = true
        this.drainTurnPendingResources(orphanedTurn, "Session became idle before steer delivery")
        if (s.activeTurn === orphanedTurn) s.activeTurn = undefined
        if (s.pendingNativeCompact) flushDeferredNativeCompact(this.compactionHost, s)
        this.notifyChanged(sessionID)
      } else {
        await this.handleInterrupt(sessionID, "Session became idle before steer delivery")
      }
    }
    if (background.length > 0) return
    if (!s || !s.proc || s.proc.isClosed || this.isSessionBusy(s)) {
      return
    }
    let parentID: unknown
    try {
      const info = await Effect.runPromise(
        this.ctx.session.get({ sessionID: sessionID as any }),
      )
      parentID = (info as any)?.parentID
    } catch {
      return
    }
    if (typeof parentID !== "string" || parentID.length === 0) {
      return
    }
    await this.parkSessionProc(sessionID)
  }

  /**
   * Snapshots OpenCode's configured MCP servers (read-only) so users can opt in
   * to passing specific servers directly to `agy acp` in `session/new`.
   */
  updateAvailableMcpServers(
    entries: ReadonlyArray<readonly [string, OpenCodeMcpServerConfig]>,
  ): void {
    const next = new Map<string, OpenCodeMcpServerConfig>()
    for (const [name, cfg] of entries) {
      if (!name || name === "oc" || !cfg) continue
      next.set(name, cfg)
    }
    this.availableMcpConfigs = next
    for (const s of this.sessions.values()) {
      ensureFreshDescriptors(this.mcpPassthroughHost, s)
    }
    syncHttpProxyTargets(this.mcpPassthroughHost)
    for (const sid of this.sessions.keys()) {
      this.notifyChanged(sid)
    }
  }

  async loadPersistedPassthroughMcps(): Promise<void> {
    await runLoadPersistedPassthroughMcps(this.mcpPassthroughHost)
  }

  private async applyPassthroughMutation(sessionID: string): Promise<void> {
    await persistPassthroughMcps(this.mcpPassthroughHost)
    for (const s of this.sessions.values()) {
      ensureFreshDescriptors(this.mcpPassthroughHost, s)
    }
    syncHttpProxyTargets(this.mcpPassthroughHost)
    const s = this.sessions.get(sessionID)
    if (s && (s.proc || s.startLock || s.acpSessionId)) {
      await this.softResetForHandoff(sessionID)
      s.pendingFreshHandoff = true
    }
    for (const sid of this.sessions.keys()) {
      this.notifyChanged(sid)
    }
  }

  async setMcpPassthroughMode(
    sessionID: string,
    mode: AcpMcpPassthroughMode,
  ): Promise<SessionPublicState> {
    await this.loadPersistedPassthroughMcps()
    if (this.mcpPassthroughMode !== mode) {
      this.mcpPassthroughMode = mode
      await this.applyPassthroughMutation(sessionID)
    }
    return this.getState(sessionID)
  }

  async setPassthroughMcp(
    sessionID: string,
    serverName: string,
    enabled: boolean,
  ): Promise<SessionPublicState> {
    await this.loadPersistedPassthroughMcps()
    const name = serverName.trim()
    if (!name || name === "oc") return this.getState(sessionID)
    const modeChanged = this.mcpPassthroughMode !== "manual"
    if (modeChanged) {
      this.mcpPassthroughMode = "manual"
    }
    const had = this.passthroughMcpNames.has(name)
    if (enabled) this.passthroughMcpNames.add(name)
    else this.passthroughMcpNames.delete(name)
    if (modeChanged || had !== enabled) {
      await this.applyPassthroughMutation(sessionID)
    }
    return this.getState(sessionID)
  }

  async clearPassthroughMcps(sessionID: string): Promise<SessionPublicState> {
    await this.loadPersistedPassthroughMcps()
    const modeChanged = this.mcpPassthroughMode === "all" || this.mcpPassthroughMode === "dedup"
    if (modeChanged) {
      this.mcpPassthroughMode = "manual"
    }
    if (modeChanged || this.passthroughMcpNames.size > 0) {
      this.passthroughMcpNames.clear()
      await this.applyPassthroughMutation(sessionID)
    }
    return this.getState(sessionID)
  }

  private async resolveSessionExtraDirs(cwd: string): Promise<string[]> {
    const dirs: string[] = [...this.pluginConfig.extraDirs]
    try {
      const worktreeApi = (this.ctx as any)?.worktree
      if (worktreeApi && typeof worktreeApi.list === "function") {
        const listed = await Effect.runPromise(
          worktreeApi.list({ location: { directory: cwd } }),
        )
        const entries = Array.isArray(listed)
          ? listed
          : Array.isArray((listed as any)?.data)
            ? (listed as any).data
            : []
        for (const item of entries) {
          const dir =
            typeof item === "string"
              ? item
              : typeof item?.directory === "string"
                ? item.directory
                : typeof item?.path === "string"
                  ? item.path
                  : undefined
          if (dir) dirs.push(dir)
        }
      }
    } catch {}
    return normalizeExtraDirs(dirs, cwd)
  }

  /**
   * Pre-warm `agy acp` in the background so the first real turn doesn't pay
   * a cold spawn. With a real session ID the session's own `ensureAcpSession`
   * runs (deduplicated via `s.startLock`); with an empty ID (unsaved new tab)
   * a spare initialized + authenticated proc is parked for the first real
   * `ses_...` session to claim. Never throws — the foreground turn surfaces
   * and retries any failure itself.
   *
   * Note: a warm may create the ACP session before `contextSnapshot` exists,
   * so `agy acp` caches an empty `tools/list`. The first real turn detects
   * the signature mismatch in `ensureAcpSession` and refreshes the session
   * on the same proc (no extra spawn) with the correct tools.
   */
  async warmSession(sessionID?: string): Promise<SessionPublicState> {
    if (this.disposed) return this.getState(sessionID ?? "")
    try {
      await this.loadPersistedCooldown()
    } catch {}
    if (this.isCircuitOpen()) return this.getState(sessionID ?? "")
    if (sessionID && sessionID.length > 0) {
      const s = this.getOrCreateSession(sessionID)
      if (!s.proc && !s.startLock && !s.pendingRevertFork) {
        // Pre-warm in the background; a real turn joins via startLock or reuses the install.
        // No retry on stale: if a reset invalidates this warm, it stays torn
        // down (the foreground turn re-warms on demand) instead of eagerly
        // reinstalling behind the reset. markFreshHandoff arms the text-handoff
        // restore in case resume fails and the fresh session owns no history.
        void this.ensureAcpSession(s, { retryOnStale: false, markFreshHandoff: true })
          .then(() => this.trackWarmedIdle(sessionID))
          .catch(() => {})
      }
      return this.getState(sessionID)
    }
    void this.ensureWarmSpare().catch(() => {})
    return this.getState("")
  }

  private ensureWarmSpare(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const existing = this.warmSpare
    if (existing && !existing.proc.isClosed) return Promise.resolve()
    if (existing) this.warmSpare = undefined
    if (this.warmSpareLock) return this.warmSpareLock
    const p = (async () => {
      const extraDirs = await this.resolveSessionExtraDirs(this.defaultCwd)
      const dangerouslySkipPermissions = this.pluginConfig.defaultMode === "turbo"
      const sandbox = this.pluginConfig.sandbox
      const spawnWarmProc = async (processPerSession: boolean): Promise<AcpProcess> => {
        const holder: { owner?: BridgeSession } = {}
        const proc = this.createProcFn({
          cwd: this.defaultCwd,
          dangerouslySkipPermissions,
          sandbox,
          ...(processPerSession ? { processPerSession: true } : {}),
          ...(extraDirs.length > 0 ? { extraDirs } : {}),
          onUpdate: (sid, update) => {
            recordProcAvailableCompact(this.procAvailableCommandsBySession, proc, sid, update)
            const owner = holder.owner
            if (owner?.proc === proc && owner.acpSessionId === sid) this.handleAcpUpdate(owner, update)
          },
          onPermissionRequest: (params) =>
            holder.owner?.proc === proc
              ? this.handlePermissionRequest(holder.owner, params)
              : Promise.resolve({ outcome: "cancelled" as const }),
          onElicitation: (params) =>
            holder.owner?.proc === proc
              ? this.handleElicitation(holder.owner, params)
              : Promise.resolve({ action: "decline" as const }),
          onExit: (code, signal, tail) => {
            this.activeProcs.delete(proc)
            const owner = holder.owner
            if (owner && owner.proc === proc) {
              // Claimed and installed: standard session cleanup. Otherwise the
              // spare was superseded before install — just drop the slot.
              this.handleProcExit(owner, proc, code, signal, tail)
            } else if (this.warmSpare?.proc === proc) {
              this.warmSpare = undefined
            }
          },
        })
        this.procTurboFlag.set(proc, dangerouslySkipPermissions)
        this.activeProcs.add(proc)
        try {
          await proc.initialize()
          this.recordProcAgentVersion(proc)
          if (this.disposed) throw new PluginDisposedError()
          if (!processPerSession && procNeedsProcessPerSessionFallback(proc)) {
            this.legacyHttpMcpFallback = true
            await this.disposeSupersededProc(proc)
            return spawnWarmProc(true)
          }
          await this.authenticateProc(proc)
          if (this.disposed) throw new PluginDisposedError()
          if (proc.isClosed) throw new Error("warmed agy acp closed before use")
          this.warmSpare = {
            proc,
            cwd: this.defaultCwd,
            dangerouslySkipPermissions,
            sandbox,
            processPerSession,
            extraDirs,
            holder,
          }
          return proc
        } catch (err) {
          await this.disposeSupersededProc(proc)
          if (this.warmSpare?.proc === proc) this.warmSpare = undefined
          throw err
        }
      }
      try {
        await spawnWarmProc(this.shouldUseProcessPerSession())
      } catch {
        // Warm spare is best-effort; foreground turns spawn directly on demand.
      }
    })()
    this.warmSpareLock = p.finally(() => {
      this.warmSpareLock = undefined
    })
    return this.warmSpareLock
  }

  private async authenticateProc(proc: AcpProcess): Promise<void> {
    this.capturePlanTier(await proc.authenticate())
  }

  private async initAndAuthProc(proc: AcpProcess): Promise<void> {
    await proc.initialize()
    this.recordProcAgentVersion(proc)
    if (this.disposed) throw new PluginDisposedError()
    await this.authenticateProc(proc)
    if (this.disposed) throw new PluginDisposedError()
  }

  private resolveAppliedModelId(
    proc: AcpProcess,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ): string {
    if (
      !target.explicitVariant &&
      target.baseModelId !== target.acpModelId &&
      proc.supportsFamilyDefaultEffort()
    ) {
      return target.baseModelId
    }
    return target.acpModelId
  }

  private async applyAcpModelTarget(
    proc: AcpProcess,
    acpSessionId: string,
    target: ReturnType<typeof resolveAcpModelTarget>,
    session?: BridgeSession,
  ): Promise<string> {
    const preferred = this.resolveAppliedModelId(proc, target)
    const familyDefault = preferred !== target.acpModelId
    const attempt = async (set: () => Promise<unknown>, fallback = false) => {
      try {
        await set()
        return true
      } catch (error) {
        if (isAcpSessionNotFound(error) || this.disposed || proc.isClosed) throw error
        const reason = error instanceof Error ? error.message : String(error)
        const code = (error as { acpCode?: number } | null)?.acpCode
        if (API_ERROR_ABORT_PATTERN.test(reason) || code === 403 || code === 429) {
          this.tripCircuitBreaker(reason, code === 403 || isGlobalBreakerError(reason)
            ? "global" : quotaBucketForModel(target.baseModelId))
        } else if (fallback) return false
        throw error
      }
    }
    if (await attempt(() => proc.setModel(acpSessionId, preferred), true)) return preferred
    // A family default can still use the combined ID when both base-ID forms fail.
    const configured = await attempt(() => proc.setConfigOption(acpSessionId, "model", target.baseModelId), familyDefault)
    if (!configured) {
      await attempt(() => proc.setModel(acpSessionId, target.acpModelId))
      return target.acpModelId
    }
    const level = target.thoughtLevel
    if (!familyDefault && level) {
      // The base has changed even if the second setting is rejected.
      if (session?.proc === proc && session.acpSessionId === acpSessionId) session.lastModelId = undefined
      await attempt(() => proc.setConfigOption(acpSessionId, "thought_level", level))
    }
    return preferred
  }

  private async trackWarmedIdle(sessionID: string): Promise<void> {
    if (this.disposed) return
    const s = this.sessions.get(sessionID)
    // Only genuinely idle warmed sessions count: an in-flight start, a live
    // turn, a foreground reservation, a dead proc, or a torn-down session
    // means there's nothing to bound.
    if (!s || this.isSessionBusy(s) || !s.proc || s.proc.isClosed || !s.acpSessionId) return
    this.untrackWarmedIdle(sessionID)
    this.warmedIdleSessions.push(sessionID)
    while (this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS) {
      const victimID = this.warmedIdleSessions.find((id) => {
        const v = this.sessions.get(id)
        return Boolean(v && !this.isSessionBusy(v) && v.proc && !v.proc.isClosed)
      })
      if (!victimID) break
      this.untrackWarmedIdle(victimID)
      try {
        await this.parkSessionProc(victimID)
      } catch {}
    }
  }

  private untrackWarmedIdle(sessionID: string): void {
    const idx = this.warmedIdleSessions.indexOf(sessionID)
    if (idx !== -1) this.warmedIdleSessions.splice(idx, 1)
  }

  private releaseSessionLease(acpSessionId: string | undefined, exclude?: BridgeSession): void {
    if (!acpSessionId) return
    for (const other of this.sessions.values()) {
      if (other !== exclude && other.acpSessionId === acpSessionId) return
    }
    this.sessionLease.release(acpSessionId)
  }

  getState(sessionID: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    const cwd = s?.cwd ?? this.defaultCwd
    const resolved = resolveEffectivePassthroughMcps(this.mcpPassthroughHost, cwd)
    if (s) {
      ensureFreshDescriptors(this.mcpPassthroughHost, s, resolved)
    }
    const availableMcpServers: AcpMcpServerSummary[] = resolved.entries.map((entry) => ({
      name: entry.name,
      type: entry.config.type,
      disabled: entry.disabled,
      enabled: entry.effectiveEnabled,
      ...(entry.duplicateOf ? { duplicateOf: entry.duplicateOf } : {}),
      ...(entry.skippedByDedup ? { skippedByDedup: true } : {}),
      ...(entry.effectiveEnabled && this.mcpRelay.isHttpProxyAuthRequired(entry.name)
        ? { authRequired: true }
        : {}),
    }))
    const passthroughMcpServers =
      resolved.mode === "manual" ? [...this.passthroughMcpNames].sort() : [...resolved.effectiveNames]
    return {
      sessionID,
      mode: s?.mode ?? this.pluginConfig.defaultMode,
      codeModeEnabled: s?.codeModeEnabled ?? true,
      starting: Boolean(s?.startLock),
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId && s.lostAcpSessionId !== s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      modelCount: this.catalog.length,
      relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
      lastError: s?.lastError ?? null,
      cooldownUntil: this.activeCooldownForSession(s)?.until ?? null,
      sandboxEnabled: this.pluginConfig.sandbox,
      extraDirs: normalizeExtraDirs(this.pluginConfig.extraDirs, cwd),
      mcpPassthroughMode: resolved.mode,
      agyMcpCount: resolved.agyServers.length,
      passthroughMcpServers,
      availableMcpServers,
      planTier: this.planTier,
      contextUsage: s?.contextUsage ?? null,
    }
  }

  async setMode(sessionID: string, mode: AcpMode): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    const prevTurbo = s.mode === "turbo"
    const nextTurbo = mode === "turbo"
    const liveProcTurbo = s.proc && !s.proc.isClosed ? this.procTurboFlag.get(s.proc) : undefined
    const needsRespawn =
      (liveProcTurbo !== undefined && liveProcTurbo !== nextTurbo) ||
      (prevTurbo !== nextTurbo && Boolean(s.proc || s.startLock || s.acpSessionId))
    s.mode = mode
    if (needsRespawn) {
      // `--dangerously-skip-permissions` is a process-level launch flag on
      // `agy acp`, so crossing into/out of Turbo (even after a mid-session
      // `current_mode_update` such as "plan") respawns cleanly with handoff.
      await this.resetSession(sessionID)
      s.pendingFreshHandoff = true
      this.notifyChanged(sessionID)
      return this.getState(sessionID)
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      const owner = { proc: s.proc, acpSessionId: s.acpSessionId, generation: s.startGeneration }
      try {
        const wireMode = mode === "turbo" ? "default" : mode
        await owner.proc.setMode(owner.acpSessionId, wireMode)
      } catch (err) {
        if (this.ownsAcpSession(s, owner)) {
          if (isAcpSessionNotFound(err)) this.markAcpSessionLost(s, owner)
          s.lastError = err instanceof Error ? err.message : String(err)
        }
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async setCodeMode(sessionID: string, codeModeEnabled: boolean): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.codeModeEnabled = codeModeEnabled
    ensureFreshDescriptors(this.mcpPassthroughHost, s)
    // Reset ACP session so agy re-fetches MCP tools/list cleanly on next turn
    await this.resetSession(sessionID)
    s.pendingFreshHandoff = true
    return this.getState(sessionID)
  }

  private async applyLaunchMode(proc: AcpProcess, id: string, mode: AcpMode, required = false): Promise<void> {
    try {
      // Turbo uses the process flag for approvals; agy's auto mode also changes terminal sandboxing.
      await proc.setMode(id, mode === "turbo" ? "default" : mode)
    } catch (err) {
      if (required || isAcpSessionNotFound(err)) throw err
    }
  }

  private async teardownSession(
    sessionID: string,
    opts: {
      readonly disposeProc: boolean
      readonly preserveAcpSession?: boolean
      readonly expectedOwner?: string
      readonly interruptReason: string
      readonly postReset?: {
        readonly pendingFreshHandoff?: boolean
        readonly pendingRevertFork?: boolean
        readonly revertForkBaseline?: RevertForkBaseline
      }
    },
  ): Promise<SessionPublicState> {
    const s = this.sessions.get(sessionID)
    if (s) {
      // Publish a completion barrier BEFORE doing anything async: joiners in
      // ensureAcpSession (and its stale-start retry) await this lock, so a
      // replacement session never reads storage or spawns until our cleanup —
      // including runStorageRemove below — has fully finished.
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      this.untrackWarmedIdle(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        s.startGeneration++
        if (opts.disposeProc || opts.postReset?.pendingRevertFork) clearPromptInputs(s)
        if (!opts.preserveAcpSession) {
          s.completedAcpTurn = undefined
          if (opts.disposeProc && s.forkPending) s.forkResolved = true
        }
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        if (opts.disposeProc || s.activeTurn) {
          await this.handleInterrupt(sessionID, opts.interruptReason, {
            skipProcCancel: opts.disposeProc,
          })
        }
        const prevAcpSid = s.acpSessionId
        const prevLostAcpSid = s.lostAcpSessionId
        if (opts.disposeProc) {
          this.clearNativeSwarm(s)
          const proc = s.proc
          if (!opts.preserveAcpSession) {
            s.acpSessionId = undefined
          }
          if (proc) {
            await this.disposeProcWithoutCancel(proc, { owner: s })
          }
          for (const pendingOp of [s.compactingPromise, s.nativeUsagePromise]) {
            if (pendingOp) await awaitWithTimeout(pendingOp, SETTLING_PROMPT_TIMEOUT_MS)
          }
          s.lostAcpSessionId = undefined
        } else {
          if ((s.compactingNative || s.nativeUsageCapture) && s.proc && !s.proc.isClosed && s.acpSessionId) {
            try {
              s.proc.cancel(s.acpSessionId)
            } catch {}
          }
          for (const pendingOp of [s.compactingPromise, s.nativeUsagePromise]) {
            if (pendingOp) await awaitWithTimeout(pendingOp, SETTLING_PROMPT_TIMEOUT_MS)
          }
          const settling = s.settlingPrompt
          if (settling && (await awaitWithTimeout(settling, SETTLING_PROMPT_TIMEOUT_MS))) {
            const wedged = s.proc
            if (wedged) await this.disposeProcWithoutCancel(wedged, { owner: s })
            s.acpSessionId = undefined
            s.systemPromptAppendSupported = undefined
            if (s.settlingPrompt === settling) s.settlingPrompt = undefined
          }
          if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            try {
              await s.proc.closeSession(s.acpSessionId)
            } catch {}
          }
        }
        const preservedId =
          opts.preserveAcpSession &&
          !s.deferHandoffStorage &&
          !s.pendingFreshHandoff &&
          !(s.forkPending && !s.forkResolved) &&
          !s.pendingRevertFork
            ? (prevAcpSid ?? (await this.runStorageGet(sessionID)))
            : undefined
        if (preservedId && preservedId !== prevLostAcpSid) {
          this.releaseSessionLease(prevAcpSid, s)
          s.acpSessionId = prevAcpSid
          s.acpToolsSignature = undefined
          s.systemPromptAppendSupported = undefined
          s.acpAttachedServerNames = undefined
          s.acpRelayName = undefined
          s.nativeCompactSupported = undefined
          s.nativeUsageSupported = undefined
          s.lastModelId = undefined
          s.lastError = null
          s.pendingDesyncReset = undefined
          s.settlingPrompt = undefined
          this.untrackWarmedIdle(sessionID)
        } else {
          s.completedAcpTurn = undefined
          this.clearNativeSwarm(s)
          if (opts.disposeProc && s.forkPending) s.forkResolved = true
          this.clearBoundAcpState(s)
          this.releaseSessionLease(prevAcpSid, s)
          s.lastError = null
          s.pendingFreshHandoff = opts.postReset?.pendingFreshHandoff ? true : undefined
          s.pendingRevertFork = opts.postReset?.pendingRevertFork ? true : undefined
          s.revertForkBaseline = opts.postReset?.revertForkBaseline
          s.deferHandoffStorage = undefined
          s.pendingDesyncReset = undefined
          s.pendingPreambleSessionId = undefined
          s.settlingPrompt = undefined
          s.contextUsage = undefined
          clearNativeCompactState(s)
          this.untrackWarmedIdle(sessionID)
          await this.runStorageRemove(sessionID, opts.expectedOwner)
        }
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async resetSession(sessionID: string): Promise<SessionPublicState> {
    return this.teardownSession(sessionID, {
      disposeProc: true,
      interruptReason: "Session reset by user",
    })
  }

  async deleteSession(sessionID: string): Promise<void> {
    await this.resetSession(sessionID)
    const s = this.sessions.get(sessionID)
    if (
      s &&
      !s.activeTurn &&
      !s.startLock &&
      !(s.foregroundCount ?? 0) &&
      !(s.foregroundTurnCount ?? 0)
    ) {
      this.sessions.delete(sessionID)
    }
    this.notifyChanged(sessionID)
  }

  /**
   * Soft reset for model-switch handoffs: closes the old ACP session
   * server-side but KEEPS the live `agy` proc (no respawn, no re-auth).
   * The next turn creates a fresh ACP session on the same proc with the
   * current tools and restores history via the plain-text handoff.
   * Full `resetSession` (proc dispose) remains for user resets, mode flips,
   * and error recovery.
   */
  async softResetForHandoff(
    sessionID: string,
    options?: {
      readonly expectedOwner?: string
      readonly pendingFreshHandoff?: boolean
      readonly pendingRevertFork?: boolean
      readonly revertForkBaseline?: RevertForkBaseline
    },
  ): Promise<SessionPublicState> {
    return this.teardownSession(sessionID, {
      disposeProc: false,
      interruptReason: "Session reset for handoff",
      postReset: options,
      expectedOwner: options?.expectedOwner,
    })
  }

  /**
   * Runs `agy acp`'s built-in `/usage` command (`agy >= 1.5.31`) against an
   * already-live, idle ACP session without making a model call. Returns live
   * session context usage, cumulative token counts, and refreshed account quota.
   * Returns `null` when no live idle session supports `/usage` (or on failure),
   * allowing `/agy-usage` to fall back cleanly to `agy usage --json`.
   */
  async queryNativeUsage(
    sessionID: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<{ readonly markdown: string; readonly summary: string } | null> {
    return runQueryNativeUsage(this.compactionHost, sessionID, options)
  }

  contextDiagnostics(sessionID: string): string {
    return formatContextDiagnostics(this.sessions.get(sessionID))
  }

  /** Background preparation does not publish this event; adoption does. */
  handleCompactionEnded(
    sessionID: string,
    summary: string,
    model?: { readonly providerID?: string; readonly id?: string; readonly variant?: string },
  ): Promise<void> {
    return runHandleCompactionEnded(this.compactionHost, sessionID, summary, model)
  }

  async compactSession(
    sessionID: string,
    options: CompactSessionOptions,
  ): Promise<CompactSessionResult> {
    return runCompactSession(this.compactionHost, sessionID, options)
  }

  private cancelPendingPermissions(turn: ActiveTurn): void {
    if (!turn.pendingPermissionCancels || turn.pendingPermissionCancels.size === 0) return
    const cancels = [...turn.pendingPermissionCancels]
    turn.pendingPermissionCancels.clear()
    for (const cancel of cancels) {
      try {
        cancel()
      } catch {}
    }
  }

  private settleMcpCall(turn: ActiveTurn, call: PendingMcpCall, result: McpCallToolResult | string): void {
    if (!turn.pendingMcpCalls.delete(call.toolCallId)) return
    try { call.abortCleanup?.() } catch {}
    call.resolve(typeof result === "string" ? { content: [{ type: "text", text: result }], isError: true } : result)
  }

  private rejectUnsentCalls(turn: ActiveTurn): void {
    for (const [id, call] of turn.pendingMcpCalls) {
      if (turn.dispatchedCallIds.has(id) || (call.userQuestion && !isTurnClosing(turn))) continue
      this.settleMcpCall(turn, call, "Turn ended before OpenCode tool dispatch.")
    }
  }

  private drainTurnPendingResources(turn: ActiveTurn, message: string): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    this.clearIdleTextFlushTimer(turn)
    this.clearSteerBackgroundCheckTimer(turn)
    turn.subagentWatcher?.dispose()
    turn.subagentWatcher = undefined
    this.cancelPendingPermissions(turn)
    turn.pendingQuestionCalls?.clear()
    turn.pendingSteers?.clear()
    turn.queuedInput = undefined
    turn.heldRelayBatch = undefined
    turn.pendingSwarmActions?.clear()
    turn.resumeRelay = undefined
    for (const call of turn.pendingMcpCalls.values()) {
      this.settleMcpCall(turn, call, message)
    }
    turn.dispatchedCallIds.clear()
    turn.relayDrained?.()
  }

  private clearSteerBackgroundCheckTimer(turn: ActiveTurn): void {
    if (turn.steerBackgroundCheckTimer) {
      clearTimeout(turn.steerBackgroundCheckTimer)
      turn.steerBackgroundCheckTimer = undefined
    }
  }

  private refreshBackgroundCommands(s: BridgeSession, turn: ActiveTurn): boolean {
    let awaitingCommand = false
    for (const [id, name] of turn.activeNativeTools) {
      if ((name !== "bash" && name !== "acp_run_command") || turn.backgroundCommands?.has(id)) continue
      observeToolStep(this.usageHost, s, turn, id, true)
      if (!turn.backgroundCommands?.has(id)) awaitingCommand = true
    }
    return awaitingCommand
  }

  private canNativeSteerBase(
    s: BridgeSession,
    turn: ActiveTurn,
    queued: ActiveTurn["queuedInput"] = turn.queuedInput,
    ignorePendingSteers = false,
  ): boolean {
    return Boolean(
      queued?.input.canSteer &&
        supportsAcpNativeSteer(turn.proc.agentVersion) &&
        this.isSteerEnabled() &&
        !this.reloadDraining &&
        this.ownsTurn(s, turn) &&
        s.lostAcpSessionId !== turn.acpSessionId &&
        !turn.promptSettled &&
        !isTurnClosing(turn) &&
        !turn.sawTrajectoryDesyncError &&
        (ignorePendingSteers || !turn.pendingSteers.size) &&
        queued.modelID === turn.activeModelID &&
        queued.variant === turn.activeVariant &&
        !this.cooldownForModel(queued.modelID),
    )
  }

  private canNativeSteerQueued(
    s: BridgeSession,
    turn: ActiveTurn,
    queued: ActiveTurn["queuedInput"] = turn.queuedInput,
  ): boolean {
    return Boolean(turn.controller && this.canNativeSteerBase(s, turn, queued))
  }

  private canPreDispatchRelaySteer(
    s: BridgeSession,
    turn: ActiveTurn,
    queued: ActiveTurn["queuedInput"],
    heldIds: ReadonlySet<string>,
    opts?: { readonly ignorePendingSteers?: boolean; readonly requireController?: boolean },
  ): boolean {
    if (!this.canNativeSteerBase(s, turn, queued, opts?.ignorePendingSteers)) return false
    if (opts?.requireController && !turn.controller) return false
    if (hasBlockingNativeTools(turn) || hasPendingInteraction(turn)) return false
    let liveHeldCount = 0
    for (const id of heldIds) {
      const call = turn.pendingMcpCalls.get(id)
      if (!call) continue
      if (call.userQuestion) return false
      liveHeldCount++
    }
    if (liveHeldCount === 0 || turn.pendingMcpCalls.size !== liveHeldCount) return false
    return turn.activeRelayedTools.size <= liveHeldCount
  }

  private visitPromotedSteerIds(
    input: PromptInput,
    hasPending: () => boolean,
    onId: (id: string) => void,
    onClearAllPending: () => void,
  ): void {
    if (input.active.length || input.ambiguousPrefix) {
      onId("")
      if (!input.inputsById.size) onClearAllPending()
    }
    for (const id of input.inputsById.keys()) onId(id)
    if (input.context && hasPending()) {
      for (const msg of input.context) onId(msg.id)
    }
  }

  private wouldRetireAllPendingSteers(turn: ActiveTurn, input: PromptInput): boolean {
    if (!turn.pendingSteers.size) return true
    const remaining = new Set(turn.pendingSteers)
    this.visitPromotedSteerIds(
      input,
      () => remaining.size > 0,
      (id) => remaining.delete(id),
      () => remaining.clear(),
    )
    return remaining.size === 0
  }

  private scheduleSteerBackgroundCheck(s: BridgeSession, turn: ActiveTurn): void {
    if (
      turn.steerBackgroundCheckTimer ||
      this.disposed ||
      isTurnClosing(turn) ||
      turn.promptSettled ||
      turn.awaitingSteer ||
      resolveTurnSteerMode(s, turn) === "queue" ||
      turn.pendingMcpCalls.size > 0
    ) {
      return
    }
    turn.steerBackgroundCheckTimer = setTimeout(() => {
      turn.steerBackgroundCheckTimer = undefined
      if (
        this.disposed ||
        !this.ownsTurn(s, turn) ||
        isTurnClosing(turn) ||
        turn.promptSettled ||
        turn.awaitingSteer ||
        resolveTurnSteerMode(s, turn) === "queue"
      ) {
        return
      }
      this.maybeTriggerDeferredSteer(s, turn)
    }, this.backgroundCommandPollMs)
    turn.steerBackgroundCheckTimer.unref?.()
  }

  private maybeTriggerDeferredSteer(s: BridgeSession, turn: ActiveTurn): boolean {
    const hasInboxSteer = turn.pendingSteers.size > 0
    const hasQueuedSteer = !hasInboxSteer && this.canNativeSteerQueued(s, turn)
    if ((!hasInboxSteer && !hasQueuedSteer) || s.activeTurn !== turn || isTurnClosing(turn) ||
      turn.promptSettled || turn.awaitingSteer || this.disposed) {
      return false
    }
    if (resolveTurnSteerMode(s, turn) === "queue") return false
    const awaitingCommand = hasBlockingNativeTools(turn) ? this.refreshBackgroundCommands(s, turn) : false
    if (hasBlockingToolsForSteer(s, turn)) {
      if (awaitingCommand && !turn.pendingMcpCalls.size) {
        this.scheduleSteerBackgroundCheck(s, turn)
      }
      return false
    }
    this.clearSteerBackgroundCheckTimer(turn)
    if (hasInboxSteer) {
      void this.advanceSteer(s, turn)
      return true
    }
    turn.resumeRelay?.(true)
    return true
  }

  private onRelayedToolsChanged(s: BridgeSession, turn: ActiveTurn): void {
    if (!turn.activeRelayedTools.size) turn.relayDrained?.()
    this.maybeTriggerDeferredSteer(s, turn)
  }

  private retirePromotedSteers(s: BridgeSession, turn: ActiveTurn, input: PromptInput): void {
    // A context lookup can still be reading the pre-promotion window. Retire
    // its ticket together with the inbox ID, even before inbox.delivered.
    this.visitPromotedSteerIds(
      input,
      () => Boolean(turn.pendingSteers.size || s.checkingSteers?.size),
      (id) => {
        s.checkingSteers?.delete(id)
        turn.pendingSteers.delete(id)
      },
      () => turn.pendingSteers.clear(),
    )
  }

  clearStartupSteer(sessionID: string, inboxID: string): void {
    const s = this.sessions.get(sessionID)
    s?.checkingSteers?.delete(inboxID)
    s?.startupSteers?.delete(inboxID)
    const turn = s?.activeTurn
    if (turn) {
      const removed = turn.pendingSteers.delete(inboxID)
      if (!turn.pendingSteers.size) {
        if (this.canNativeSteerQueued(s, turn)) {
          if (removed) setImmediate(() => this.maybeTriggerDeferredSteer(s, turn))
        } else {
          this.clearSteerBackgroundCheckTimer(turn)
        }
      }
    }
  }

  /**
   * Handles OpenCode `steer` inbox notifications (`session.inbox.enqueued` /
   * `session.inbox.delivery.changed` with `delivery === "steer"`).
   *
   * - Before dispatch: yield the step to OpenCode once setup completes so it
   *   can deliver all pending user input together, without starting stale work.
   * - When native async work is active (in-flight detached `bash` commands,
   *   `schedule` / `swarm_wait`, per-turn native subagent / workflow / swarm
   *   calls, or live cross-turn `/swarm` workers):
   *   - On `agy >= 1.5.0` (`native` steer mode): never calls `session/cancel`.
   *     Yields only the OpenCode step once foreground blocking tools, relayed
   *     calls, and approvals/forms settle, then delivers the follow-up through
   *     a second native `session/prompt` so background tasks, Swarm workers,
   *     and subagents keep running cleanly. Repeated steers stay deferred;
   *     Stop/Esc (`handleInterrupt`) is the explicit cancellation control.
   *   - On older or unidentified `agy` (`< 1.5.0`): child-spawning delegation
   *     and live `/swarm` defer until `end_turn` (`queue` mode); passive waits
   *     stay cancellable so users are not trapped waiting for a long timer.
   * - Otherwise (plain single-agent turn, `cancel` mode): cancels the current
   *   in-flight generation and continues on the same live `acpSessionId`,
   *   deferring the first steer while foreground tools are in flight (and
   *   automatically flipping to `native` if a foreground `bash` detaches to
   *   background) while allowing a second distinct steer to cancel immediately.
   */
  async handleSteer(sessionID: string, inboxID = ""): Promise<void> {
    if (!this.pluginConfig.steerEnabled || this.disposed) return
    const s = this.sessions.get(sessionID)
    if (!s) return
    const inbox = s.activeTurn?.pendingSteers ?? s.startupSteers
    if (!inbox || (inboxID && inbox.has(inboxID))) return

    if (inboxID) {
      const checks = s.checkingSteers ??= new Map()
      const ticket = Symbol()
      checks.set(inboxID, ticket)
      const ctx = await this.readSessionContext(sessionID)
      if (checks.get(inboxID) !== ticket) return
      checks.delete(inboxID)
      if (ctx?.some((m) => m.id === inboxID)) return
      if (this.disposed || this.sessions.get(sessionID) !== s) return
    }

    const turn = s.activeTurn
    if (!turn) {
      if (s.startupSteers === inbox) inbox.add(inboxID)
      return
    }
    if (turn.pendingSteers !== inbox || isTurnClosing(turn) ||
        (inboxID && inbox.has(inboxID))) return
    if (turn.promptSettled) {
      if (turn.queuedInput || (turn.awaitingSteer && inboxID)) inbox.add(inboxID)
      return
    }

    if (turn.awaitingSteer) {
      if (inboxID) inbox.add(inboxID)
      return
    }
    // Wait for an in-flight pre-dispatch relay handoff to finish releasing
    // completed MCP tool results before evaluating cancellation.
    if (turn.heldRelayBatch) {
      inbox.add(inboxID)
      return
    }
    const awaitingCommand = resolveTurnSteerMode(s, turn) !== "queue" && hasBlockingNativeTools(turn)
      ? this.refreshBackgroundCommands(s, turn)
      : false
    // Re-evaluate after refreshBackgroundCommands in case a foreground bash
    // command detached to background and switched this turn to native mode.
    const steerMode = resolveTurnSteerMode(s, turn)
    if (hasBlockingToolsForSteer(s, turn) && (!inbox.size || steerMode !== "cancel")) {
      inbox.add(inboxID)
      if (awaitingCommand && steerMode !== "queue" && !turn.pendingMcpCalls.size) {
        this.scheduleSteerBackgroundCheck(s, turn)
      }
      return
    }

    await this.advanceSteer(s, turn)
  }

  private async advanceSteer(s: BridgeSession, turn: ActiveTurn): Promise<void> {
    if (isTurnClosing(turn) || turn.promptSettled || !this.ownsTurn(s, turn)) return
    const steerMode = resolveTurnSteerMode(s, turn)
    if (steerMode !== "cancel") {
      // Native steer (agy >= 1.5.0) sends a second session/prompt on the same
      // live turn without cancelling thinking, tools, background tasks, or
      // subagents. Yield only the OpenCode step so the next SDK request
      // supplies the final, possibly edited input.
      if (!turn.controller || steerMode !== "native") return
      this.clearSteerBackgroundCheckTimer(turn)
      turn.awaitingSteer = true
      turn.pendingSteers.clear()
      this.closeOpenBlocks(turn)
      this.settleOpenNativeToolsBeforeStepClose(turn)
      this.emitPart(turn, {
        type: "finish",
        finishReason: steeredFinishReason(Boolean(turn.stepHasVisibleOutput)),
        usage: consumeIntermediateStepUsage(this.usageHost, s, turn),
        ...ACP_STREAM_META,
      })
      try { this.detachController(turn)?.close() } catch {}
      return
    }
    if (turn.queuedInput) s.steeredInput = { input: turn.queuedInput.input, generation: turn.acpGeneration }
    turn.finished = true
    this.drainTurnPendingResources(turn, "Turn steered by user.")
    try { turn.proc.cancel(turn.acpSessionId) } catch {}
    // Allow agy to settle the cancelled prompt and publish its final usage.
    if (turn.promptPromise && !turn.promptSettled) {
      await awaitWithTimeout(turn.promptPromise, STEER_CANCEL_SETTLE_TIMEOUT_MS, true)
    }
    if (turn.controller) {
      this.closeOpenBlocks(turn)
      this.finishUnconfirmedNativeTools(turn, {
        status: "cancelled",
        message: "Tool call cancelled by user steer.",
      })
      this.emitPart(turn, {
        type: "finish",
        finishReason: steeredFinishReason(Boolean(turn.stepHasVisibleOutput)),
        usage: this.ownsTurn(s, turn) ? resolveTurnUsage(this.usageHost, s, turn) : buildUsage(),
        ...ACP_STREAM_META,
      })
    }
    try { this.detachController(turn)?.close() } catch {}
    if (s.activeTurn === turn) s.activeTurn = undefined
    this.notifyChanged(s.sessionID)
  }

  async handleInterrupt(
    sessionID: string,
    reason = "Cancelled",
    opts?: { readonly skipProcCancel?: boolean },
  ): Promise<void> {
    const s = this.sessions.get(sessionID)
    s?.startupSteers?.clear()
    s?.checkingSteers?.clear()
    if (s) {
      s.steeredInput = undefined
      s.completedAcpTurn = undefined
      this.clearNativeSwarm(s)
      s.interruptGeneration = (s.interruptGeneration ?? 0) + 1
    }
    if (!s) return
    if (!s.activeTurn) {
      // Allow Stop / Esc to abort an in-flight native `/compact` prompt instead
      // of hanging up to `NATIVE_COMPACT_TIMEOUT_MS`.
      if (!opts?.skipProcCancel && s.compactingNative && s.proc && !s.proc.isClosed && s.acpSessionId) {
        try {
          s.proc.cancel(s.acpSessionId)
        } catch {}
      }
      return
    }
    const turn = s.activeTurn
    const shouldCancel = !turn.finished && !opts?.skipProcCancel && !turn.promptSettled
    turn.finished = true
    this.drainTurnPendingResources(turn, reason)

    // Keep the controller attached so finishControllerWithError can send the error and close it.
    if (shouldCancel && s.proc === turn.proc && !turn.proc.isClosed && s.acpSessionId === turn.acpSessionId) {
      try {
        turn.proc.cancel(turn.acpSessionId)
      } catch {}
    }
    this.finishControllerWithError(turn, new Error(reason))
    if (s.activeTurn === turn) s.activeTurn = undefined
    this.notifyChanged(sessionID)
  }

  private async disposeWedgedSettlingProc(
    s: BridgeSession,
    settlingProc: AcpProcess,
    settlingGeneration: number,
    settling: Promise<void>,
  ): Promise<void> {
    if (
      !settlingProc ||
      settlingProc.isClosed ||
      s.proc !== settlingProc ||
      s.startGeneration !== settlingGeneration ||
      s.settlingPrompt !== settling
    ) {
      return
    }
    const wedgedAcpSid = s.acpSessionId
    this.intentionallyDisposed.add(settlingProc)
    this.activeProcs.delete(settlingProc)
    this.clearBoundAcpState(s, { clearProc: true })
    s.lastError =
      "Previous Antigravity prompt did not settle in time; started a fresh session."
    // Await the removal so the replacement session below never
    // resumes the wedged id, even if storage is slow.
    await this.runStorageRemove(s.sessionID)
    await this.disposeSupersededProc(settlingProc)
    this.releaseSessionLease(wedgedAcpSid, s)
    if (s.settlingPrompt === settling) s.settlingPrompt = undefined
  }

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
    toolFallback?: { readonly status: "cancelled" | "failed"; readonly message: string },
  ): void {
    turn.finished = true
    this.drainTurnPendingResources(turn, text)

    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn, toolFallback)
    const textId = `t_${++turn.partSeq}`
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    this.emitPart(turn, {
      type: "text-start",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "text-delta",
      id: textId,
      delta: text,
    })
    this.emitPart(turn, {
      type: "text-end",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: resolveTurnUsage(this.usageHost, s, turn),
      ...meta,
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
  }

  /**
   * Graceful shutdown used when the host reloads the plugin (e.g. config
   * update): stop accepting new turns, let in-flight turns and tool calls
   * finish naturally for up to `graceMs`, then dispose whatever remains.
   */
  async disposeForReload(graceMs = resolvePluginReloadGraceMs()): Promise<void> {
    if (this.disposed) return this.disposeAll()
    if (this.reloadDisposePromise) return this.reloadDisposePromise
    this.reloadDraining = true
    this.reloadDisposePromise = (async () => {
      if (graceMs > 0) {
        const deadline = Date.now() + graceMs
        while (!this.disposed && Date.now() < deadline) {
          const busy = [...this.sessions.values()].some(
            (s) =>
              Boolean(s.activeTurn) ||
              (s.foregroundCount ?? 0) > 0 ||
              (s.foregroundTurnCount ?? 0) > 0 ||
              Boolean(s.compactingPromise) ||
              Boolean(s.nativeUsagePromise),
          )
          if (!busy) break
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))),
          )
        }
      }
      await this.disposeAll()
    })()
    return this.reloadDisposePromise
  }

  async disposeAll(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.disposePromise = this.finalizeDispose()
    return this.disposePromise
  }

  private async finalizeDispose(): Promise<void> {
    process.removeListener("exit", this.onProcessExit)
    // Let an in-flight spare warm settle, then dispose it so zero orphan procs leak.
    const warmLock = this.warmSpareLock
    if (warmLock) {
      try {
        await warmLock
      } catch {}
    }
    const spare = this.warmSpare
    if (spare) {
      this.warmSpare = undefined
      await this.disposeSupersededProc(spare.proc)
    }
    const snapshot = [...this.sessions.values()]
    for (const s of snapshot) {
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin reloaded (e.g. file saved during development) — agy sessions were torn down. Send a new message to continue; history restores via text handoff.",
          "plugin_unloaded",
          true,
          PLUGIN_RELOAD_TOOL_FALLBACK,
        )
      }
    }
    const disposeJobs: Promise<void>[] = []
    for (const s of snapshot) {
      if (s.proc) {
        const proc = s.proc
        s.acpSessionId = undefined
        disposeJobs.push(this.disposeProcWithoutCancel(proc, { owner: s }))
      }
    }
    await Promise.allSettled(disposeJobs)
    const remaining = [...this.activeProcs]
    await Promise.allSettled(remaining.map((proc) => this.disposeProcWithoutCancel(proc)))
    await Promise.allSettled(
      snapshot.flatMap((s) => [s.promptStorageWrite, s.lostStorageCleanup, s.contextSyncWrite]),
    )
    this.activeProcs.clear()
    this.sessions.clear()
    this.warmedIdleSessions.length = 0
    this.sessionLease.releaseAll()
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private notifyChanged(sessionID: string): void {
    try {
      this.onStateChanged?.(sessionID)
    } catch {}
  }

  private async runStorageGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runStorageSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  private async readReadyFork(sessionID: string): Promise<unknown> {
    try {
      return await Effect.runPromise(this.ctx.storage.get(`${FORK_STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {
      return undefined
    }
  }

  private async persistReadyFork(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(this.ctx.storage.set(`${FORK_STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId))
    } catch {}
  }

  private async runStorageRemove(sessionID: string, expectedOwner?: string): Promise<void> {
    const session = this.sessions.get(sessionID)
    const generation = session?.startGeneration
    // Snapshot pending writes before the first await: lostStorageCleanup may
    // be assigned to this very call, and draining context-sync first could
    // otherwise make it await itself.
    const pendingWrites = [
      session?.promptStorageWrite,
      session?.lostStorageCleanup,
      session?.contextSyncWrite,
    ]
    await Promise.allSettled(pendingWrites)
    if (expectedOwner && (
      await this.runStorageGet(sessionID) !== expectedOwner ||
      this.sessions.get(sessionID) !== session ||
      session?.startGeneration !== generation ||
      (session?.acpSessionId && session.acpSessionId !== expectedOwner)
    )) return
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
    if (session?.forkNeedsStorageProof) {
      try {
        await Effect.runPromise(this.ctx.storage.remove(`${FORK_STORAGE_KEY_PREFIX}${sessionID}`))
      } catch {}
    }
  }

  private async runPreambleDeliveredGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(
        this.ctx.storage.get(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runPreambleDeliveredSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  private async prepareAcpSessionLaunch(
    s: BridgeSession,
    proc: AcpProcess,
    opts?: {
      readonly swallowRelayStartError?: boolean
      readonly extraDirs?: readonly string[]
    },
  ): Promise<{
    readonly mcpServers: AcpMcpServer[]
    readonly additionalDirectories: readonly string[] | undefined
    readonly systemPromptAppend: string | undefined
    readonly eagerMcpServers: readonly string[] | undefined
    readonly forceAllToolsEager: boolean
    readonly appliedSignature: string
    readonly appliedApiInstructions: ReadonlyMap<string, string> | undefined
    readonly appliedApiFromLiveList: boolean
    readonly observedApiVersion: number
    readonly effectiveCodeModeCatalog: string | undefined
    readonly attachedServerNames: readonly string[]
    readonly relayName?: string
  }> {
    s.systemPromptAppendSupported = procSupportsSystemPromptAppend(proc)
    const resolvedDirs = procSupportsAdditionalDirectories(proc)
      ? (opts?.extraDirs ?? await this.resolveSessionExtraDirs(s.cwd))
      : undefined
    const additionalDirectories =
      resolvedDirs && resolvedDirs.length > 0 ? resolvedDirs : undefined
    const resolvedMcps = resolveEffectivePassthroughMcps(this.mcpPassthroughHost, s.cwd)
    ensureFreshDescriptors(this.mcpPassthroughHost, s, resolvedMcps)
    const mountOc = shouldMountOcRelay(s)
    const needHttpProxy = hasActiveHttpPassthrough(resolvedMcps)
    if ((mountOc || needHttpProxy) && !this.mcpRelay.isStarted()) {
      if (opts?.swallowRelayStartError) {
        try {
          await this.mcpRelay.start()
        } catch {}
      } else {
        await this.mcpRelay.start()
      }
    }
    let relayUrl = ""
    if (mountOc) {
      try {
        // agy caches tools/list by server URL across session/close + new on
        // the same process, including an empty list from a warm session.
        relayUrl = `${this.mcpRelay.urlForSession(s.sessionID)}?launch=${randomUUID()}`
      } catch {}
    }
    const { mcpServers, relayName } = buildMcpServersForSession(
      this.mcpPassthroughHost,
      s.cwd,
      proc,
      relayUrl,
      resolvedMcps,
    )
    const eagerMcpServers = this.eagerMcpServersForLaunch(mcpServers, relayName)
    const forceAllToolsEager = this.pluginConfig.forceAllToolsEager
    const observedApiVersion = s.apiInstructionsVersion
    const resolvedApi =
      s.codeModeEnabled && s.systemPromptAppendSupported
        ? await resolveCurrentApiInstructions(this.ctx, s)
        : undefined
    const appliedApiInstructions = resolvedApi?.entries
    const appliedApiFromLiveList = resolvedApi?.fromLiveList ?? false
    const systemPromptAppend = systemPromptAppendForSession(s, proc, appliedApiInstructions)
    const appliedSignature = acpToolsSignatureForSession(this.mcpPassthroughHost, s)
    return {
      mcpServers,
      additionalDirectories,
      systemPromptAppend,
      eagerMcpServers,
      forceAllToolsEager,
      appliedSignature,
      appliedApiInstructions,
      appliedApiFromLiveList,
      observedApiVersion,
      effectiveCodeModeCatalog: s.codeModeEnabled
        ? s.contextSnapshot?.effectiveCodeModeCatalog
        : undefined,
      relayName,
      attachedServerNames: mcpServers.map((srv) => srv.name).filter((name) => name !== relayName),
    }
  }

  private buildNewSessionParams(
    s: BridgeSession,
    launch: Awaited<ReturnType<SessionBridgeManager["prepareAcpSessionLaunch"]>>,
  ) {
    return {
      cwd: s.cwd,
      ...(launch.additionalDirectories
        ? { additionalDirectories: launch.additionalDirectories }
        : {}),
      mcpServers: launch.mcpServers,
      ...(launch.systemPromptAppend ? { systemPromptAppend: launch.systemPromptAppend } : {}),
      ...(launch.eagerMcpServers ? { eagerMcpServers: launch.eagerMcpServers } : {}),
      ...(launch.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
    }
  }

  /**
   * Creates a fresh 0-turn ACP session on `proc` and, if a remote HTTP MCP
   * proxy trips 401 (OAuth required) while `agy` attaches `mcpServers`,
   * recreates it once with the refreshed catalog so Turn 1 sees restored tools.
   * When `strictLease` is enabled (in-place refresh), also rejects IDs already
   * leased locally or by another process and retries once for an isolated ID.
   */
  private async createNewSessionWithAuthRetry(
    s: BridgeSession,
    proc: AcpProcess,
    initialLaunch: Awaited<ReturnType<SessionBridgeManager["prepareAcpSessionLaunch"]>>,
    opts: {
      readonly checkCurrent: () => void
      readonly swallowRelayStartError?: boolean
      readonly strictLease?: boolean
      readonly onLeased?: (id: string | undefined) => void
    },
  ): Promise<{
    readonly res: any
    readonly launch: Awaited<ReturnType<SessionBridgeManager["prepareAcpSessionLaunch"]>>
    readonly leaseConflictWarning?: string
  }> {
    let launch = initialLaunch
    let candidateId: string | undefined
    let candidateLeased = false
    let leaseConflictWarning: string | undefined
    const usedByAnotherSession = (id: string) =>
      [...this.sessions.values()].some((other) => other !== s && other.acpSessionId === id)
    const tryLeaseCandidate = (id: string) => {
      if (this.sessionLease.hasLease(id) || usedByAnotherSession(id)) {
        return { acquired: false as const, ownerPid: this.sessionLease.pid }
      }
      return this.sessionLease.tryAcquire(id, s.sessionID)
    }
    const discardCandidate = async () => {
      const id = candidateId
      const leased = candidateLeased
      candidateId = undefined
      candidateLeased = false
      opts.onLeased?.(undefined)
      if (!id) return
      if (opts.strictLease && !leased && (this.disposed || proc.isClosed || !tryLeaseCandidate(id).acquired)) {
        return
      }
      try {
        if (!proc.isClosed && (!opts.strictLease || !usedByAnotherSession(id))) {
          await proc.closeSession(id).catch(() => {})
        }
      } finally {
        this.releaseSessionLease(id, opts.strictLease ? s : undefined)
      }
    }

    try {
      let retriedLaunch = false
      for (;;) {
        const res = await proc.newSession(this.buildNewSessionParams(s, launch))
        const rawId = res?.sessionId ? String(res.sessionId) : undefined
        if (opts.strictLease) {
          candidateId = rawId
          opts.checkCurrent()
          this.capturePlanTier(res)
          if (!candidateId) throw new Error("empty sessionId from refreshed ACP session")
          const lease = tryLeaseCandidate(candidateId)
          if (!lease.acquired) {
            const conflictedId = candidateId
            candidateId = undefined
            if (leaseConflictWarning) {
              throw new Error(`Could not lease isolated ACP session ${conflictedId} (owner PID ${lease.ownerPid}).`)
            }
            leaseConflictWarning = `Another OpenCode process (PID ${lease.ownerPid}) already owns ACP session ${conflictedId}; starting an isolated ACP session with plain-text handoff to prevent trajectory corruption.`
            this.warnFn(`[opencode-antigravity-acp] ${leaseConflictWarning}`)
            continue
          }
          candidateLeased = true
          opts.onLeased?.(candidateId)
        } else {
          this.capturePlanTier(res)
          if (rawId) {
            this.sessionLease.tryAcquire(rawId, s.sessionID)
            candidateId = rawId
            candidateLeased = true
            opts.onLeased?.(rawId)
          }
          opts.checkCurrent()
        }

        // MCP proxy auth can change while agy attaches servers. Recreate the
        // zero-turn session once so its tools match the current catalog.
        if (
          !retriedLaunch &&
          rawId &&
          !proc.isClosed &&
          s.contextSnapshot &&
          acpToolsSignatureForSession(this.mcpPassthroughHost, s) !== launch.appliedSignature
        ) {
          retriedLaunch = true
          await discardCandidate()
          opts.checkCurrent()
          launch = await this.prepareAcpSessionLaunch(
            s,
            proc,
            opts.swallowRelayStartError ? { swallowRelayStartError: true } : undefined,
          )
          opts.checkCurrent()
          continue
        }
        return { res, launch, leaseConflictWarning }
      }
    } catch (err) {
      if (opts.strictLease && candidateId) await discardCandidate()
      if (leaseConflictWarning) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
          leaseConflictWarning,
        })
      }
      throw err
    }
  }

  private async refreshAcpSession(
    s: BridgeSession,
    proc: AcpProcess,
    staleId: string,
    checkCurrent: () => void,
  ): Promise<boolean> {
    const missing = s.lostAcpSessionId === staleId
    let candidateId: string | undefined
    let leaseConflictWarning: string | undefined
    const usedByAnotherSession = (id: string) =>
      [...this.sessions.values()].some((other) => other !== s && other.acpSessionId === id)

    try {
      checkCurrent()
      const initialLaunch = await this.prepareAcpSessionLaunch(s, proc, { swallowRelayStartError: true })
      checkCurrent()
      s.acpSessionId = undefined
      clearNativeCompactState(s)
      this.clearNativeSwarm(s)
      s.completedAcpTurn = undefined
      s.pendingFreshHandoff = true
      try {
        if (missing) {
          s.deferHandoffStorage = true
          await s.lostStorageCleanup
          s.lostStorageCleanup = undefined
        } else if (!usedByAnotherSession(staleId)) {
          await proc.closeSession(staleId).catch(() => {})
        }
      } finally {
        this.releaseSessionLease(staleId, s)
      }
      checkCurrent()

      const created = await this.createNewSessionWithAuthRetry(s, proc, initialLaunch, {
        checkCurrent,
        swallowRelayStartError: true,
        strictLease: true,
        onLeased: (id) => {
          candidateId = id
        },
      })
      const launch = created.launch
      leaseConflictWarning = created.leaseConflictWarning
      const newId = String(created.res.sessionId)

      const mode = s.mode
      if (mode !== "default") await this.applyLaunchMode(proc, newId, mode)
      checkCurrent()
      if (!s.deferHandoffStorage) await this.runStorageSet(s.sessionID, newId)
      checkCurrent()

      s.acpSessionId = newId
      s.lostAcpSessionId = undefined
      s.pendingPreambleSessionId = newId
      s.pendingFreshHandoff = true
      s.acpToolsSignature = launch.appliedSignature
      s.acpAttachedServerNames = [...launch.attachedServerNames]
      s.acpRelayName = launch.relayName
      installFreshContextBaseline(this.contextSyncHost, s, launch, newId, { freshSession: true })
      s.acpSessionHasDispatchedPrompt = false
      s.lastModelId = undefined
      s.contextUsage = undefined
      s.lastError = leaseConflictWarning ?? null
      if (!s.deferHandoffStorage) await persistContextSyncState(this.ctx, s, newId)
      return true
    } catch (err) {
      if (candidateId && !s.acpSessionId) {
        try {
          if (!proc.isClosed && !usedByAnotherSession(candidateId)) {
            await proc.closeSession(candidateId).catch(() => {})
          }
        } finally {
          this.releaseSessionLease(candidateId, s)
        }
      }
      checkCurrent()
      if (s.acpSessionId) throw err
      this.clearBoundAcpState(s)
      // Once an ID was contended, only a successfully leased replacement can
      // recover this refresh. Do not fall back to resuming a stored ID.
      if (leaseConflictWarning || (err as any)?.leaseConflictWarning || isAcpSessionNotFound(err)) {
        throw err
      }
      return false
    }
  }

  private async ensureAcpSession(
    s: BridgeSession,
    opts?: {
      readonly retryOnStale?: boolean
      readonly markFreshHandoff?: boolean
      readonly forkPrompt?: LanguageModelV3CallOptions["prompt"]
    },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    if (this.disposed) throw new PluginDisposedError()
    await this.loadPersistedPassthroughMcps()
    // Join in-flight work instead of fanning out: every waiter that survives a
    // superseded lock re-reads state, so only one spawner ever exists and no
    // orphan procs are left behind. Each continue follows a settled await, so
    // the loop always terminates (return or single-spawner break).
    let refresh: { proc: AcpProcess; staleId: string } | undefined
    for (;;) {
      if (this.disposed) throw new PluginDisposedError()
      // A reset in progress tears down proc + storage; wait for its completion
      // barrier before reading storage or spawning a replacement.
      const reset = s.resetLock
      if (reset) {
        try {
          await reset
        } catch {}
        continue
      }
      const lock = s.startLock
      if (lock) {
        try {
          await lock
        } catch (err) {
          if (!(err instanceof StaleAcpStartError) || opts?.retryOnStale === false) throw err
        }
        continue
      }
      if (s.proc && !s.proc.isClosed && s.acpSessionId) {
        // `agy acp` caches `tools/list` across launches: if the live snapshot
        // now serves a different tool set than the session was created with
        // (warmed empty list, or mid-session tool/agent/MCP change), refresh the
        // ACP session on the SAME proc (no extra spawn) with the correct tools.
        // freshSession=true arms the plain-text handoff so history is preserved.
        const currentToolSignature = acpToolsSignatureForSession(this.mcpPassthroughHost, s)
        const toolSurfaceDrift =
          s.acpToolsSignature !== undefined &&
          s.acpToolsSignature !== currentToolSignature
        if (
          (s.lostAcpSessionId === s.acpSessionId && !s.settlingPrompt) ||
          (toolSurfaceDrift && !canSoftAcceptAcpToolDrift(s)) ||
          needsWarmZeroTurnApiRefresh(s)
        ) {
          refresh = { proc: s.proc, staleId: s.acpSessionId }
        } else {
          if (toolSurfaceDrift && s.softToolDriftSignature !== currentToolSignature) {
            s.softToolDriftSignature = currentToolSignature
            this.diag(s, "tool surface drift detected on live Code Mode session; keeping native ACP session")
          }
          return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
        }
      }
      break
    }
    if (this.disposed) throw new PluginDisposedError()

    // Capture the mode/generation up front: a concurrent setCodeMode() /
    // setMode(turbo) / resetSession() invalidates this start before install.
    const startCodeMode = s.codeModeEnabled
    const startTurbo = s.mode === "turbo"
    const startGeneration = s.startGeneration
    // Re-checked after every await below: an invalidation landing mid-start
    // must abort before any further side effects (spawn, storage read, resume,
    // session/new), not just before install.
    const throwIfStale = () => {
      if (
        s.startGeneration !== startGeneration ||
        s.codeModeEnabled !== startCodeMode ||
        (s.mode === "turbo") !== startTurbo
      ) {
        throw new StaleAcpStartError()
      }
    }
    const checkRefresh = (proc: AcpProcess) => {
      if (this.disposed) throw new PluginDisposedError()
      throwIfStale()
      if (s.proc !== proc || proc.isClosed) throw new StaleAcpStartError()
    }
    let freshSession = false
    let refreshed = false
    const startPromise = Promise.resolve().then(async () => {
      if (refresh) {
        const { proc, staleId } = refresh
        refreshed = await this.refreshAcpSession(s, proc, staleId, () => checkRefresh(proc))
        checkRefresh(proc)
        if (refreshed) {
          freshSession = true
          return
        }
      }
      try {
        const info = await Effect.runPromise(
          this.ctx.session.get({ sessionID: s.sessionID as any }),
        )
        if (info?.fork) this.handleSessionFork(s.sessionID, info.fork.sessionID, info.fork.boundary)
        const dir = (info as any)?.location?.directory ?? (info as any)?.directory
        if (typeof dir === "string" && dir.length > 0) {
          s.cwd = dir
        }
      } catch {}

      if (this.disposed) throw new PluginDisposedError()
      const preResolvedMcps = resolveEffectivePassthroughMcps(this.mcpPassthroughHost, s.cwd)
      ensureFreshDescriptors(this.mcpPassthroughHost, s, preResolvedMcps)
      const preMountOc = shouldMountOcRelay(s)
      if (preMountOc || hasActiveHttpPassthrough(preResolvedMcps)) {
        await this.mcpRelay.start()
        if (this.disposed) throw new PluginDisposedError()
      }
      if (this.disposed) throw new PluginDisposedError()
      const extraDirs = await this.resolveSessionExtraDirs(s.cwd)
      if (this.disposed) throw new PluginDisposedError()
      throwIfStale()

      let disposedByBridge = false
      // Reuse the session's live proc when it survived a soft handoff reset
      // (no respawn/re-auth: MCP servers attach per session/new). Otherwise
      // claim a pre-warmed spare when it matches this session's cwd and launch
      // flags (already initialize()d + authenticate()d). Otherwise spawn fresh.
      let proc: AcpProcess
      let claimedSpare = false
      let reusedLiveProc = false
      const wantProcessPerSession = this.shouldUseProcessPerSession()
      let procUsedProcessPerSession = wantProcessPerSession
      const createSessionProc = (processPerSession: boolean): AcpProcess => {
        const created = this.createProcFn({
          cwd: s.cwd,
          dangerouslySkipPermissions: startTurbo,
          sandbox: this.pluginConfig.sandbox,
          ...(processPerSession ? { processPerSession: true } : {}),
          ...(extraDirs.length > 0 ? { extraDirs } : {}),
          onUpdate: (sid, update) => {
            recordProcAvailableCompact(this.procAvailableCommandsBySession, created, sid, update)
            if (s.proc === created && s.acpSessionId === sid) this.handleAcpUpdate(s, update)
          },
          onPermissionRequest: (params) => s.proc === created
            ? this.handlePermissionRequest(s, params) : Promise.resolve({ outcome: "cancelled" as const }),
          onElicitation: (params) => s.proc === created
            ? this.handleElicitation(s, params) : Promise.resolve({ action: "cancel" as const }),
          onExit: (code, signal, tail) => {
            this.handleProcExit(s, created, code, signal, tail, disposedByBridge)
          },
        })
        this.procTurboFlag.set(created, startTurbo)
        return created
      }
      const spare = this.warmSpare
      if (s.proc && !s.proc.isClosed) {
        proc = s.proc
        reusedLiveProc = true
      } else if (
        spare &&
        !spare.proc.isClosed &&
        spare.cwd === s.cwd &&
        spare.dangerouslySkipPermissions === startTurbo &&
        spare.sandbox === this.pluginConfig.sandbox &&
        spare.processPerSession === wantProcessPerSession &&
        canReuseWarmSpareExtraDirs(spare, extraDirs) &&
        !spare.holder.owner
      ) {
        this.warmSpare = undefined
        spare.holder.owner = s
        proc = spare.proc
        procUsedProcessPerSession = spare.processPerSession
        claimedSpare = true
      } else {
        proc = createSessionProc(wantProcessPerSession)
      }
      this.activeProcs.add(proc)

      let leasedAcpSessionId: string | undefined
      try {
        if (!claimedSpare && !reusedLiveProc) {
          await this.initAndAuthProc(proc)
        }
        if (this.disposed) throw new PluginDisposedError()
        // Unbounded waits above (initialize/authenticate, possibly gated for a
        // long time): re-check before touching storage or the ACP session.
        throwIfStale()
        // Code Mode by default (or Pure ACP when host/OpenChamber custom tools
        // are present): attaches the single 'oc' MCP relay when needed, plus any
        // direct passthrough MCP servers selected by the active mode.
        let launch = await this.prepareAcpSessionLaunch(s, proc, { extraDirs })
        if (this.disposed) throw new PluginDisposedError()
        throwIfStale()
        // Legacy agy (< 1.5.26) requires --process-per-session for HTTP MCP
        // servers (`oc` relay or remote HTTP passthrough). If a single-process
        // spawn reported no HTTP MCP support, transparently respawn with
        // `--process-per-session` and cache the fallback for future spawns.
        const needsHttpMcp = launch.mcpServers.some((srv) => "type" in srv && srv.type === "http")
        if (
          needsHttpMcp &&
          !procUsedProcessPerSession &&
          procNeedsProcessPerSessionFallback(proc)
        ) {
          this.legacyHttpMcpFallback = true
          await this.disposeSupersededProc(proc, s)
          if (this.disposed) throw new PluginDisposedError()
          throwIfStale()
          proc = createSessionProc(true)
          procUsedProcessPerSession = true
          this.activeProcs.add(proc)
          await this.initAndAuthProc(proc)
          throwIfStale()
          launch = await this.prepareAcpSessionLaunch(s, proc, { extraDirs })
          if (this.disposed) throw new PluginDisposedError()
          throwIfStale()
        }
        let appliedSignature = launch.appliedSignature

        await s.lostStorageCleanup
        s.lostStorageCleanup = undefined
        throwIfStale()
        let storedId = s.acpSessionId && s.acpSessionId !== s.lostAcpSessionId
          ? s.acpSessionId : await this.runStorageGet(s.sessionID)
        if (storedId && s.forkPending && await this.readReadyFork(s.sessionID) !== storedId) {
          storedId = undefined
        }
        throwIfStale()
        if (this.disposed) throw new PluginDisposedError()
        if (opts?.markFreshHandoff && (s.forkPending || s.pendingRevertFork) && !storedId) {
          throw new StaleAcpStartError()
        }
        let res: any
        let forkMode: AcpMode | undefined
        let forkSource: NativeForkSource | undefined
        let resumedMode: AcpMode | undefined
        let leaseConflictWarning: string | undefined
        if (storedId && storedId !== s.lostAcpSessionId) {
          const lease = this.sessionLease.tryAcquire(storedId, s.sessionID)
          if (!lease.acquired) {
            leaseConflictWarning = `Another OpenCode process (PID ${lease.ownerPid}) already owns ACP session ${storedId}; starting an isolated ACP session with plain-text handoff to prevent trajectory corruption.`
            this.warnFn(`[opencode-antigravity-acp] ${leaseConflictWarning}`)
            s.lastError = leaseConflictWarning
            s.pendingFreshHandoff = true
          } else {
            leasedAcpSessionId = storedId
            try {
              res = await proc.resumeSession({
                sessionId: storedId,
                cwd: s.cwd,
                ...(launch.additionalDirectories
                  ? { additionalDirectories: launch.additionalDirectories }
                  : {}),
                mcpServers: launch.mcpServers,
                // Never resend systemPromptAppend on resume: agy persists the
                // original append in its native conversation, so sending the
                // full catalog + api/* block again adds a duplicate copy.
                // Any drift is delivered through the normal prompt deltas.
                ...(launch.eagerMcpServers ? { eagerMcpServers: launch.eagerMcpServers } : {}),
                ...(launch.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
              })
              this.capturePlanTier(res)
              throwIfStale()
              if (this.disposed) throw new PluginDisposedError()
              if (res?.sessionId === storedId && s.mode !== "default") {
                const mode = s.mode
                await this.applyLaunchMode(proc, storedId, mode)
                resumedMode = mode
              }
            } catch (err) {
              if (err instanceof StaleAcpStartError || err instanceof PluginDisposedError) throw err
              if (isAcpSessionNotFound(err)) {
                throwIfStale()
                if (this.disposed) throw new PluginDisposedError()
                s.deferHandoffStorage = true
                s.lostAcpSessionId = storedId
                await this.runStorageRemove(s.sessionID, storedId)
              }
              res = undefined
            }
            if (!res?.sessionId) {
              this.sessionLease.release(storedId)
              leasedAcpSessionId = undefined
            }
            if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
          }
        }

        if (this.disposed) throw new PluginDisposedError()
        if (
          !storedId &&
          ((s.forkPending && !s.forkResolved) || s.pendingRevertFork) &&
          opts?.forkPrompt &&
          proc.supportsSessionFork()
        ) {
          const source =
            s.forkPending && !s.forkResolved
              ? await this.resolveNativeFork(s, opts.forkPrompt, proc)
              : await this.resolveNativeRevertFork(s, opts.forkPrompt, proc)
          throwIfStale()
          if (this.disposed) throw new PluginDisposedError()
          if (source?.isCurrent()) {
            let candidateId: string | undefined
            try {
              const result = await proc.forkSession({
                sessionId: source.id,
                ...(source.messageId ? { messageId: source.messageId } : {}),
                cwd: s.cwd,
                ...(launch.additionalDirectories
                  ? { additionalDirectories: launch.additionalDirectories }
                  : {}),
                mcpServers: launch.mcpServers,
                systemPromptAppend: launch.systemPromptAppend,
                ...(launch.eagerMcpServers ? { eagerMcpServers: launch.eagerMcpServers } : {}),
                ...(launch.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
              })
              const id = result?.sessionId
              if (typeof id === "string" && id.trim() && id !== source.id &&
                !this.sessionLease.hasLease(id) &&
                ![...this.sessions.values()].some((other) => other.acpSessionId === id) &&
                this.sessionLease.tryAcquire(id, s.sessionID).acquired) {
                candidateId = id
              }
              throwIfStale()
              if (this.disposed) throw new PluginDisposedError()
              if (candidateId && source.isCurrent() && acpToolsSignatureForSession(this.mcpPassthroughHost, s) === appliedSignature) {
                const mode = s.mode
                await this.applyLaunchMode(proc, candidateId, mode, true)
                throwIfStale()
                if (this.disposed) throw new PluginDisposedError()
                if (source.isCurrent() && s.mode === mode &&
                  acpToolsSignatureForSession(this.mcpPassthroughHost, s) === appliedSignature) {
                  res = result
                  forkMode = mode
                  forkSource = source
                  leasedAcpSessionId = candidateId
                  candidateId = undefined
                  this.capturePlanTier(res)
                }
              }
            } catch (err) {
              if (err instanceof StaleAcpStartError || err instanceof PluginDisposedError) throw err
            } finally {
              if (candidateId) {
                try {
                  if (!proc.isClosed) await proc.closeSession(candidateId)
                } catch {} finally {
                  this.releaseSessionLease(candidateId)
                }
              }
            }
          }
        }
        if (!res?.sessionId) {
          if (s.forkPending || s.pendingRevertFork || s.lostAcpSessionId) {
            s.deferHandoffStorage = true
          }
          if (opts?.markFreshHandoff && !storedId) {
            // A replacement may have removed its invalid mapping before restarting.
            const context = await this.readSessionContext(s.sessionID)
            throwIfStale()
            if (this.disposed) throw new PluginDisposedError()
            if (s.forkPending || s.pendingRevertFork) throw new StaleAcpStartError()
            if (context?.some((message) => message.type === "user" || message.type === "assistant" ||
              (message.type === "compaction" && message.status === "completed"))) {
              s.deferHandoffStorage = true
            }
          }
          freshSession = true
          if (acpToolsSignatureForSession(this.mcpPassthroughHost, s) !== appliedSignature) {
            launch = await this.prepareAcpSessionLaunch(s, proc, { extraDirs })
            if (this.disposed) throw new PluginDisposedError()
            throwIfStale()
          }
          const created = await this.createNewSessionWithAuthRetry(s, proc, launch, {
            checkCurrent: () => {
              if (this.disposed) throw new PluginDisposedError()
              throwIfStale()
            },
            onLeased: (id) => {
              leasedAcpSessionId = id
            },
          })
          res = created.res
          launch = created.launch
          appliedSignature = launch.appliedSignature
        } else if (forkMode === undefined && String(res.sessionId) !== storedId) {
          const returnedId = String(res.sessionId)
          if (leasedAcpSessionId && leasedAcpSessionId !== returnedId) {
            this.sessionLease.release(leasedAcpSessionId)
          }
          this.sessionLease.tryAcquire(returnedId, s.sessionID)
          leasedAcpSessionId = returnedId
        }

        if (!res?.sessionId) throw new Error("empty sessionId from agy ACP")
        const forked = forkMode !== undefined
        const deliveredPreambleId = freshSession || forked
          ? undefined
          : await this.runPreambleDeliveredGet(s.sessionID)
        const persistedContextSync = freshSession || forked
          ? undefined
          : await readPersistedContextSyncState(this.ctx, s.sessionID)
        if (this.disposed) throw new PluginDisposedError()
        // Mode flipped (or session reset) while this start was in flight:
        // let the catch block dispose the stale proc without installing it.
        throwIfStale()
        const mode = s.mode
        if (resumedMode !== mode && forkMode !== mode && (forked || mode !== "default")) {
          await this.applyLaunchMode(proc, String(res.sessionId), mode, forked)
        }
        if (this.disposed) throw new PluginDisposedError()
        throwIfStale()
        const prevAcpSid = s.acpSessionId
        const resumedExisting = !freshSession && !forked
        // Adoption may retire a stored session while its resume RPC is in
        // flight. Never publish it again; the foreground retry rereads storage.
        if (resumedExisting && storedId && storedId === s.lostAcpSessionId) throw new StaleAcpStartError()
        const prevContextSync = captureContextSyncSnapshot(s)
        s.proc = proc
        s.acpSessionId = String(res.sessionId)
        s.lostAcpSessionId = undefined
        if (forked || freshSession || (prevAcpSid && prevAcpSid !== s.acpSessionId)) {
          clearNativeCompactState(s)
          this.clearNativeSwarm(s)
          s.completedAcpTurn = undefined
          s.contextUsage = undefined
        }
        if (prevAcpSid && prevAcpSid !== s.acpSessionId) {
          this.releaseSessionLease(prevAcpSid, s)
        }
        s.pendingPreambleSessionId =
          freshSession || forked || deliveredPreambleId !== s.acpSessionId ? s.acpSessionId : undefined
        s.acpToolsSignature = appliedSignature
        s.acpAttachedServerNames = [...launch.attachedServerNames]
        s.acpRelayName = launch.relayName
        // Set dispatch state before restoring context sync so checkpoint
        // advancement on a cold-resumed legacy session properly activates
        // `pendingLegacyContextRebaseline`.
        s.acpSessionHasDispatchedPrompt = !freshSession
        const shouldPersistContextSync = applyInstalledContextSyncState(this.contextSyncHost, s, {
          acpSessionId: s.acpSessionId,
          resumedExisting,
          forked,
          freshSession,
          prevAcpSid,
          previous: prevContextSync,
          persistedContextSync,
          launch,
          forkSource,
        })
        s.lastModelId = undefined
        if (forked || !freshSession || opts?.forkPrompt) {
          s.forkResolved = true
          s.forkPending = undefined
          s.pendingRevertFork = undefined
          s.revertForkBaseline = undefined
        }
        // A stored successor (unlike a parked, unpublished session) already
        // owns its history. Never replay or republish the pending handoff.
        if (forked || (resumedExisting && s.acpSessionId !== prevAcpSid)) {
          s.pendingFreshHandoff = undefined
          s.deferHandoffStorage = undefined
        }
        s.lastError = leaseConflictWarning ?? null
        if (leaseConflictWarning) {
          s.pendingFreshHandoff = true
        }
        // Do not make an empty replacement resumable until agy has accepted
        // its handoff. Brand-new warmed threads can be persisted immediately.
        if (freshSession && (s.deferHandoffStorage || (opts?.markFreshHandoff && storedId))) {
          s.pendingFreshHandoff = true
          s.deferHandoffStorage = true
        } else {
          if (forked && s.forkNeedsStorageProof) {
            await this.persistReadyFork(s.sessionID, s.acpSessionId)
            throwIfStale()
          }
          // A successful resume of the same ID has no new mapping to publish.
          if (!resumedExisting || s.acpSessionId !== storedId) await this.runStorageSet(s.sessionID, s.acpSessionId)
          if (shouldPersistContextSync) {
            await persistContextSyncState(this.ctx, s, s.acpSessionId)
          }
        }

        if (res?.models?.availableModels?.length || res?.configOptions?.length) {
          const live = normalizeCatalog(buildModelCatalog(res))
          if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
            const updatedAt = Date.now()
            this.catalog = live
            sharedCatalog = live
            sharedCatalogUpdatedAt = updatedAt
            void this.persistCatalog(live, updatedAt)
            if (!this.disposed) {
              this.onCatalogChanged?.()
            }
          }
        }

        if (this.disposed) throw new PluginDisposedError()
      } catch (err) {
        disposedByBridge = true
        this.activeProcs.delete(proc)
        this.intentionallyDisposed.add(proc)
        if (s.proc === proc) {
          this.clearBoundAcpState(s, { clearProc: true })
        } else if (!s.proc) {
          s.systemPromptAppendSupported = undefined
          s.nativeCompactSupported = undefined
          s.nativeUsageSupported = undefined
        }
        await proc.dispose()
        if (leasedAcpSessionId) {
          this.releaseSessionLease(leasedAcpSessionId, !s.proc ? s : undefined)
        }
        throw err
      }
    })

    s.startLock = startPromise.finally(() => {
      s.startLock = undefined
    })
    try {
      await s.startLock
      if (refreshed && refresh) checkRefresh(refresh.proc)
    } catch (err) {
      // Our own start was superseded mid-flight (mode flip / reset).
      // Foreground turns retry with the current mode (each retry needs a fresh
      // invalidation, so no loop); background warms stay quiet so a reset
      // really tears down instead of eagerly reinstalling behind it.
      if (err instanceof StaleAcpStartError && !this.disposed) {
        if (opts?.retryOnStale === false) throw err
        return this.ensureAcpSession(s, opts)
      }
      throw err
    }
    if (this.disposed || !s.proc || !s.acpSessionId) {
      throw new PluginDisposedError()
    }
    this.notifyChanged(s.sessionID)
    return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession }
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.activeProcs.delete(proc)
    this.untrackWarmedIdle(s.sessionID)
    if (
      disposedByBridge ||
      this.disposed ||
      this.intentionallyDisposed.has(proc) ||
      (s.proc && s.proc !== proc)
    ) {
      return
    }
    const exitedAcpSid = s.acpSessionId
    s.lastError = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`
    s.completedAcpTurn = undefined
    this.clearBoundAcpState(s, { preservePendingLegacy: true })
    this.releaseSessionLease(exitedAcpSid, s)
    s.settlingPrompt = undefined
    s.pendingFreshHandoff = undefined
    if (s.activeTurn) {
      const turn = s.activeTurn
      turn.finished = true
      this.drainTurnPendingResources(turn, "ACP process exited")
      this.finishControllerWithError(
        turn,
        new Error(s.lastError),
      )
      turn.bufferedParts.length = 0
      s.activeTurn = undefined
    }
    if (s.proc === proc) s.proc = undefined
    this.notifyChanged(s.sessionID)
  }

  private finishInteraction(s: BridgeSession, turn: ActiveTurn, cancel: () => void): void {
    turn.pendingPermissionCancels.delete(cancel)
    // Let the permission or elicitation response reach the ACP writer first.
    if (turn.pendingSteers.size || this.canNativeSteerQueued(s, turn)) {
      setImmediate(() => this.maybeTriggerDeferredSteer(s, turn))
    }
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    if (params.sessionId && params.sessionId !== s.acpSessionId) return { outcome: "cancelled" }
    const turn = s.activeTurn
    if (turn && (isTurnClosing(turn) || turn.promptSettled || !this.ownsTurn(s, turn))) {
      return { outcome: "cancelled" }
    }

    const opts = params.options ?? []
    if (turn) turn.promptActivity = true
    const allowOpt = selectAcpAllowOption(opts)
    const denyOpt = opts.find(
      (o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId.includes("deny"),
    )

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
    // OpenCode enforces permissions when it runs a registered relay tool.
    // An explicit ACP escalation (e.g. a saved Ask rule) still needs review.
    // Turbo mode explicitly opts into skipping all permission prompts.
    // In `auto` mode, `agy` already auto-approves safe edits/commands internally
    // and only sends `session/request_permission` when escalating a sensitive
    // path (`.env`, `.git`, `.vscode`, `~/.gemini`), explicit `Ask` rule,
    // `force_ask` hook, or `autoReview` trigger — so those requests must reach
    // the user via OpenCode's approval dialog.
    const autoReview = extractAcpAutoReview(params)
    if (s.mode === "turbo" || (!autoReview?.escalated && isOcRelayToolCall(s, toolName, params.toolCall?.rawInput))) {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    const autoReviewDisplay = autoReview ? sanitizeAcpAutoReviewDisplay(autoReview) : undefined
    const autoReviewNote = autoReviewDisplay?.note
    const rawTitle = String(params.toolCall?.title ?? toolName)
    const displayToolName = sanitizeApprovalDisplayText(toolName) || "unknown"
    const displayTitle = sanitizeApprovalDisplayText(rawTitle) || displayToolName
    const resources: string[] = []
    if (Array.isArray(params.toolCall?.locations)) {
      for (const loc of params.toolCall.locations) {
        if (loc?.path) resources.push(loc.path)
      }
    }
    // Never sanitize permission-matching resources: stripping invisible/control
    // characters here could allow an obfuscated target to match a saved allow rule.
    if (resources.length === 0) resources.push(rawTitle)

    const edits = acpEditDiffs(params.toolCall?.content)
    const files = edits.flatMap(({ file, patch }) => patch ? [{ file, patch }] : [])
    const preview = edits.map(({ file, patch, before, after }, index) => {
      // Keep both sides visible if diff generation hit its time budget.
      const text = patch ?? `${file}\nBefore:\n${before}\nAfter:\n${after}\n`
      return edits.length === 1 ? text : `Change ${index + 1}: ${file}\n${text}`
    }).join("\n")

    const controller = new AbortController()
    let cancelWait!: () => void
    const cancelledPromise = new Promise<"cancelled">((resolve) => {
      cancelWait = () => {
        resolve("cancelled")
        controller.abort()
      }
    })
    turn?.pendingPermissionCancels.add(cancelWait)
    // A PreToolUse approval can precede both tool_call and elicitation/create.
    // Keep that gap tied to the actual call, including concurrent questions.
    const questionId = toolName === "ask_question" ? params.toolCall?.toolCallId : undefined
    if (turn && questionId && !turn.activeNativeTools.has(questionId)) {
      ;(turn.pendingQuestionCalls ??= new Set()).add(questionId)
    }
    let approved = false

    try {
      const outcome = await Promise.race([
        (s.runInLocation ?? Effect.runPromise)(
          this.ctx.permission.assert({
            sessionID: s.sessionID as any,
            agent: (s.contextSnapshot?.agent ?? "build") as any,
            action: `antigravity.${params.toolCall?.kind ?? toolName}`,
            resources,
            metadata: {
              tool: displayToolName,
              title: displayTitle,
              rawInput: params.toolCall?.rawInput,
              ...(autoReview && {
                autoReview: autoReview.raw,
                ...(autoReviewDisplay?.trigger
                  ? { autoReviewTrigger: autoReviewDisplay.trigger }
                  : {}),
                ...(autoReviewDisplay?.reason
                  ? { autoReviewReason: autoReviewDisplay.reason }
                  : {}),
                ...(autoReviewDisplay?.decision
                  ? { autoReviewDecision: autoReviewDisplay.decision }
                  : {}),
                ...(typeof autoReview.escalated === "boolean"
                  ? { autoReviewEscalated: autoReview.escalated }
                  : {}),
                ...(autoReviewNote ? { description: autoReviewNote } : {}),
                ...(!preview && autoReviewNote ? { content: autoReviewNote } : {}),
              }),
              ...(preview && {
                ...(files.length === edits.length && { files }),
                // The permission action stays namespaced. Generic approval
                // cards in OpenChamber and OpenCode Desktop use these fields.
                content: preview,
                input: { diff: preview },
              }),
            },
          }),
          { signal: controller.signal },
        ).then(
          () => "allowed" as const,
          () => "denied" as const,
        ),
        cancelledPromise,
      ])
      if (outcome === "cancelled" || (turn && (!this.ownsTurn(s, turn) || isTurnClosing(turn)))) {
        return { outcome: "cancelled" }
      }
      if (outcome === "allowed") {
        approved = !!allowOpt
        return allowOpt
          ? { outcome: "selected", optionId: allowOpt.optionId }
          : { outcome: "cancelled" }
      }
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" }
    } finally {
      if (turn) {
        if (questionId && !approved) turn.pendingQuestionCalls?.delete(questionId)
        this.finishInteraction(s, turn, cancelWait)
      }
    }
  }

  private async handleElicitation(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    if (params.sessionId && params.sessionId !== s.acpSessionId) return { action: "cancel" }
    if (s.activeTurn) {
      // An outstanding ask_question can still finish after prompt settlement.
      if (isTurnClosing(s.activeTurn) || !this.ownsTurn(s, s.activeTurn)) {
        return { action: "cancel" }
      }
      s.activeTurn.promptActivity = true
      if (params.toolCallId && s.activeTurn.pendingQuestionCalls?.delete(params.toolCallId)) {
        const turn = s.activeTurn
        setImmediate(() => this.maybeTriggerDeferredSteer(s, turn))
      }
    }

    // 1. Dedicated `ask_question` path (`qN` / `qN_other` schema): supports
    //    both OpenCode native session forms and legacy `question` tool fallback.
    let bridgedQuestions
    try {
      bridgedQuestions = elicitationToQuestions(params)
    } catch (err) {
      this.diag(s, "question bridge: failed to translate elicitation", err)
      return { action: "cancel" }
    }
    if (bridgedQuestions) {
      const turn = s.activeTurn
      if (!turn || isTurnClosing(turn)) return { action: "cancel" }
      const native = this.supportsSessionForms() && s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]
        ? await this.askSessionForm(s, turn, bridgedQuestions.fields)
        : null
      if (s.activeTurn !== turn || isTurnClosing(turn)) return { action: "cancel" }
      // Only an unavailable form API or a failed creation can fall back. A
      // dismissal or permission denial is final and must never prompt twice.
      const answers = native === null
        ? await this.askOpenCodeQuestions(s, bridgedQuestions.questions, params.toolCallId)
        : native && formAnswers(bridgedQuestions.fields, native)
      if (!answers) {
        this.diag(s, "question bridge: question cancelled or unavailable")
        return { action: "cancel" }
      }
      const content = bridgedQuestions.respond(answers)
      if (!content) {
        this.diag(s, "question bridge: no answers, cancelling elicitation")
        return { action: "cancel" }
      }
      return { action: "accept", content }
    }

    // 2. General MCP Form Elicitation path: rendered via OpenCode's native
    //    session form API (`string`/`number`/`integer`/`boolean`/`multiselect`).
    //    Non-interactive agents (missing `question` tool) or legacy hosts
    //    without session forms safely decline instead of degrading to plain text.
    let genericForm
    try {
      genericForm = elicitationToForm(params)
    } catch (err) {
      this.diag(s, "elicitation bridge: failed to translate form schema", err)
      return { action: "cancel" }
    }
    if (!genericForm) {
      this.diag(s, "elicitation bridge: declined unsupported elicitation form", undefined, {
        mode: params.mode,
      })
      return { action: "decline" }
    }
    const turn = s.activeTurn
    if (!turn || isTurnClosing(turn)) return { action: "cancel" }
    if (!this.supportsSessionForms() || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      this.diag(s, "elicitation bridge: declined MCP form because native session forms are unavailable")
      return { action: "decline" }
    }
    const native = await this.askSessionForm(s, turn, genericForm.fields, {
      title: genericForm.title,
      metadata: genericForm.metadata,
      permissionMetadata: { title: genericForm.title },
      logPrefix: "elicitation bridge",
    })
    // Check turn close/interrupt race BEFORE interpreting `null` (create failure)
    // vs `undefined` (dismissal/denial) so an interrupted turn always cancels.
    if (s.activeTurn !== turn || isTurnClosing(turn)) return { action: "cancel" }
    if (native === null) {
      this.diag(s, "elicitation bridge: declined MCP form after form.create failure")
      return { action: "decline" }
    }
    if (!native) {
      this.diag(s, "elicitation bridge: MCP form cancelled or denied")
      return { action: "cancel" }
    }
    const content = genericForm.respond(native)
    if (!content) {
      this.diag(s, "elicitation bridge: invalid or incomplete MCP form answer, cancelling")
      return { action: "cancel" }
    }
    return { action: "accept", content }
  }

  supportsSessionForms(): boolean {
    const { session, event, permission } = this.ctx
    return this.pluginConfig.nativeForms && typeof session.form?.create === "function" &&
      typeof session.form.cancel === "function" && typeof event?.subscribe === "function" &&
      typeof permission?.assert === "function"
  }

  handleFormSettled(sessionID: string, formID: string, answer?: Form.Answer): void {
    this.sessions.get(sessionID)?.activeTurn?.pendingForms?.get(formID)?.(answer)
  }

  private async askSessionForm(
    s: BridgeSession,
    turn: ActiveTurn,
    fields: Form.Fields,
    options?: {
      readonly title?: string
      readonly metadata?: Record<string, unknown>
      readonly permissionMetadata?: Record<string, unknown>
      readonly logPrefix?: string
    },
  ): Promise<Form.Answer | undefined | null> {
    const form = this.ctx.session.form
    const run = s.runInLocation ?? Effect.runPromise
    const sessionID = s.sessionID as Session.ID
    const formID = `frm_${randomUUID()}` as Form.ID
    const controller = new AbortController()
    const pending = turn.pendingForms ??= new Map()
    // Register before create: the client may answer on form.created before
    // the create effect returns. Only the owning session/turn can settle it.
    const reply = new Promise<Form.Answer | undefined>((resolve) => pending.set(formID, resolve))
    let created = false
    const dismiss = () => {
      void run(form.cancel({ sessionID, formID })).catch(() => {})
    }
    const cancel = () => {
      controller.abort()
      pending.get(formID)?.()
      if (created) dismiss()
    }
    turn.pendingPermissionCancels.add(cancel)
    const open = async () => {
      try {
        await run(this.ctx.permission.assert({
          sessionID,
          agent: (s.contextSnapshot?.agent ?? "build") as Agent.ID,
          action: OPENCODE_QUESTION_TOOL,
          resources: ["*"],
          metadata: { ...options?.permissionMetadata, tool: OPENCODE_QUESTION_TOOL },
        }), { signal: controller.signal })
      } catch {
        return undefined
      }
      if (controller.signal.aborted) return undefined
      try {
        await run(form.create({
          id: formID,
          sessionID,
          title: options?.title ?? "Questions",
          metadata: options?.metadata ?? { kind: "question" },
          fields,
        }))
      } catch (err) {
        this.diag(s, `${options?.logPrefix ?? "question bridge"}: form.create failed`, err)
        return null
      }
      created = true
      // An interrupt can race a still-running create. Close the late form
      // without delaying the cancellation response to agy.
      if (controller.signal.aborted) dismiss()
      return reply
    }
    try {
      return await Promise.race([reply, open()])
    } finally {
      pending.delete(formID)
      this.finishInteraction(s, turn, cancel)
    }
  }

  /** Non-fatal diagnostic for the question bridge; never surfaces as an error. */
  private diag(
    s: BridgeSession,
    message: string,
    err?: unknown,
    meta?: Record<string, unknown>,
  ): void {
    const detail = err instanceof Error ? err.message : err === undefined ? undefined : String(err)
    try {
      const suffix = meta ? ` ${JSON.stringify(meta)}` : ""
      this.warnFn(
        `[antigravity-acp:${s.sessionID}] ${message}${detail ? ` (${detail})` : ""}${suffix}`,
      )
    } catch {}
  }

  /**
   * Asks through OpenCode's native `question` tool by emitting a tool call in
   * the active turn, like a relayed MCP call. Resolves with one answer list per
   * question, or `undefined` when the question is unavailable or dismissed.
   */
  private async askOpenCodeQuestions(
    s: BridgeSession,
    questions: readonly OpenCodeQuestion[],
    toolCallIdHint?: string,
  ): Promise<Array<string[] | undefined> | undefined> {
    const turn = s.activeTurn
    if (turn && isTurnClosing(turn)) return undefined
    if (!turn || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      this.diag(s, "question bridge: OpenCode question tool unavailable")
      return undefined
    }
    const nativeToolCallId = this.findNativeQuestionCall(turn, questions, toolCallIdHint)
    if (!nativeToolCallId) {
      this.diag(s, "question bridge: could not identify agy's ask_question call", undefined, {
        openNativeTools: [...turn.activeNativeTools.keys()].length,
      })
    }

    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        resolve,
        userQuestion: true,
        nativeToolCallId,
        bypassNativeTools: nativeToolCallId === undefined,
      })
      this.scheduleFlushToolCalls(s, turn)
    })
    if (result.isError) return undefined
    const parsed = parseQuestionToolAnswers(
      result.content
        .filter((c): c is { readonly type: "text"; readonly text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n"),
      questions,
    )
    if (!parsed) this.diag(s, "question bridge: could not parse OpenCode answers")
    return parsed
  }

  /**
   * Identifies agy's open ask_question call: the ACP-provided tool call ID,
   * else the open call whose title/name/input names the question or the
   * ask_question tool. Never guesses an unrelated tool: settling the wrong
   * call would fabricate its result and drop its real output.
   */
  private findNativeQuestionCall(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    hint?: string,
  ): string | undefined {
    if (hint && turn.activeNativeTools.has(hint)) return hint
    const open = [...turn.activeNativeTools.keys()]
    const firstQuestion = questions[0]?.question
    if (firstQuestion) {
      const byText = open.find((id) => turn.nativeToolText?.get(id)?.includes(firstQuestion))
      if (byText) return byText
    }
    return open.find((id) => /ask_question/i.test(turn.nativeToolText?.get(id) ?? ""))
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn || turn.promptSettled || isTurnClosing(turn) || !this.ownsTurn(s, turn)) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }
    if (signal.aborted) {
      return {
        content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
        isError: true,
      }
    }
    turn.promptActivity = true

    const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((resolve) => {
      const entry: PendingMcpCall = {
        toolCallId,
        openCodeToolName,
        args,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)

      const onAbort = () => {
        this.settleMcpCall(turn, entry, "MCP tool call aborted by ACP host.")
        if (turn.controller && turn.dispatchedCallIds.delete(toolCallId)) {
          turn.resumeRelay?.()
        }
        this.maybeTriggerDeferredSteer(s, turn)
      }
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn, delayMs = 60): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    }, delayMs)
  }

  private tryFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (isTurnClosing(turn)) {
      this.rejectUnsentCalls(turn)
      return
    }
    if (!turn.controller || turn.dispatchedCallIds.size) return
    const unsent = [...turn.pendingMcpCalls.values()].filter(
      (c) => !turn.promptSettled || c.userQuestion,
    )
    if (unsent.length === 0) return

    // agy's own ask_question call stays open until it is answered, so close
    // just that call here (only when it was positively identified); its later
    // updates are ignored. Text blocks close before the tool-result, matching
    // the rest of this file's ordering.
    const settleIds = new Set<string>()
    for (const call of unsent) {
      if (call.nativeToolCallId) settleIds.add(call.nativeToolCallId)
    }
    const bypass = unsent.some((c) => c.bypassNativeTools)
    if (settleIds.size > 0) {
      this.closeOpenBlocks(turn)
      for (const id of settleIds) this.settleNativeToolForUserInput(turn, id)
    }
    if (!bypass && hasBlockingNativeTools(turn)) {
      // agy may start a relay in parallel with a foreground command, then
      // detach the command without sending another ACP update until it exits.
      const awaitingCommand = this.refreshBackgroundCommands(s, turn)
      if (hasBlockingNativeTools(turn)) {
        if (awaitingCommand && !turn.flushTimer) this.scheduleFlushToolCalls(s, turn, this.backgroundCommandPollMs)
        return
      }
    }
    if (settleIds.size === 0) this.closeOpenBlocks(turn)
    // OpenCode enforces per-step tool-call/tool-result pairing: close any native
    // tools still open in this step (passive background waits or bypass-flushed
    // calls) before ending the step stream, and ignore their late ACP updates
    // so subsequent steps never receive an orphan tool-result ("Tool result before call").
    this.settleOpenNativeToolsBeforeStepClose(turn)

    // The HTTP relay uses different IDs from ACP. Attribute a batch only
    // when every pending relay belongs to the same verified generation.
    const relayContexts = [...turn.activeRelayedTools].map((id) =>
      turn.toolContexts?.get(id) ?? observeToolStep(this.usageHost, s, turn, id),
    )
    const sharedContext = relayContexts.length === unsent.length &&
      !unsent.some((call) => call.userQuestion) &&
      relayContexts.every((ctx) => ctx?.generationIndex === relayContexts[0]?.generationIndex)
      ? relayContexts[0] : undefined
    turn.relayCheckpointID = s.compaction?.observedID
    turn.dispatchedCallIds = new Set(unsent.map(call => call.toolCallId))
    for (const call of unsent) {
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      this.emitPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true, ...(sharedContext ? { contextUsage: sharedContext } : {}) } },
      })
    }

    const finishReason: LanguageModelV3FinishReason = {
      unified: "tool-calls",
      raw: "tool_calls",
    }
    this.emitPart(turn, {
      type: "finish",
      finishReason,
      usage: consumeIntermediateStepUsage(this.usageHost, s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    if (isTurnClosing(turn)) {
      turn.subagentWatcher?.dispose()
      turn.subagentWatcher = undefined
    } else {
      turn.subagentWatcher?.pause()
    }
    const ctrl = turn.controller
    turn.controller = undefined
    turn.stepHasVisibleOutput = false
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  private createBoundStream(
    s: BridgeSession,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        turn.controller = controller
        turn.stepHasVisibleOutput = false
        if (abortSignal) {
          const onAbort = () => {
            if (s.activeTurn === turn && turn.controller === stepController) {
              void this.handleInterrupt(s.sessionID, "Aborted")
            }
          }
          if (abortSignal.aborted) {
            onAbort()
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true })
            turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort)
          }
        }
        controller.enqueue({ type: "stream-start", warnings: [] })
        onStart(controller)
        if (!turn.finished) this.watchSubagents(s, turn)
      },
      cancel: () => {
        if (s.activeTurn === turn && turn.controller === stepController) {
          void this.handleInterrupt(s.sessionID, "Stream cancelled")
        }
      },
    })
  }

  private enqueueToController(
    turn: ActiveTurn,
    controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
    part: LanguageModelV3StreamPart,
  ): void {
    controller.enqueue(part)
    if (isVisibleStepStreamPart(part)) {
      turn.stepHasVisibleOutput = true
    }
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (turn.controller) {
      try {
        this.enqueueToController(turn, turn.controller, part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private clearIdleTextFlushTimer(turn: ActiveTurn): void {
    if (turn.idleTextFlushTimer) {
      clearTimeout(turn.idleTextFlushTimer)
      turn.idleTextFlushTimer = undefined
    }
  }

  private closeOpenTextBlock(turn: ActiveTurn): void {
    this.clearIdleTextFlushTimer(turn)
    closeStreamTextBlock(turn, (part) => this.emitPart(turn, part), ACP_STREAM_META)
  }

  private scheduleIdleTextFlush(s: BridgeSession, turn: ActiveTurn): void {
    this.clearIdleTextFlushTimer(turn)
    if (
      this.disposed ||
      isTurnClosing(turn) ||
      !turn.openTextId ||
      turn.activeNativeTools.size === 0 ||
      this.backgroundTextIdleFlushMs <= 0
    ) {
      return
    }
    turn.idleTextFlushTimer = setTimeout(() => {
      turn.idleTextFlushTimer = undefined
      if (this.disposed || s.activeTurn !== turn || isTurnClosing(turn)) return
      if (!turn.openTextId || turn.activeNativeTools.size === 0) return
      this.closeOpenTextBlock(turn)
    }, this.backgroundTextIdleFlushMs)
    turn.idleTextFlushTimer.unref?.()
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    closeStreamReasoningBlock(turn, (part) => this.emitPart(turn, part), ACP_STREAM_META)
    this.closeOpenTextBlock(turn)
  }

  private reportUnsentSteer(turn: ActiveTurn, reason: string, includeReminder = true): void {
    turn.unsentSteer = true
    this.closeOpenBlocks(turn)
    emitStreamTextDelta(turn, part => this.emitPart(turn, part),
      includeReminder ? `${reason} Please resend the follow-up with any attachments.` : reason, ACP_STREAM_META)
    this.closeOpenTextBlock(turn)
  }

  private haltTurnOnApiError(
    s: BridgeSession,
    turn: ActiveTurn,
    proc: AcpProcess | undefined,
    acpSessionId: string | undefined,
    errorText: string,
    opts: { readonly fallbackModelId?: string; readonly fromStreamChunk: boolean },
  ): void {
    turn.finished = true
    if (isGlobalBreakerError(errorText)) {
      // Fatal/auth-level: trip the global breaker and tear the session down.
      const rec = this.tripCircuitBreaker(errorText, "global")
      s.lastError = rec.reason
      let tornDownSid: string | undefined
      if (!proc || s.proc === proc) {
        tornDownSid = s.acpSessionId
        this.clearBoundAcpState(s, { clearProc: true })
        s.lastModelId = undefined
        s.settlingPrompt = undefined
        void this.runStorageRemove(s.sessionID)
      }
      if (proc) {
        void this.disposeProcWithoutCancel(proc, { immediate: true })
      }
      this.releaseSessionLease(tornDownSid ?? acpSessionId, !s.proc ? s : undefined)
      const msg = opts.fromStreamChunk
        ? `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${errorText}`
        : `Antigravity ACP halted immediately after upstream API error to prevent retry loops:\n${errorText}`
      this.finishTurnCleanStop(s, turn, msg, "api_error_halted", false, API_ERROR_TOOL_FALLBACK)
    } else {
      // Model-pool quota: trip only this model's bucket and keep the live
      // session intact (proc, acpSessionId, and storage all preserved) so
      // switching to a healthy model in another pool resumes seamlessly.
      const bucket = quotaBucketForModel(s.lastModelId ?? opts.fallbackModelId ?? "")
      const rec = this.tripCircuitBreaker(errorText, bucket)
      s.lastError = rec.reason
      if (proc && !proc.isClosed && acpSessionId) {
        proc.cancel(acpSessionId)
      }
      this.clearNativeSwarm(s)
      const msg = opts.fromStreamChunk
        ? `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${errorText}`
        : `Antigravity ACP halted this turn on a quota error (60s cooldown for this model pool — other pools are unaffected, switch models to continue immediately):\n${errorText}`
      this.finishTurnCleanStop(s, turn, msg, "quota_cooldown", false, API_ERROR_TOOL_FALLBACK)
    }
    this.notifyChanged(s.sessionID)
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    this.clearIdleTextFlushTimer(turn)
    turn.subagentWatcher?.dispose()
    turn.subagentWatcher = undefined
    const ctrl = this.detachController(turn)
    if (!ctrl) {
      turn.bufferedParts.push({ type: "error", error })
      return
    }
    try {
      ctrl.enqueue({ type: "error", error })
      ctrl.close()
    } catch {}
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    if (s.activeTurn) s.activeTurn.promptActivity = true
    const kind = update.sessionUpdate
    if (kind === "available_commands_update") {
      const names = extractAvailableCommandNames(update)
      if (names) {
        s.nativeCompactSupported = names.has("compact")
        s.nativeUsageSupported = names.has("usage")
      }
      return
    }

    if (kind === "current_mode_update") {
      const parsed = parseAcpMode(update.currentModeId ?? update.modeId ?? update.mode)
      if (parsed) {
        // A turbo process launches agy with --dangerously-skip-permissions in
        // "default" mode so agy does not auto-enable its terminal sandbox;
        // preserve "turbo" when agy echoes that baseline "default" mode.
        if (!(s.mode === "turbo" && parsed === "default") && s.mode !== parsed) {
          s.mode = parsed
          this.notifyChanged(s.sessionID)
        }
      }
      return
    }

    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      if (s.compactingNative || s.nativeUsageCapture) return
      const title = update.title.trim()
      if (s.lastTitleSent !== title) {
        s.lastTitleSent = title
        Effect.runFork(
          this.ctx.session.update({ sessionID: s.sessionID as any, title }).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }
      return
    }

    if (kind === "usage_update") {
      // During native `/compact`, `agy` pushes the summarization call's pre-compact
      // context size; ignore it so live UI telemetry isn't overwritten with stale
      // high occupancy right before compaction finishes.
      if (s.compactingNative) return
      if (s.activeTurn && !s.activeTurn.promptSettled) recordStreamedUsage(s.activeTurn, update)
      // `usage_update.used` reports live context-window occupancy (mostly cached
      // prefix), NOT turn billing usage. Never feed it into uncached input
      // tokens; expose it as live telemetry for the ComposerPill / popover and
      // as a multi-step cap fallback when SQLite `gen_metadata` is unavailable.
      handleUsageUpdate(this.usageHost, s, update)
      return
    }

    const turn = s.activeTurn
    if (!turn) {
      if (kind === "agent_message_chunk" && s.nativeUsageCapture) {
        const text = (update.content as any)?.text
        if (typeof text === "string" && text.length > 0) {
          s.nativeUsageCapture.push(text)
        }
      }
      return
    }
    if (turn.finished || turn.promptSettled) return
    // The only turn events accepted during handoff are terminal updates for
    // previously registered relay calls. Never open a new tool in this window.
    if (turn.handingOffSteer && kind !== "tool_call" && kind !== "tool_call_update") return

    // Give streaming parent output priority; a progress part closes its text block.
    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      if (turn.subagentWatcher) turn.subagentProgressAfter = Date.now() + 5_000
      if (typeof update.messageId === "string" && update.messageId.trim()) turn.forkMessageId = update.messageId
    }

    if (kind === "agent_thought_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      this.emitReasoningChunk(turn, text)
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return

      const apiErrorText = extractUpstreamApiErrorChunk(text, turn.textStreamState)
      if (apiErrorText) {
        this.haltTurnOnApiError(s, turn, s.proc, s.acpSessionId, apiErrorText, {
          fromStreamChunk: true,
        })
        return
      }

      if (isTransientNotFound404Chunk(text, turn.textStreamState)) {
        turn.sawTransientNotFound404 = true
      }

      const desyncErrorText = extractTrajectoryDesyncChunk(text, turn.textStreamState)
      if (desyncErrorText) {
        turn.sawTrajectoryDesyncError = true
        s.pendingDesyncReset = true
        s.lastError = `Trajectory desync detected on ACP session ${s.acpSessionId ?? "(none)"} (possible concurrent writer): ${desyncErrorText}`
        this.notifyChanged(s.sessionID)
      }

      // `agy acp` often prefixes the first `agent_message_chunk` after a tool call
      // or across a relay step with leading `\n\n`. Strip leading line breaks only
      // before opening a fresh text block (and after upstream error detection above)
      // so paragraph breaks inside a block and leading indentation stay intact.
      const emittedText = !turn.openTextId ? text.replace(/^(?:\r?\n)+/, "") : text
      if (emittedText.length === 0) return

      emitStreamTextDelta(turn, (part) => this.emitPart(turn, part), emittedText, ACP_STREAM_META)
      this.scheduleIdleTextFlush(s, turn)
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "")
      if (!callId) return

      const status = String(update.status ?? "")
      if (kind === "tool_call") {
        turn.pendingQuestionCalls?.delete(callId)
      } else if (isTerminalToolStatus(status) && turn.pendingQuestionCalls?.delete(callId)) {
        // The step ended before a tool card or form was opened.
        this.maybeTriggerDeferredSteer(s, turn)
        return
      }
      if (turn.relayedUpdateIds.has(callId)) {
        if (update.rawInput !== undefined || update.args !== undefined) {
          this.refreshPendingSwarmAction(turn, callId, undefined, update.rawInput ?? update.args)
        }
        if (isTerminalToolStatus(status)) {
          const removedBg = Boolean(turn.liveBackgroundNativeTools?.delete(callId))
          this.commitPendingSwarmAction(s, turn, callId, status !== "completed")
          if (turn.activeRelayedTools.has(callId)) {
            turn.activeRelayedTools.delete(callId)
            turn.toolContexts?.delete(callId)
            this.onRelayedToolsChanged(s, turn)
          } else if (removedBg && (turn.pendingSteers.size || this.canNativeSteerQueued(s, turn))) {
            this.maybeTriggerDeferredSteer(s, turn)
          }
        }
        return
      }
      if (turn.handingOffSteer) return

      // OpenCode requires the result to use the name emitted on the call.
      let displayName = turn.activeNativeTools.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        // Relayed MCP calls already have their own OpenCode tool parts.
        if (isOcRelayToolCall(s, name, update.rawInput ?? update.args)) {
          if (kind === "tool_call") observeToolStep(this.usageHost, s, turn, callId, false)
          turn.relayedUpdateIds.add(callId)
          if (!isTerminalToolStatus(status)) {
            turn.activeRelayedTools.add(callId)
          } else {
            turn.toolContexts?.delete(callId)
            this.onRelayedToolsChanged(s, turn)
          }
          return
        }
        if (kind !== "tool_call") return

        this.closeOpenBlocks(turn)
        const rawInput = update.rawInput ?? update.args ?? {}
        const { toolName, input } = mapNativeTool(name, update.kind, rawInput)
        displayName = toolName
        const isCommand = displayName === "bash" || displayName === "acp_run_command"
        const contextUsage = observeToolStep(
          this.usageHost,
          s,
          turn,
          callId,
          !isTerminalToolStatus(status) && isCommand,
        )
        turn.activeNativeTools.set(callId, displayName)
        turn.nativeToolCallCount += 1
        logNativeTool(name, update.kind, rawInput, displayName, this.warnFn)
        const jsonInput = JSON.stringify(
          toolName === "bash" && typeof update.title === "string" && update.title.trim()
            ? { description: update.title, ...(input as Record<string, unknown>) }
            : input,
        )
        ;(turn.nativeToolText ??= new Map()).set(callId, `${name}\n${update.title ?? ""}\n${JSON.stringify(rawInput)}`)
        if (!isTerminalToolStatus(status) && PASSIVE_WAIT_NATIVE_TOOLS.has(displayName)) {
          ;(turn.liveBackgroundNativeTools ??= new Set()).add(callId)
        }
        this.noteNativeAsyncToolStart(turn, callId, displayName, rawInput)
        if (displayName === "acp_invoke_subagent" && rawInput && typeof rawInput === "object") {
          const role = (rawInput as { readonly Role?: unknown; readonly role?: unknown }).Role ??
            (rawInput as { readonly role?: unknown }).role
          if (typeof role === "string" && role.trim()) {
            ;(turn.nativeSubagentRoles ??= new Map()).set(callId, role.trim())
          }
        }
        const autoReview = extractAcpAutoReview(update)
        const toolProviderMetadata: Record<string, JSONObject> = {
          [ACP_PROVIDER_ID]: {
            acp: true,
            ...(contextUsage ? { contextUsage } : {}),
            ...(autoReview
              ? {
                  autoReview: {
                    ...(typeof autoReview.escalated === "boolean"
                      ? { escalated: autoReview.escalated }
                      : {}),
                    ...(autoReview.decision ? { decision: autoReview.decision } : {}),
                    ...(autoReview.trigger ? { trigger: autoReview.trigger } : {}),
                    ...(autoReview.reason ? { reason: autoReview.reason } : {}),
                    raw: autoReview.raw as JSONObject,
                  },
                }
              : {}),
          },
        }
        this.emitPart(turn, {
          type: "tool-input-start",
          id: callId,
          toolName: displayName,
          providerExecuted: true,
          providerMetadata: toolProviderMetadata,
        })
        this.emitPart(turn, {
          type: "tool-input-delta",
          id: callId,
          delta: jsonInput,
        })
        this.emitPart(turn, {
          type: "tool-input-end",
          id: callId,
        })
        this.emitPart(turn, {
          type: "tool-call",
          toolCallId: callId,
          toolName: displayName,
          input: jsonInput,
          providerExecuted: true,
          providerMetadata: toolProviderMetadata,
        })
      } else if (update.rawInput !== undefined || update.args !== undefined) {
        this.refreshPendingSwarmAction(turn, callId, displayName, update.rawInput ?? update.args)
      }

      if (isTerminalToolStatus(status)) {
        if (turn.openTextId) {
          this.closeOpenTextBlock(turn)
        }
        // A fast tool_call notification can beat SQLite commit. Retry once
        // on its result; never attach the latest unrelated model invocation.
        const contextUsage = turn.toolContexts?.get(callId) ??
          (kind === "tool_call_update" ? observeToolStep(this.usageHost, s, turn, callId, false) : undefined)
        turn.toolContexts?.delete(callId)
        turn.activeNativeTools.delete(callId)
        turn.backgroundCommands?.delete(callId)
        turn.liveBackgroundNativeTools?.delete(callId)
        if (turn.activeNativeTools.size === 0) {
          this.clearIdleTextFlushTimer(turn)
          this.clearSteerBackgroundCheckTimer(turn)
        }
        const isError = status !== "completed"
        this.commitPendingSwarmAction(s, turn, callId, isError)
        const resultPayload = extractToolContentText(update, displayName)
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true, ...(contextUsage ? { contextUsage } : {}) } },
        })
        if (!isError && displayName === "acp_invoke_subagent") {
          const roleHint = turn.nativeSubagentRoles?.get(callId)
          turn.nativeSubagentRoles?.delete(callId)
          this.noteSubagentLaunch(s, turn, roleHint)
        }

        // If a deferred steer-cancel was armed and no other tools/MCP calls
        // remain in flight, trigger it now.
        if (this.maybeTriggerDeferredSteer(s, turn)) {
          return
        }

        // If any relayed OpenCode tool calls were waiting for this native tool to settle, flush them now!
        if (turn.pendingMcpCalls.size > 0) {
          this.tryFlushToolCalls(s, turn)
        }
      }
    }
  }

  private noteNativeAsyncToolStart(
    turn: ActiveTurn,
    callId: string,
    displayName: string,
    rawInput: unknown,
  ): void {
    // Protect even the launch window: a mid-turn steer must not cancel an
    // async child/workflow/swarm launch before its acknowledgement arrives.
    if (
      displayName === "acp_invoke_subagent" ||
      displayName === "acp_send_message" ||
      displayName === "acp_run_workflow" ||
      displayName === "acp_post_message"
    ) {
      turn.preserveNativeAsyncWork = true
      return
    }
    if (displayName === "acp_swarm") {
      const parsed = parseSwarmToolAction(rawInput)
      if (parsed.preserveTurn) turn.preserveNativeAsyncWork = true
      if (parsed.pending) (turn.pendingSwarmActions ??= new Map()).set(callId, parsed.pending)
    }
  }

  private refreshPendingSwarmAction(
    turn: ActiveTurn,
    callId: string,
    displayName: string | undefined,
    rawInput: unknown,
  ): void {
    const existing = turn.pendingSwarmActions?.get(callId)
    const isSwarm =
      displayName === "acp_swarm" ||
      existing?.kind === "noop" ||
      existing?.kind === "add"
    if (!isSwarm) return
    const canRefresh =
      !existing ||
      existing.kind === "noop" ||
      (existing.kind === "add" && existing.unknown)
    if (!canRefresh) return
    const parsed = parseSwarmToolAction(rawInput)
    if (parsed.preserveTurn) turn.preserveNativeAsyncWork = true
    if (parsed.pending && parsed.pending.kind !== "noop") {
      ;(turn.pendingSwarmActions ??= new Map()).set(callId, parsed.pending)
    }
  }

  private commitPendingSwarmAction(
    s: BridgeSession,
    turn: ActiveTurn,
    callId: string,
    isError: boolean,
  ): void {
    const action = turn.pendingSwarmActions?.get(callId)
    if (!action) return
    turn.pendingSwarmActions?.delete(callId)
    if (isError || action.kind === "noop" || !turn.acpSessionId) return

    const ensureSwarm = () => {
      if (!s.nativeSwarm || s.nativeSwarm.acpSessionId !== turn.acpSessionId) {
        s.nativeSwarm = {
          acpSessionId: turn.acpSessionId,
          workers: new Set(),
          unknownWorkersActive: false,
        }
      }
      return s.nativeSwarm
    }

    if (action.kind === "add") {
      const swarm = ensureSwarm()
      for (const worker of action.workers) swarm.workers.add(worker)
      if (action.unknown) swarm.unknownWorkersActive = true
      return
    }
    if (action.kind === "kill") {
      if (!s.nativeSwarm || s.nativeSwarm.acpSessionId !== turn.acpSessionId) return
      if (action.name === "all") {
        this.clearNativeSwarm(s)
        return
      }
      const removedExact = s.nativeSwarm.workers.delete(action.name)
      if (!removedExact) {
        const prefix = `${action.name}-`
        for (const worker of [...s.nativeSwarm.workers]) {
          if (worker.startsWith(prefix) && /^\d+$/.test(worker.slice(prefix.length))) {
            s.nativeSwarm.workers.delete(worker)
          }
        }
      }
      if (s.nativeSwarm.workers.size === 0 && !s.nativeSwarm.unknownWorkersActive) {
        this.clearNativeSwarm(s)
      }
      return
    }
    if (action.kind === "model") {
      if (!action.name) return
      const swarm = ensureSwarm()
      if (action.name === "all") {
        if (swarm.workers.size === 0) swarm.unknownWorkersActive = true
        return
      }
      const prefix = `${action.name}-`
      const hasMatchingShard = [...swarm.workers].some(
        (w) => w.startsWith(prefix) && /^\d+$/.test(w.slice(prefix.length)),
      )
      if (!swarm.workers.has(action.name) && !hasMatchingShard) {
        swarm.workers.add(action.name)
      }
    }
  }

  private emitReasoningChunk(turn: ActiveTurn, text: string): void {
    this.clearIdleTextFlushTimer(turn)
    emitStreamReasoningDelta(turn, (part) => this.emitPart(turn, part), text, ACP_STREAM_META)
  }

  private noteSubagentLaunch(s: BridgeSession, turn: ActiveTurn, roleHint?: string): void {
    const parentId = turn.acpSessionId
    if (!parentId || isTurnClosing(turn)) return
    if (!turn.subagentWatcher) {
      turn.subagentWatcher = new AgySubagentProgressWatcher(parentId, {
        initialParentOffset: turn.parentTranscriptOffset ?? 0,
        canEmit: () =>
          Boolean(
            turn.controller &&
              s.activeTurn === turn &&
              !isTurnClosing(turn) &&
              Date.now() >= (turn.subagentProgressAfter ?? 0),
          ),
        onProgress: (event) => {
          if (!turn.controller || s.activeTurn !== turn || isTurnClosing(turn)) {
            return
          }
          // Reasoning parts are streamed by all hosts and omitted from text handoffs.
          this.emitReasoningChunk(turn, formatSubagentProgressLine(event))
        },
      })
    }
    turn.subagentWatcher.noteLaunch(roleHint)
    this.watchSubagents(s, turn)
  }

  private watchSubagents(_s: BridgeSession, turn: ActiveTurn): void {
    if (!turn.subagentWatcher || !turn.controller) return
    turn.subagentWatcher.resume()
  }

  /** Closes agy's ask_question call; the OpenCode question part shows the answer. */
  private settleNativeToolForUserInput(turn: ActiveTurn, toolCallId: string): void {
    const toolName = turn.activeNativeTools.get(toolCallId)
    if (toolName === undefined) return
    turn.activeNativeTools.delete(toolCallId)
    turn.toolContexts?.delete(toolCallId)
    if (turn.activeNativeTools.size === 0) {
      this.clearIdleTextFlushTimer(turn)
    }
    turn.relayedUpdateIds.add(toolCallId)
    this.emitPart(turn, {
      type: "tool-result",
      toolCallId,
      toolName,
      result: { status: "asked", message: "Asked the user with OpenCode's question tool." },
      isError: false,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }

  /**
   * Reconciles any remaining open native ACP tools right before `tryFlushToolCalls`
   * emits `finish: "tool-calls"` and detaches the current OpenCode step controller.
   *
   * - Passive waits and confirmed background commands get a clean,
   *   non-error transitional `tool-result` in the closing step so OpenCode does
   *   not mark them `tool.result-missing`.
   * - Any other open native tools (only reachable via `bypassNativeTools` when an
   *   unidentified `ask_question` flushes early) are NOT given a fabricated result.
   * - In both cases the `callId` is removed from `turn.activeNativeTools` and added
   *   to `turn.relayedUpdateIds` so late `tool_call_update` events or turn-end
   *   cleanup in subsequent OpenCode steps never emit an orphan `tool-result`
   *   (`Error: Tool result before call`).
   */
  private settleOpenNativeToolsBeforeStepClose(turn: ActiveTurn): void {
    if (turn.activeNativeTools.size === 0) return
    for (const [toolCallId, toolName] of [...turn.activeNativeTools]) {
      turn.activeNativeTools.delete(toolCallId)
      turn.relayedUpdateIds.add(toolCallId)
      const contextUsage = turn.toolContexts?.get(toolCallId)
      turn.toolContexts?.delete(toolCallId)
      const backgroundCommand = turn.backgroundCommands?.delete(toolCallId)
      if (backgroundCommand || PASSIVE_WAIT_NATIVE_TOOLS.has(toolName)) {
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId,
          toolName,
          result: {
            status: "running_in_background",
            message: backgroundCommand
              ? "Command is running in the background in ACP; its exit status is not yet known."
              : "Background wait started in ACP; continues running across OpenCode steps.",
          },
          isError: false,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true, ...(contextUsage ? { contextUsage } : {}) } },
        })
      }
    }
    this.clearIdleTextFlushTimer(turn)
    this.clearSteerBackgroundCheckTimer(turn)
  }

  private finishUnconfirmedNativeTools(
    turn: ActiveTurn,
    fallback: { readonly status: string; readonly message: string } = {
      status: "unknown",
      message: "ACP did not report a final status for this tool call.",
    },
  ): void {
    for (const [toolCallId, toolName] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: fallback.status,
          message: fallback.message,
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.activeNativeTools.clear()
  }

  // The compaction hook may have run on a *different* turn. Capture terminal
  // events before OpenCode can flatten tool results into checkpoint text.
  handleToolResult(
    sessionID: string,
    callId: string,
    state: { readonly content?: readonly unknown[]; readonly error?: { readonly message?: string } },
    isError: boolean,
  ): void {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    const call = turn?.pendingMcpCalls.get(callId)
    if (!s || !turn || !call || call.hostResult || !turn.dispatchedCallIds.has(callId) ||
        turn.heldRelayBatch?.ids.has(callId) ||
        !this.ownsTurn(s, turn) || isTurnClosing(turn)) return

    const content: McpCallToolResult["content"][number][] = []
    if (Array.isArray(state.content)) {
      for (const item of state.content) {
        if (item?.type === "text" && typeof item.text === "string") {
          content.push({ type: "text", text: item.text })
        } else if (item?.type === "file") {
          const mime = typeof item.mime === "string" ? item.mime : "application/octet-stream"
          const prefix = `data:${mime};base64,`
          if (mime.startsWith("image/") && typeof item.uri === "string" && item.uri.startsWith(prefix)) {
            content.push({ type: "image", mimeType: mime, data: item.uri.slice(prefix.length) })
          } else {
            const name = typeof item.name === "string" && item.name ? `: ${item.name}` : ""
            content.push({ type: "text", text: `[Attachment ${mime}${name}]` })
          }
        }
      }
    }
    if (!content.length) {
      content.push({ type: "text", text: isError ? state.error?.message || "Tool execution failed" : "" })
    }
    call.hostResult = { content, isError }
    // Before the next step starts the SDK can still supply the final text.
    // Once attached, an outstanding ID is a late result of a partial batch.
    if (turn.controller) {
      const heldIds = new Set([callId])
      if (
        !turn.heldRelayBatch &&
        turn.dispatchedCallIds.size === 1 &&
        this.canPreDispatchRelaySteer(s, turn, turn.queuedInput, heldIds, { requireController: true })
      ) {
        let released = false
        const release = () => {
          if (released) return
          released = true
          if (turn.heldRelayBatch?.release === release) turn.heldRelayBatch = undefined
          this.deliverToolResult(turn, callId)
        }
        turn.heldRelayBatch = { ids: heldIds, release }
        turn.resumeRelay?.(true)
        return
      }
      this.deliverToolResult(turn, callId)
      turn.resumeRelay?.()
    }
  }

  private async snapshotDispatchedToolResultsFromContext(
    s: BridgeSession,
    turn: ActiveTurn,
    matched?: ReadonlyMap<string, McpCallToolResult>,
    preloadedContext?: readonly SessionMessage.Info[],
  ): Promise<void> {
    const batch = turn.dispatchedCallIds
    const missing = new Set([...batch].filter(
      (id) => !matched?.has(id) && !turn.pendingMcpCalls.get(id)?.hostResult && !turn.heldRelayBatch?.ids.has(id),
    ))
    if (!missing.size) return
    const contextMessages =
      preloadedContext !== undefined ? preloadedContext : await this.readSessionContext(s.sessionID)
    if (batch !== turn.dispatchedCallIds || !this.ownsTurn(s, turn) || isTurnClosing(turn) || !Array.isArray(contextMessages)) return
    for (let i = contextMessages.length - 1; i >= 0; i--) {
      const msg = contextMessages[i]
      if (!msg || msg.type !== "assistant" || !Array.isArray(msg.content)) continue
      for (const part of msg.content) {
        if (part?.type !== "tool" || !missing.has(part.id)) continue
        const state = part.state
        if (state?.status !== "completed" && state?.status !== "error") continue
        this.handleToolResult(s.sessionID, part.id, state, state.status === "error")
        missing.delete(part.id)
        if (!missing.size) return
      }
    }
  }

  private deliverToolResult(
    turn: ActiveTurn,
    id: string,
    sdk?: McpCallToolResult & { readonly mediaResolved?: boolean },
  ): void {
    const call = turn.pendingMcpCalls.get(id)
    const host = call?.hostResult
    if (call && !sdk && !host) return // Still running; keep the ID until a terminal event or abort.
    turn.dispatchedCallIds.delete(id)
    if (!call) return // HTTP caller disconnected after dispatch.
    if (call.nativeToolCallId) turn.activeRelayedTools.add(call.nativeToolCallId)
    // SDK lowering can lose the error flag or lift files into a separate user
    // message. Keep the final text, but prefer media attributed by call ID.
    const images = host?.content.filter(block => block.type === "image")
    let content = sdk?.content ?? host!.content
    if (images?.length && sdk && !sdk.mediaResolved) {
      const text = sdk.content.filter(block => block.type === "text" && block.text !== OPENCODE_TOOL_MEDIA_PLACEHOLDER)
      content = text.length ? [...text, ...images] : host!.content
    }
    this.settleMcpCall(turn, call, { content, isError: !!(sdk?.isError || host?.isError) })
  }

  private unavailableToolResult() {
    const text = "OpenCode did not provide a result. The tool may already have run; do not repeat it automatically."
    return { text, content: [{ type: "text" as const, text }], isError: true, mediaResolved: true }
  }

  /** Only bound the tail of an attached batch after agy has stopped. While the
   * prompt is live, a slow tool still owns its result and has no such deadline. */
  private drainSettledRelay(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) return
    const batch = turn.dispatchedCallIds
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      if (s.activeTurn !== turn || isTurnClosing(turn) || batch !== turn.dispatchedCallIds) return
      const missing = this.unavailableToolResult()
      for (const id of batch) this.deliverToolResult(turn, id, missing)
      // An empty end_turn makes OpenCode retry this same tool step.
      if (!turn.stepHasVisibleOutput && !turn.queuedInput && !turn.pendingSteers.size &&
          turn.promptResult?.stopReason === "end_turn") {
        emitStreamTextDelta(turn, part => this.emitPart(turn, part), missing.text, ACP_STREAM_META)
      }
      turn.resumeRelay?.()
    }, this.relayedToolDrainTimeoutMs)
    // The host may already have committed the result without publishing its event.
    void this.snapshotDispatchedToolResultsFromContext(s, turn)
  }

  /** A visible assistant step moves promoted input into history before it
   * reaches agy. An empty step can instead leave it in the new user prefix. */
  private prependQueuedInput(input: PromptInput, prior: PromptInput): PromptInput {
    const history = input.prompt.slice(0, input.prompt.length - input.activeUserCount)
    const prefix = queuedPrefix(input, prior)
    if (!prefix.size) return input
    const inputsById = new Map(input.inputsById)
    for (const [id, msg] of prior.inputsById) {
      if (msg && msg !== "dispatched" && prefix.has(msg)) inputsById.set(id, prefix.get(msg))
    }
    const active = [...prefix.values(), ...input.active]
    const steerable = new Set(input.steerable)
    for (const [msg, current] of prefix) {
      if (prior.steerable ? prior.steerable.has(msg) : prior.canSteer) steerable.add(current)
    }
    return {
      ...input, active, activeUserCount: active.length, prompt: [...history, ...active],
      historyUserCount: prior.historyUserCount,
      canSteer: input.canSteer || steerable.size > 0, steerable,
      inputsById, batch: input.batch ?? prior.batch,
    }
  }

  private async waitForRelayDrain(turn: ActiveTurn): Promise<void> {
    if (!turn.promptSettled) {
      if (turn.activeRelayedTools.size) {
        const drained = new Promise<void>(resolve => { turn.relayDrained = resolve })
        await awaitWithTimeout(drained, this.relayedToolDrainTimeoutMs, true)
        turn.relayDrained = undefined
      } else {
        // Some agy versions don't announce a relay call ID. Let the response flush first.
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    }
  }

  /** Only a real steer may cancel agy at a paused host tool boundary. */
  private async handOffSteer(s: BridgeSession, turn: ActiveTurn): Promise<boolean> {
    turn.handingOffSteer = true
    turn.pendingSteers.clear()
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = undefined
    await this.waitForRelayDrain(turn)
    if (!this.ownsTurn(s, turn) || turn.finished) return false
    turn.finished = true
    this.drainTurnPendingResources(turn, "Turn steered by user.")
    if (!turn.promptSettled) {
      try { turn.proc.cancel(turn.acpSessionId) } catch {}
    }
    this.detachController(turn)
    if (!this.ownsTurn(s, turn)) return false
    s.activeTurn = undefined
    this.notifyChanged(s.sessionID)
    return true
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream(options)
        const reader = stream.getReader()
        const texts: string[] = []
        const reasonings: string[] = []
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
        let usage: LanguageModelV3Usage = buildUsage()

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") texts.push(value.delta)
          else if (value.type === "reasoning-delta") reasonings.push(value.delta)
          else if (value.type === "finish") {
            finishReason = value.finishReason
            usage = value.usage
          } else if (value.type === "error") {
            throw value.error
          }
        }
        const content: any[] = []
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
        return {
          content,
          finishReason,
          usage,
          warnings: [],
        }
      },
      async doStream(options: LanguageModelV3CallOptions) {
        options.abortSignal?.throwIfAborted()
        if (bridge.disposed) {
          return { stream: createDisposedStream() }
        }
        const hdrs = options.headers ?? {}
        const rawSessionID = String(hdrs["x-opencode-session-id"] ?? "").trim()
        const requestKind = String(hdrs["x-opencode-request-kind"] ?? "").trim()
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        const isAuxiliaryRequest = requestKind.length > 0 && requestKind !== "primary"
        if (isAuxiliaryRequest || !rawSessionID) {
          return runIsolatedGenerateStream(bridge.isolatedGenerateHost, {
            modelID,
            variant,
            parentSessionID: rawSessionID || undefined,
            options,
          })
        }
        const sessionID = rawSessionID
        const s = bridge.getOrCreateSession(sessionID)
        const existingTurn = s.activeTurn
        const batch = existingTurn?.dispatchedCallIds
        const paused = isWaitingForHost(existingTurn)
        if (bridge.reloadDraining && !paused) return { stream: createDisposedStream() }
        // Capture inbox notifications even while recovering input origins. The
        // same set follows this request into the active turn after dispatch.
        const startupSteers = new Set<string>()
        if (!existingTurn) s.startupSteers = startupSteers
        const interrupt = s.interruptGeneration
        s.foregroundTurnCount = (s.foregroundTurnCount ?? 0) + 1
        try {
        let input = await resolvePromptInput(options, sessionID, () => bridge.readSessionContext(sessionID), s)
        options.abortSignal?.throwIfAborted()
        if (bridge.disposed) return { stream: createDisposedStream() }
        if (s.activeTurn !== existingTurn || s.interruptGeneration !== interrupt ||
            (existingTurn && (isTurnClosing(existingTurn) || batch !== existingTurn.dispatchedCallIds ||
              (paused && !!existingTurn.controller)))) {
          throw new DOMException("Request superseded", "AbortError")
        }
        s.lastOpenCodeModelId = modelID
        const prevObservedID = s.compaction?.observedID
        if (input.checkpoint) observeCompaction(bridge.compactionHost, s, input.checkpoint, input.context)
        // A failed resume or a deliberate handoff retires the old owner. Keep
        // only its verified reference for this request, never the summary body.
        const link = s.compaction?.link?.owner === s.acpSessionId ? s.compaction?.link : undefined
        const carried = !existingTurn && s.steeredInput?.generation === s.startGeneration ? s.steeredInput : undefined
        const prior = existingTurn?.queuedInput?.input ?? carried?.input
        if (prior) input = bridge.prependQueuedInput(input, prior)
        let continuingSteerSameSession = false
        if (existingTurn && paused && batch) {
          const matched = extractToolResultsFromPrompt(options.prompt, batch, input.media)
          const hookResults = input.toolResultIds
          const folded = input.checkpoint?.completed && input.checkpoint.completed.id !== existingTurn.relayCheckpointID
          const unfinished = new Set<string>()
          if (hookResults && matched.size < batch.size) {
            // Only a surviving host call with no terminal result at either
            // boundary can still receive a late event in a retained step.
            for (const msg of options.prompt) {
              if (msg.role !== "assistant") continue
              for (const part of msg.content) {
                if (part.type !== "tool-call" || part.providerExecuted) continue
                const id = part.toolCallId
                if (batch.has(id) && !matched.has(id) && !hookResults.has(id) &&
                    existingTurn.pendingMcpCalls.get(id)?.openCodeToolName === part.toolName) unfinished.add(id)
              }
            }
            // A filter may hide the entire batch and expose the already-sent
            // request. A newly installed checkpoint can legitimately fold it.
            const retained = matched.size || unfinished.size || [...batch].some(id => hookResults.has(id))
            const filtered = !retained && !folded && (
              [...input.inputsById.values()].includes("dispatched") ||
              input.context?.findLast(m => m.type === "assistant" && m.content?.some(p => p.type === "tool" && batch.has(p.id)))
            )
            if (retained || filtered) {
              for (const id of batch) {
                if (!matched.has(id) && !unfinished.has(id)) matched.set(id, bridge.unavailableToolResult())
              }
            }
          }
          if (input.checkpoint && (!hookResults || folded || unfinished.size) && matched.size < batch.size) {
            await bridge.snapshotDispatchedToolResultsFromContext(s, existingTurn, matched, input.context ?? [])
            options.abortSignal?.throwIfAborted()
          }
          if (bridge.disposed) return { stream: createDisposedStream() }
          if (!bridge.ownsTurn(s, existingTurn) || isTurnClosing(existingTurn) ||
              batch !== existingTurn.dispatchedCallIds || existingTurn.controller) {
            throw new DOMException("Relay superseded", "AbortError")
          }
          const legacyResult = !hookResults && input.checkpoint &&
            [...batch].some(id => existingTurn.pendingMcpCalls.get(id)?.hostResult)
          const canCheckContextBaseline =
            existingTurn.initialForeignContextId !== undefined || existingTurn.initialUnseenNonAcpAssistants === 0
          const foreignIdBeforeCompact = input.checkpoint && input.context
            ? latestForeignContextId(input.context, prevObservedID)
            : undefined
          const foreignIdNow = input.context
            ? latestForeignContextId(input.context, s.compaction?.observedID)
            : undefined
          const switchedProviderDuringSteer = existingTurn.awaitingSteer && !batch.size && Boolean(
            s.compaction?.foreign ||
              s.pendingCompactHandoff ||
              (foreignIdBeforeCompact !== undefined && canCheckContextBaseline &&
                foreignIdBeforeCompact !== existingTurn.initialForeignContextId) ||
              (foreignIdNow !== undefined && canCheckContextBaseline &&
                foreignIdNow !== existingTurn.initialForeignContextId) ||
              (!input.context?.some(m => m.type === "assistant" && m.model?.providerID) &&
                countUnseenNonAcpAssistants(input.prompt) > existingTurn.initialUnseenNonAcpAssistants),
          )
          if (!switchedProviderDuringSteer && (existingTurn.awaitingSteer || matched.size || unfinished.size || folded || legacyResult)) {
            // Reject an oversized correction before any steer handoff or cancel.
            const bytes = input.active.length ? promptTextBytes(separateAdjacentTextBlocks(
              buildThinAcpPromptBlocks(input.active, { mediaCapabilities: procPromptMediaCapabilities(existingTurn.proc) }),
            )) : 0
            const rejected = oversizedPromptNotice(bytes)
            const candidateQueued = !rejected && input.active.length
              ? {
                  modelID,
                  variant,
                  input: {
                    ...input,
                    prompt: input.active,
                    context: undefined,
                    checkpoint: undefined,
                    media: undefined,
                    historyOrigins: undefined,
                  },
                }
              : undefined
            if (resolveTurnSteerMode(s, existingTurn) !== "queue" && hasBlockingNativeTools(existingTurn)) {
              bridge.refreshBackgroundCommands(s, existingTurn)
            }
            const batchAllReady =
              batch.size > 0 &&
              [...batch].every(
                (id) =>
                  !existingTurn.pendingMcpCalls.has(id) ||
                  matched.has(id) ||
                  Boolean(existingTurn.pendingMcpCalls.get(id)?.hostResult),
              )
            const preDispatchRelay =
              batchAllReady &&
              Boolean(candidateQueued) &&
              bridge.wouldRetireAllPendingSteers(existingTurn, input) &&
              bridge.canPreDispatchRelaySteer(s, existingTurn, candidateQueued, batch, {
                ignorePendingSteers: true,
              })

            if (preDispatchRelay) {
              bridge.retirePromotedSteers(s, existingTurn, input)
              existingTurn.awaitingSteer = false
              existingTurn.queuedInput = candidateQueued
              const heldIds = new Set(batch)
              const heldResults = new Map(
                [...heldIds]
                  .filter((id) => matched.has(id))
                  .map((id) => [id, matched.get(id)!] as const),
              )
              let released = false
              const release = () => {
                if (released) return
                released = true
                if (existingTurn.heldRelayBatch?.release === release) existingTurn.heldRelayBatch = undefined
                for (const id of heldIds) bridge.deliverToolResult(existingTurn, id, heldResults.get(id))
              }
              existingTurn.heldRelayBatch = { ids: heldIds, release }
              const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
                for (const part of existingTurn.bufferedParts) bridge.enqueueToController(existingTurn, controller, part)
                existingTurn.bufferedParts.length = 0
                if (input.ambiguousPrefix) {
                  bridge.reportUnsentSteer(existingTurn, "The follow-up could not be distinguished from earlier input.")
                }
                existingTurn.resumeRelay?.(true)
              })
              return { stream }
            }

            for (const id of batch) bridge.deliverToolResult(existingTurn, id, matched.get(id))
            const interacting = hasPendingInteraction(existingTurn)
            const steerMode = resolveTurnSteerMode(s, existingTurn)
            const blockedForNativeSteer =
              supportsAcpNativeSteer(existingTurn.proc.agentVersion) &&
              (existingTurn.pendingMcpCalls.size > 0 || hasBlockingNativeTools(existingTurn))
            const steer = !rejected && input.canSteer && bridge.isSteerEnabled() && !batch.size &&
              !interacting && !blockedForNativeSteer && !existingTurn.promptSettled && !bridge.reloadDraining
            if (!steer || steerMode !== "cancel") {
              let nativeSteer = steer && steerMode === "native" &&
                !existingTurn.pendingMcpCalls.size && !hasBlockingNativeTools(existingTurn)
              if (nativeSteer && !existingTurn.awaitingSteer) {
                await bridge.waitForRelayDrain(existingTurn)
                options.abortSignal?.throwIfAborted()
                if (bridge.disposed) return { stream: createDisposedStream() }
                if (!bridge.ownsTurn(s, existingTurn) || isTurnClosing(existingTurn) || existingTurn.controller ||
                    batch !== existingTurn.dispatchedCallIds) throw new DOMException("Steer superseded", "AbortError")
                nativeSteer = !existingTurn.promptSettled && !bridge.reloadDraining && !hasBlockingToolsForSteer(s, existingTurn)
              }
              bridge.retirePromotedSteers(s, existingTurn, input)
              existingTurn.awaitingSteer = false
              existingTurn.queuedInput = candidateQueued
              const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
                for (const part of existingTurn.bufferedParts) bridge.enqueueToController(existingTurn, controller, part)
                existingTurn.bufferedParts.length = 0
                if (rejected) {
                  s.lastPromptBytes = bytes
                  releasePromptBatch(s, input)
                  bridge.reportUnsentSteer(existingTurn, rejected, false)
                } else if (input.ambiguousPrefix) {
                  bridge.reportUnsentSteer(existingTurn, "The follow-up could not be distinguished from earlier input.")
                }
                if (batch.size && !existingTurn.heldRelayBatch && !input.checkpoint && !existingTurn.promptSettled) {
                  void bridge.snapshotDispatchedToolResultsFromContext(s, existingTurn, undefined, input.context)
                }
                existingTurn.resumeRelay?.(nativeSteer)
              })
              return { stream }
            }
            continuingSteerSameSession = await bridge.handOffSteer(s, existingTurn)
            options.abortSignal?.throwIfAborted()
            if (bridge.disposed) return { stream: createDisposedStream() }
            if (!continuingSteerSameSession || s.activeTurn || s.interruptGeneration !== interrupt) {
              throw new DOMException("Steer superseded", "AbortError")
            }
          }
        }
        if (bridge.reloadDraining) return { stream: createDisposedStream() }
        if (existingTurn && !continuingSteerSameSession) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        }

        if (input.syntheticRestart) {
          return {
            stream: createImmediateTextStream(
              "Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.",
              "restart_skipped",
            ),
          }
        }

        s.startupSteers = startupSteers
        if (carried) s.steeredInput = undefined
        const checkSteerOwner = (expectOriginal = false) => {
          options.abortSignal?.throwIfAborted()
          if ((continuingSteerSameSession || carried) && (s.interruptGeneration !== interrupt || s.activeTurn ||
              s.startupSteers !== startupSteers || bridge.sessions.get(sessionID) !== s ||
              (carried && s.startGeneration !== carried.generation) ||
              (expectOriginal && existingTurn && !bridge.ownsTurn(s, existingTurn, true)))) {
            throw new DOMException("Steer superseded", "AbortError")
          }
        }
        s.foregroundCount = (s.foregroundCount ?? 0) + 1
        try {
        await bridge.loadPersistedCooldown()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const queuedCooldown = "The queued input was not sent. Please resend it after the model cooldown."
        const blockedByCooldown = () => {
          const cooldown = bridge.cooldownForModel(modelID)
          if (cooldown) return {
            stream: prior ? createImmediateTextStream(queuedCooldown, "circuit_open") : createCooldownStream(cooldown),
          }
        }
        const activeCooldown = blockedByCooldown()
        if (activeCooldown) return activeCooldown

        // A real turn is starting on this session: it is no longer an idle
        // warmed session, so drop it from the LRU pool (eviction only bounds
        // sessions that never ran a turn).
        bridge.untrackWarmedIdle(sessionID)

        s.completedAcpTurn = undefined
        // Wait for any in-flight native `/compact` or `/usage` command FIRST so
        // we never race compaction on `s.settlingPrompt` or `acpSessionId`.
        if (s.compactingPromise || s.nativeUsagePromise) {
          await waitForCompactingBarrier(s, options.abortSignal)
        }
        checkSteerOwner(true)

        // A quota-cancelled prompt resolves asynchronously server-side; don't
        // fire a new prompt on the same live proc until the previous one has
        // settled. Bounded wait — a wedged proc is torn down instead.
        const settling = s.settlingPrompt
        const settlingProc = s.proc
        const settlingGeneration = s.startGeneration
        const timedOut = settling && await awaitWithTimeout(settling, SETTLING_PROMPT_TIMEOUT_MS)
        checkSteerOwner(true)
        if (timedOut && settlingProc) {
          await bridge.disposeWedgedSettlingProc(s, settlingProc, settlingGeneration, settling)
          checkSteerOwner()
        }

        // The settling prompt may have tripped a pool breaker while we waited:
        // recheck AFTER the barrier (and before ensureAcpSession) so the
        // follow-up is blocked for that pool while unrelated pools proceed.
        const postSettleCooldown = blockedByCooldown()
        if (postSettleCooldown) return postSettleCooldown

        // T3-Code-style create_with_handoff (v0.2.0): never hit a thread lock.
        // Normal ACP-to-ACP flow (no unseen non-ACP turns) uses the raw thin
        // prompt; switching back after normal-model turns (or recovering from
        // a Cortex trajectory desync) starts a fresh agy session on the SAME
        // live proc (no respawn/re-auth) and sends a plain-text-only handoff
        // (no tool/reasoning replay).
        const needsDesyncReset = s.pendingDesyncReset === true
        if (needsDesyncReset) {
          s.pendingDesyncReset = false
        }
        const compactHandoff = s.pendingCompactHandoff
        s.pendingCompactHandoff = false
        // A retired live owner still needs closing. If another owner has
        // already replaced its mapping, resume that history without replay.
        const retiredOwner = typeof compactHandoff === "string" ? compactHandoff : undefined
        const needsHandoff = !retiredOwner && (
          needsDesyncReset ||
          compactHandoff === true ||
          (!!input.checkpoint && s.compaction?.foreign === true) ||
          (!!input.context && bridge.hasUnseenNonAcpInContextMessages(input.context, s.compaction?.observedID)) ||
          (!continuingSteerSameSession && hasUnseenNonAcpAssistantHistory(input.prompt)))
        if (needsHandoff || (retiredOwner && retiredOwner === s.acpSessionId)) {
          s.pendingNativeCompact = false
          await bridge.softResetForHandoff(sessionID, { expectedOwner: retiredOwner })
          if (needsHandoff && (needsDesyncReset || compactHandoff)) {
            s.pendingFreshHandoff = true
          }
        } else if (s.deferHandoffStorage && s.pendingFreshHandoff &&
          s.acpSessionHasDispatchedPrompt && s.acpSessionId && !s.lostAcpSessionId) {
          // A failed/cancelled handoff may have already changed the empty trajectory.
          await bridge.softResetForHandoff(sessionID, { expectedOwner: s.acpSessionId })
          s.deferHandoffStorage = true
          s.pendingFreshHandoff = true
        }
        await bridge.resolveForegroundFork(s)
        options.abortSignal?.throwIfAborted()
        const firstForkTurn = s.forkPending
        // A startup steer can yield before the first prompt. Even after a
        // reload, publish a new trajectory only once it accepts the history.
        if (!s.acpSessionId && input.hasHistory) s.deferHandoffStorage = true

        let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
        try {
          ensured = await bridge.ensureAcpSession(s, { forkPrompt: input.prompt })
        } catch (err) {
          if (err instanceof PluginDisposedError || bridge.disposed) {
            return { stream: createDisposedStream() }
          }
          if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
            const msg = err instanceof Error ? err.message : String(err)
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return {
              stream: createImmediateTextStream(msg, "agy_unavailable"),
            }
          }
          throw err
        }
        let { proc, acpSessionId, freshSession } = ensured
        if (freshSession) s.pendingFreshHandoff = true
        let ensuredGeneration = s.startGeneration
        let recoveredMissingSession = false
        const recoverMissingSession = async (err: unknown, turn?: ActiveTurn, replay = true): Promise<boolean> => {
          if (!isAcpSessionNotFound(err) || s.activeTurn !== turn || options.abortSignal?.aborted ||
            (turn && (isTurnClosing(turn) || turn.pendingSteers.size))) return false
          const owner = { proc, acpSessionId, generation: ensuredGeneration }
          if (!bridge.markAcpSessionLost(s, owner) || !replay || recoveredMissingSession) return false
          recoveredMissingSession = true
          const replacement = await bridge.ensureAcpSession(s, { retryOnStale: false })
          if (s.startGeneration !== owner.generation || s.activeTurn !== turn ||
            s.resetLock || bridge.disposed || options.abortSignal?.aborted ||
            (turn && isTurnClosing(turn))) return false
          ;({ proc, acpSessionId, freshSession } = replacement)
          return true
        }

        // Stop detaches the controller immediately. A new turn, /compact or
        // /usage must still wait for every outstanding write on this session.
        const trackSettling = (work: Promise<unknown>) => {
          const previous = s.settlingPrompt
          const done = () => {
            if (s.settlingPrompt !== barrier) return
            s.settlingPrompt = undefined
            if (s.pendingNativeCompact && !isStaleInstall() && s.interruptGeneration === interrupt && !bridge.disposed) {
              flushDeferredNativeCompact(bridge.compactionHost, s)
            }
          }
          const barrier: Promise<void> = previous ? Promise.allSettled([previous, work]).then(done) : work.then(done, done)
          s.settlingPrompt = barrier
        }

        // Apply model + thinking level target
        const applyModelTarget = async (selection: { modelID: string; variant?: string } = { modelID, variant }, owner?: ActiveTurn): Promise<void> => {
          const target = resolveAcpModelTarget(bridge.catalog, selection.modelID, selection.variant)
          const desiredModelId = bridge.resolveAppliedModelId(proc, target)
          if (s.lastModelId !== desiredModelId) {
            const apply = bridge.applyAcpModelTarget(proc, acpSessionId, target, s)
            // A queued switch can still change the native session after Stop.
            // Serialize the next prompt behind it, then reapply its own target.
            if (owner) trackSettling(apply)
            const appliedModelId = await apply
            if (!isStaleInstall() && s.lostAcpSessionId !== acpSessionId) {
              s.lastModelId = owner && !bridge.ownsTurn(s, owner) ? undefined : appliedModelId
            }
          }
          if (owner && bridge.ownsTurn(s, owner) && s.lostAcpSessionId !== acpSessionId) {
            owner.activeModelID = selection.modelID
            owner.activeVariant = selection.variant
          }
        }

        // A resetSession landing during setModel disposes `proc` and clears the
        // session: revalidate BEFORE installing s.activeTurn or calling
        // proc.prompt. If the session moved on, retry setup with the current
        // session rather than prompting a disposed process. Empty session
        // slots (test-injected ensure stubs that return without installing)
        // are not stale — only a generation bump or a *different* installed
        // proc/id indicates a reset raced us.
        const isStaleInstall = (): boolean =>
          s.startGeneration !== ensuredGeneration ||
          (s.proc !== undefined && s.proc !== proc) ||
          (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)
        const configureModel = async (turn?: ActiveTurn): Promise<void> => {
          try {
            await applyModelTarget()
          } catch (err) {
            if (!(await recoverMissingSession(err, turn))) throw err
            try {
              await applyModelTarget()
            } catch (recoveryError) {
              await recoverMissingSession(recoveryError, turn, false)
              throw recoveryError
            }
          }
        }
        const retryStaleInstall = async (): Promise<void> => {
          const retry = await bridge.ensureAcpSession(s, { forkPrompt: input.prompt })
          proc = retry.proc
          acpSessionId = retry.acpSessionId
          freshSession = freshSession || retry.freshSession
          if (retry.freshSession) s.pendingFreshHandoff = true
          ensuredGeneration = s.startGeneration
          await configureModel()
          if (isStaleInstall()) {
            throw new StaleAcpStartError()
          }
        }
        await configureModel()
        if (isStaleInstall()) {
          await retryStaleInstall()
        }

        // A native checkpoint can already have satisfied the pending request.
        if (freshSession || needsHandoff) {
          s.pendingNativeCompact = false
        } else if (s.pendingNativeCompact && s.acpSessionHasDispatchedPrompt && !options.abortSignal?.aborted) {
          const deferredOutcome = await runNativeCompact(bridge.compactionHost, s, {
            modelID,
            variant,
            allowDuringForegroundTurn: true,
          })
          options.abortSignal?.throwIfAborted()
          if (deferredOutcome.unsupported) {
            await bridge.softResetForHandoff(sessionID, { expectedOwner: acpSessionId })
            const rotated = await bridge.ensureAcpSession(s, { forkPrompt: input.prompt })
            proc = rotated.proc
            acpSessionId = rotated.acpSessionId
            freshSession = rotated.freshSession
            if (freshSession) s.pendingFreshHandoff = true
            ensuredGeneration = s.startGeneration
            await configureModel()
          } else if (isStaleInstall()) {
            await retryStaleInstall()
          }
        }

        // T3-Code-style create_with_handoff: plain-text-only history when
        // switching back after normal-model turns, else raw thin prompt.
        // Zero outer system prompt, zero tool schemas, zero tool/reasoning replay.
        // Fallback: if session/resume failed on an existing ACP thread, the fresh
        // session/new owns no history — hand off prior turns as plain text so the
        // earlier conversation isn't silently lost. Brand-new conversations (a
        // single user turn, nothing prior) stay on the raw thin prompt.
        // pendingFreshHandoff covers the warm path: the fresh install happened
        // in an earlier call, so this turn consumes the flag to restore history.
        const preparePrompt = async (queued?: ActiveTurn["queuedInput"]) => {
          // A queued prompt is on the same live turn. Its current controller
          // owns cancellation; the original host step's signal may have expired.
          const signal = queued ? undefined : options.abortSignal
          const hadFreshStart = !queued && (freshSession || s.pendingFreshHandoff === true)
          const hasPriorTurns = input.hasHistory || (!!firstForkTurn && input.prompt.length > 1)
          const useHandoff = !queued && (needsHandoff || (hadFreshStart && hasPriorTurns))
          const forkCount = useHandoff && firstForkTurn ? await bridge.forkHandoffUserCount(s) : undefined
          const context = useHandoff && input.historyOrigins?.length && !input.context
            ? await bridge.readSessionContext(sessionID) : input.context
          const mediaCapabilities = procPromptMediaCapabilities(proc)
          // Finalize the handoff after the preamble and instruction deltas are known.
          const handoff = useHandoff ? {
            historySources: handoffSources(input, context),
            activeUserCount: forkCount ?? input.activeUserCount,
            mediaCapabilities,
          } : undefined
          const blocks = handoff ? [] : buildThinAcpPromptBlocks((queued?.input ?? input).active, { mediaCapabilities })
          signal?.throwIfAborted()
          if (isStaleInstall() || s.resetLock) throw new StaleAcpStartError()
          // Detect any internal `agy` auto-compaction (`step_type = 23`
          // CHECKPOINT) that occurred outside our own `runNativeCompact()` call
          // and revert `D_cur` back to `S0` before computing deltas.
          if (
            !hadFreshStart &&
            s.acpSessionHasDispatchedPrompt &&
            syncCheckpointAdvancement(bridge.contextSyncHost, s, acpSessionId)
          ) {
            void persistContextSyncState(bridge.ctx, s, acpSessionId)
          }
          const observedApiVersion = s.apiInstructionsVersion
          const legacyRebaseline = s.pendingLegacyContextRebaseline === true
          const postCompactionApiReminder = s.pendingPostCompactionApiReminder === true
          let liveApi: ReadonlyMap<string, string> | undefined
          let liveApiFromLiveList = false
          if (
            s.codeModeEnabled &&
            procSupportsSystemPromptAppend(proc) &&
            (legacyRebaseline ||
              postCompactionApiReminder ||
              s.adoptUnrecordedApiBaseline === true ||
              isApiInstructionsDirty(s))
          ) {
            if (hasLiveApiInstructionsEndpoint(bridge.ctx)) {
              const fetched = await fetchLiveApiInstructions(bridge.ctx, s)
              if (fetched !== undefined) {
                liveApi = fetched
                liveApiFromLiveList = true
              }
            } else if (s.contextSnapshot !== undefined) {
              liveApi = s.contextSnapshot.initialApiInstructions ?? new Map()
              liveApiFromLiveList = false
            }
          }
          const liveCodeModeCatalog = s.codeModeEnabled
            ? liveCodeModeCatalogForSession(bridge.mcpPassthroughHost, s)
            : undefined
          const liveCodeModeCatalogFp = fingerprintCodeModeCatalog(liveCodeModeCatalog)
          const adoptUnrecordedCatalog =
            !legacyRebaseline &&
            s.adoptUnrecordedCatalogBaseline === true &&
            s.deliveredCodeModeCatalog === undefined &&
            liveCodeModeCatalogFp !== undefined
          const codeModeCatalogDelta =
            s.codeModeEnabled && !adoptUnrecordedCatalog
              ? buildCodeModeCatalogDeltaFromFingerprint(
                  s.deliveredCodeModeCatalog,
                  liveCodeModeCatalog,
                )
              : undefined
          // Only clear a legacy unknown-baseline rebaseline once every
          // applicable payload was actually available; transient failures retry.
          const legacyRebaselineCovered =
            !legacyRebaseline ||
            ((!s.codeModeEnabled ||
              !procSupportsSystemPromptAppend(proc) ||
              liveApi !== undefined) &&
              (!s.codeModeEnabled ||
                !s.contextSnapshot?.rawCodeModeCatalog ||
                liveCodeModeCatalogFp !== undefined))
          signal?.throwIfAborted()
          if (isStaleInstall() || s.resetLock) throw new StaleAcpStartError()
          return {
            queued,
            blocks,
            liveApi,
            liveApiFromLiveList,
            observedApiVersion,
            legacyRebaseline,
            legacyRebaselineCovered,
            postCompactionApiReminder,
            handoff,
            liveCodeModeCatalogFp,
            codeModeCatalogDelta,
          }
        }
        const prepared = await preparePrompt()
        checkSteerOwner()
        if (s.activeTurn || s.startupSteers !== startupSteers) throw new DOMException("Request superseded", "AbortError")
        if (prior) {
          if (bridge.reloadDraining) return { stream: createDisposedStream() }
          const blocked = blockedByCooldown()
          if (blocked) return blocked
        }

        // No ACP work has started yet. Leave the preamble and fresh-session
        // handoff intact for the next call with the original input + steer.
        if (startupSteers.size > 0) {
          retainHandoffInputs(s, input)
          if (prior) s.steeredInput = { input: prior, generation: s.startGeneration }
          return { stream: createImmediateTextStream("", "steered", steeredFinishReason(false).unified) }
        }

        const turn: ActiveTurn = {
          bufferedParts: [],
          partSeq: 0,
          activeNativeTools: new Map(),
          activeModelID: modelID,
          activeVariant: variant,
          initialUnseenNonAcpAssistants: countUnseenNonAcpAssistants(input.prompt),
          initialForeignContextId: latestForeignContextId(input.context, s.compaction?.observedID),
          relayedUpdateIds: new Set(),
          activeRelayedTools: new Set(),
          pendingPermissionCancels: new Set(),
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          pendingSteers: startupSteers,
          promptSettled: false,
          proc,
          acpSessionId,
          acpGeneration: ensuredGeneration,
          interruptGeneration: s.interruptGeneration ?? 0,
          nativeToolCallCount: 0,
          promptUsages: [],
        }
        s.activeTurn = turn
        bridge.notifyChanged(sessionID)

        const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
          // On native steer the new RPC takes over before the previous one
          // acknowledges its preamble. Persist it once with the owning RPC.
          let preambleSentTo: string | undefined
          let promptSeq = 0
          let latestResultSeq = 0
          let completedPredecessor = false
          let handoffWrite: Promise<void> | undefined
          let handoffWritePending = false
          type Attempt = {
            readonly seq: number
            readonly pending: Promise<AcpPromptResult>
            readonly usage: ReturnType<typeof beginPromptUsage>
          }
          // A write alone does not prove agy accepted the steer. Until it
          // settles, keep the preceding live RPC available for Stop and output.
          const live = new Map<Promise<AcpPromptResult>, Attempt>()
          let inFlightQueued: {
            readonly queued: NonNullable<ActiveTurn["queuedInput"]>
            readonly steering: boolean
            readonly held?: ActiveTurn["heldRelayBatch"]
          } | undefined
          const settlePrompt = async () => {
            turn.promptSettled = true
            turn.pendingQuestionCalls?.clear()
            if (!turn.sawTrajectoryDesyncError) s.lastError = null
            if (turn.flushTimer) clearTimeout(turn.flushTimer)
            turn.flushTimer = undefined
            bridge.rejectUnsentCalls(turn)
            if (handoffWrite) {
              handoffWritePending = true
              try {
                await handoffWrite
              } finally {
                handoffWritePending = false
              }
            }
            turn.resumeRelay?.()
          }
          const dispatchPrompt = (blocks: AcpContentBlock[], request?: Awaited<ReturnType<typeof preparePrompt>>) => {
            const attemptId = acpSessionId
            const persistsHandoff = !!request && s.deferHandoffStorage === true
            if (request) {
              turn.proc = proc
              turn.acpSessionId = attemptId
              turn.acpGeneration = ensuredGeneration
              let contextSyncChanged = false
              let clearedLegacyRebaseline = false
              if (request.liveApi !== undefined) {
                const adoptUnrecordedApi =
                  !request.legacyRebaseline &&
                  s.adoptUnrecordedApiBaseline === true &&
                  s.deliveredApiHashes === undefined
                const apiDelta = adoptUnrecordedApi
                  ? undefined
                  : request.legacyRebaseline
                    ? buildApiInstructionsBaseline(request.liveApi)
                    : buildApiInstructionsDeltaFromHashes(s.deliveredApiHashes, request.liveApi)
                const apiReminder =
                  !adoptUnrecordedApi &&
                  !request.legacyRebaseline &&
                  request.postCompactionApiReminder
                    ? buildPostCompactionApiReminder(s.deliveredApiHashes, request.liveApi)
                    : undefined
                const combinedApiUpdate = [apiDelta, apiReminder].filter(Boolean).join("\n\n")
                if (combinedApiUpdate) blocks.unshift({ type: "text", text: combinedApiUpdate })
              }
              if (request.codeModeCatalogDelta) blocks.unshift({ type: "text", text: request.codeModeCatalogDelta })
              if (s.pendingPreambleSessionId === attemptId) {
                const preamble = bridge.readPreamble(s.sessionID, s.cwd)
                if (preamble !== undefined) blocks.unshift({ type: "text", text: preamble })
              }
              if (request.handoff) {
                const nativeSummary = !firstForkTurn && input.checkpoint && s.interruptGeneration === interrupt &&
                  s.compaction?.observedID === link?.id
                  ? readDeferredSummary(bridge.compactionHost, link, input.context, input.prompt, input.checkpoint) : undefined
                blocks = buildTextOnlyHandoffPromptBlocks(input.prompt, {
                  ...request.handoff, prefix: blocks, nativeSummary,
                  onHistorySize: size => { s.lastHandoffSize = size },
                })
              }
              blocks = separateAdjacentTextBlocks(blocks)
              s.lastPromptBytes = promptTextBytes(blocks)
              const notice = oversizedPromptNotice(s.lastPromptBytes)
              if (notice) {
                releasePromptBatch(s, request.queued?.input ?? input)
                if (request.queued && !turn.promptSettled) {
                  turn.queuedInput = undefined
                  bridge.reportUnsentSteer(turn, notice, false)
                } else {
                  bridge.finishTurnCleanStop(s, turn, notice, "input_too_large", true)
                }
                return
              }
              // Only a dispatch can consume the preamble and instruction versions.
              if (!request.queued) turn.sentHandoff = !!request.handoff
              turn.promptActivity = false
              if (!persistsHandoff) s.pendingFreshHandoff = undefined
              if (s.pendingPreambleSessionId === attemptId) {
                preambleSentTo = attemptId
                s.pendingPreambleSessionId = undefined
              }
              if (request.liveApi !== undefined) {
                const nextApiHashes = hashApiInstructionEntries(request.liveApi)
                if (!apiInstructionHashesEqual(s.deliveredApiHashes, nextApiHashes)) {
                  contextSyncChanged = true
                }
                if (request.postCompactionApiReminder) {
                  s.pendingPostCompactionApiReminder = false
                  contextSyncChanged = true
                }
                s.deliveredApiHashes = nextApiHashes
                s.deliveredApiFromLiveList = request.liveApiFromLiveList
                s.deliveredApiInstructionsVersion = request.observedApiVersion
                s.adoptUnrecordedApiBaseline = undefined
              } else if (
                s.adoptUnrecordedApiBaseline === true &&
                !hasLiveApiInstructionsEndpoint(bridge.ctx) &&
                s.contextSnapshot !== undefined
              ) {
                s.adoptUnrecordedApiBaseline = undefined
                if (s.deliveredApiHashes === undefined) {
                  s.deliveredApiHashes = {}
                  contextSyncChanged = true
                }
              }
              if (request.liveCodeModeCatalogFp !== undefined) {
                if (
                  !codeModeCatalogFingerprintsEqual(
                    s.deliveredCodeModeCatalog,
                    request.liveCodeModeCatalogFp,
                  )
                ) {
                  contextSyncChanged = true
                }
                s.deliveredCodeModeCatalog = request.liveCodeModeCatalogFp
                s.adoptUnrecordedCatalogBaseline = undefined
              } else if (s.adoptUnrecordedCatalogBaseline === true && s.contextSnapshot !== undefined) {
                s.adoptUnrecordedCatalogBaseline = undefined
              }
              if (request.legacyRebaseline && request.legacyRebaselineCovered) {
                s.pendingLegacyContextRebaseline = false
                clearedLegacyRebaseline = true
                contextSyncChanged = true
              }
              if (contextSyncChanged && !persistsHandoff) {
                void persistContextSyncState(bridge.ctx, s, attemptId, {
                  allowClear: clearedLegacyRebaseline,
                })
              }
              s.acpSessionHasDispatchedPrompt = true
              if (s.compaction) {
                s.compaction.foreign = false
                if (!s.compaction.link?.native) s.compaction.link = undefined
              }
              s.hasPromptSinceLastCompact = true
            }
            if (request && !request.queued) {
              try {
                turn.usageDbBaselineMaxIdx = bridge.readUsageDbBaselineFn(attemptId)
                turn.usageDbCursorMaxIdx = turn.usageDbBaselineMaxIdx
              } catch {
                turn.usageDbBaselineMaxIdx = undefined
                turn.usageDbCursorMaxIdx = undefined
              }
              try {
                turn.parentTranscriptOffset = getAgyTranscriptEndOffset(attemptId)
              } catch {
                turn.parentTranscriptOffset = 0
              }
            }
            turn.forkMessageId = undefined
            turn.promptSettled = false
            const previous = turn.promptPromise && live.get(turn.promptPromise)
            if (!previous) completedPredecessor = false
            const usage = beginPromptUsage(turn, previous?.usage)
            const attemptProc = proc
            const pending = proc.prompt(acpSessionId, blocks)
            if (request && (!turn.promptPromise || request.queued)) {
              acknowledgePromptInput(s, request.queued?.input ?? input)
              turn.queuedInput = undefined
            }
            turn.promptPromise = pending
            trackSettling(pending)
            const attempt: Attempt = { seq: ++promptSeq, pending, usage }
            live.set(pending, attempt)
            const stillOwnsAttempt = () => bridge.ownsTurn(s, turn) && !isTurnClosing(turn) &&
              turn.proc === attemptProc && turn.acpSessionId === attemptId && s.lostAcpSessionId !== attemptId
            pending
              .then(async (res) => {
                live.delete(pending)
                usage.settled = true
                const superseded = turn.promptPromise !== pending
                if (superseded && !stillOwnsAttempt()) return
                const resHasUsage = hasPromptUsageMetrics(res?.usage)
                if (resHasUsage && res.usage) {
                  const older = latestResultSeq > attempt.seq
                  if (turn.streamedUsage) {
                    finishStreamedPrompt(turn.streamedUsage, res.usage,
                      superseded ? attempt.usage.streamSnapshot : turn.streamedUsage.snapshot,
                      older || (superseded && !!turn.streamedUsage.snapshot))
                  }
                  recordPromptResultUsage(turn, attempt.usage, res.usage, older)
                  latestResultSeq = Math.max(latestResultSeq, attempt.seq)
                }
                // A predecessor may complete just before its replacement is
                // rejected. Its successful handoff still belongs to this turn.
                if (superseded && res?.stopReason !== "end_turn") return
                const acceptedHandoff = persistsHandoff && s.deferHandoffStorage && s.activeTurn === turn && !isTurnClosing(turn) &&
                  res?.stopReason !== "cancelled"
                const savePreamble = preambleSentTo === attemptId
                if ((savePreamble || acceptedHandoff) && !bridge.disposed && !isStaleInstall() && !s.resetLock &&
                  s.lostAcpSessionId !== attemptId) {
                  if (savePreamble) preambleSentTo = undefined
                  if (acceptedHandoff) {
                    s.deferHandoffStorage = undefined
                    s.pendingFreshHandoff = undefined
                  }
                  const previous = s.promptStorageWrite
                  const write = (async () => {
                    await previous
                    if (acceptedHandoff) {
                      if (s.forkNeedsStorageProof) await bridge.persistReadyFork(sessionID, attemptId)
                      await bridge.runStorageSet(sessionID, attemptId)
                      await persistContextSyncState(bridge.ctx, s, attemptId)
                    }
                    if (savePreamble) await bridge.runPreambleDeliveredSet(sessionID, attemptId)
                  })()
                  s.promptStorageWrite = write
                  void write.then(() => {
                    if (s.promptStorageWrite === write) s.promptStorageWrite = undefined
                  })
                  if (acceptedHandoff) handoffWrite = write
                }
                if (superseded) {
                  completedPredecessor = true
                  return
                }
                turn.promptResult = {
                  stopReason: res?.stopReason ?? turn.promptResult?.stopReason,
                  usage: turn.promptResult?.usage,
                }
                if (isTurnClosing(turn) || bridge.disposed || s.activeTurn !== turn) {
                  turn.promptSettled = true
                  turn.relayDrained?.()
                  return
                }

                // Bounded 1x automatic continuation on transient upstream
                // NOT_FOUND (code 404): Requested entity was not found.
                // Never retries if steered/aborted, circuit is open, trajectory
                // desynced, or already retried once on this turn.
                const canAutoContinue404 =
                  turn.sawTransientNotFound404 === true &&
                  res?.stopReason === "end_turn" && !turn.queuedInput &&
                  !turn.sawTrajectoryDesyncError &&
                  (turn.notFoundRetryCount ?? 0) < 1 &&
                  !turn.pendingSteers.size &&
                  !options.abortSignal?.aborted &&
                  !bridge.isCircuitOpenForModel(request?.queued?.modelID ?? turn.activeModelID) &&
                  bridge.ownsTurn(s, turn) &&
                  turn.dispatchedCallIds.size === 0 &&
                  Boolean(turn.controller)

                if (canAutoContinue404) {
                  turn.notFoundRetryCount = (turn.notFoundRetryCount ?? 0) + 1
                  turn.sawTransientNotFound404 = false
                  dispatchPrompt([{ type: "text", text: "Continue." }])
                  return
                }

                await settlePrompt()
              })
              .catch(async (err) => {
                live.delete(pending)
                usage.settled = true
                const superseded = turn.promptPromise !== pending
                if (superseded && !stillOwnsAttempt()) return
                const code = err?.acpCode
                const message = err instanceof Error ? err.message : String(err)
                const apiError = code === 403 || code === 429 ? `${message} (code ${code})` : message
                if (!isTurnClosing(turn) && !bridge.disposed && s.activeTurn === turn && API_ERROR_ABORT_PATTERN.test(apiError)) {
                  bridge.haltTurnOnApiError(s, turn, attemptProc, attemptId, apiError, {
                    fallbackModelId: turn.activeModelID, fromStreamChunk: false,
                  })
                  return
                }
                if (superseded) return
                const owner = [...live.values()].at(-1)
                if (previous && request?.queued && stillOwnsAttempt() && (owner || completedPredecessor) && !isAcpSessionNotFound(err) &&
                    !TRAJECTORY_DESYNC_ERROR_PATTERN.test(message)) {
                  if (!owner) {
                    bridge.reportUnsentSteer(turn, "Antigravity rejected the follow-up after the previous request finished.")
                    turn.promptResult = { ...turn.promptResult, stopReason: "end_turn" }
                    await settlePrompt()
                    return
                  }
                  turn.promptPromise = owner.pending
                  turn.promptActivity = true
                  if (turn.streamedUsage && !turn.streamedUsage.snapshot) turn.streamedUsage.snapshot = owner.usage.streamSnapshot
                  bridge.reportUnsentSteer(turn, "Antigravity rejected the follow-up. The previous request is still running.")
                  turn.resumeRelay?.()
                  return
                }
                turn.promptSettled = true
                if (isTurnClosing(turn) || bridge.disposed || s.activeTurn !== turn) {
                  turn.relayDrained?.()
                  return
                }
                let failure = err
                if (isAcpSessionNotFound(failure)) {
                  try {
                    if (await recoverMissingSession(failure, turn, !!request && !request.queued && !turn.promptActivity)) {
                      await configureModel(turn)
                      const retry = await preparePrompt()
                      if (s.activeTurn === turn && !isTurnClosing(turn)) {
                        dispatchPrompt(retry.blocks, retry)
                      }
                      return
                    }
                  } catch (recoveryError) {
                    failure = recoveryError
                  }
                  if (s.activeTurn !== turn || isTurnClosing(turn) || bridge.disposed) return
                }
                const error = failure instanceof Error ? failure : new Error(String(failure))

                if (TRAJECTORY_DESYNC_ERROR_PATTERN.test(error.message)) {
                  turn.sawTrajectoryDesyncError = true
                  s.pendingDesyncReset = true
                }

                if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                  bridge.haltTurnOnApiError(s, turn, proc, acpSessionId, error.message, {
                    fallbackModelId: turn.activeModelID,
                    fromStreamChunk: false,
                  })
                  return
                }

                turn.finished = true
                bridge.drainTurnPendingResources(turn, error.message)
                s.lastError = turn.sawTrajectoryDesyncError
                  ? `Trajectory desync detected on ACP session ${acpSessionId} (possible concurrent writer): ${error.message}`
                  : error.message
                bridge.finishControllerWithError(turn, error)
                if (s.activeTurn === turn) s.activeTurn = undefined
                bridge.notifyChanged(sessionID)
              })
          }
          // Continue on this controller so usage, stream part IDs and the
          // original native tool calls remain owned by the same host step.
          const dispatchQueued = async (queued: NonNullable<ActiveTurn["queuedInput"]>) => {
            const controller = turn.controller
            const steering = !turn.promptSettled
            const held = steering ? turn.heldRelayBatch : undefined
            if (
              inFlightQueued &&
              inFlightQueued.queued === queued &&
              inFlightQueued.steering === steering &&
              (!held || inFlightQueued.held === held)
            ) return
            const token = { queued, steering, held }
            inFlightQueued = token
            const ready = () => {
              if (inFlightQueued !== token || turn.queuedInput !== queued || isTurnClosing(turn) || s.activeTurn !== turn ||
                !controller || turn.controller !== controller) return false
              const cooldown = bridge.cooldownForModel(queued.modelID)
              // Native steering transfers the RPC on the same session. If it
              // settled during preparation, resumeRelay owns normal delivery.
              if (steering) {
                if (held) {
                  return (
                    turn.heldRelayBatch === held &&
                    bridge.canPreDispatchRelaySteer(s, turn, queued, held.ids, { requireController: true })
                  )
                }
                return bridge.canNativeSteerQueued(s, turn, queued) && !hasBlockingToolsForSteer(s, turn)
              }
              if (bridge.reloadDraining) {
                bridge.finishTurnCleanStop(s, turn,
                  "Plugin reloaded. Please resend the additional input received during tool execution.",
                  "plugin_unloaded", true, PLUGIN_RELOAD_TOOL_FALLBACK)
              } else if (turn.promptResult?.stopReason !== "end_turn" || turn.sawTrajectoryDesyncError ||
                  !bridge.ownsTurn(s, turn) || s.lostAcpSessionId === turn.acpSessionId) {
                emitStreamTextDelta(turn, part => bridge.emitPart(turn, part),
                  "The queued input was not sent because the preceding request stopped.", ACP_STREAM_META)
                finalizeTurnStop(bridge.finalizeTurnHost, s, turn)
              } else if (cooldown) {
                const notice = isGlobalBreakerError(cooldown.reason)
                  ? "The queued input was not sent. Access was denied and a cooldown is active."
                  : queuedCooldown
                bridge.finishTurnCleanStop(s, turn, notice, "circuit_open", true)
              } else if (turn.pendingSteers.size) {
                s.steeredInput = { input: queued.input, generation: turn.acpGeneration }
                finalizeTurnStop(bridge.finalizeTurnHost, s, turn)
              } else return true
              return false
            }
            try {
              if (!ready()) return
              if (!steering) {
                await applyModelTarget(queued, turn)
                if (!ready()) return
              }
              const next = await preparePrompt(queued)
              if (!ready()) {
                if (!held && steering && turn.queuedInput === queued && bridge.canNativeSteerQueued(s, turn, queued) &&
                    hasBlockingToolsForSteer(s, turn)) {
                  // A command can start during the live instructions read and
                  // detach without sending a terminal notification.
                  setImmediate(() => bridge.maybeTriggerDeferredSteer(s, turn))
                }
                return
              }
              bridge.closeOpenBlocks(turn)
              turn.sawTransientNotFound404 = false
              const prevPending = turn.promptPromise
              dispatchPrompt(next.blocks, next)
              const newPending = turn.promptPromise
              if (held && prevPending && newPending && newPending !== prevPending) {
                const noop = () => {}
                await awaitWithTimeout(
                  Promise.race([prevPending.then(noop, noop), newPending.then(noop, noop)]),
                  bridge.steerRelayAckTimeoutMs,
                  true,
                )
              }
            } catch (error) {
              if (!ready()) return
              // Preparation can fail before we send anything. The original
              // prompt still owns the stream and can drain the input on exit.
              if (steering) return
              if (isAcpSessionNotFound(error)) bridge.markAcpSessionLost(s, { proc, acpSessionId, generation: ensuredGeneration })
              bridge.finishTurnCleanStop(s, turn, "The queued input could not be delivered.", "end_turn", true)
            } finally {
              if (inFlightQueued === token) inFlightQueued = undefined
              if (held) {
                held.release()
                if (turn.controller && !isTurnClosing(turn) && s.activeTurn === turn) {
                  turn.resumeRelay?.()
                }
              }
            }
          }
          // The prompt and its host tool batch can settle in either order.
          // Only an attached step can continue streaming or close the turn.
          turn.resumeRelay = (steer = false) => {
            if (!turn.controller || isTurnClosing(turn) || s.activeTurn !== turn) return
            if (turn.heldRelayBatch) {
              if (steer && !turn.promptSettled && turn.queuedInput) {
                void dispatchQueued(turn.queuedInput)
                return
              }
              if (inFlightQueued) return
              turn.heldRelayBatch.release()
            }
            if (turn.dispatchedCallIds.size) {
              if (turn.promptSettled) bridge.drainSettledRelay(s, turn)
              return
            }
            if (turn.promptSettled) {
              if (handoffWritePending) return
              if (turn.flushTimer) clearTimeout(turn.flushTimer)
              turn.flushTimer = undefined
              if (!turn.queuedInput) {
                finalizeTurnStop(bridge.finalizeTurnHost, s, turn)
                return
              }
              void dispatchQueued(turn.queuedInput)
              return
            }
            if (!turn.flushTimer && turn.pendingMcpCalls.size) {
              bridge.scheduleFlushToolCalls(s, turn)
              return
            }
            const canDispatchQueued = bridge.canNativeSteerQueued(s, turn, turn.queuedInput)
            const dispatchNow = steer && canDispatchQueued && !hasBlockingToolsForSteer(s, turn)
            if (dispatchNow && turn.queuedInput) {
              void dispatchQueued(turn.queuedInput)
            }
            if (turn.pendingSteers.size || (!dispatchNow && canDispatchQueued)) {
              // Let delivered MCP/question responses flush before deferred steer,
              // and arm background command polling if a bash call is still foreground.
              setImmediate(() => bridge.maybeTriggerDeferredSteer(s, turn))
            }
          }
          if (!options.abortSignal?.aborted) dispatchPrompt(prepared.blocks, prepared)
        })

        return { stream }
        } finally {
          s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
        }
        } finally {
          if (s.startupSteers === startupSteers) s.startupSteers = undefined
          s.foregroundTurnCount = Math.max(0, (s.foregroundTurnCount ?? 1) - 1)
        }
      },
    }
  }
}
