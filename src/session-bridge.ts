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
  MIN_AGY_FAMILY_DEFAULT_EFFORT_VERSION,
  MIN_AGY_FORK_POINT_VERSION,
  MIN_AGY_NATIVE_COMPACT_VERSION,
  MIN_AGY_NATIVE_USAGE_VERSION,
  buildModelCatalog,
  discoverAcpModels,
  extractAcpAutoReview,
  extractAcpPlanTier,
  extractAcpTurnUsage,
  formatAcpAutoReviewNote,
  isAcpSessionNotFound,
  isAgyVersionAtLeast,
  needsAcpProcessPerSessionFallback,
  resolveAcpModelTarget,
  selectAcpAllowOption,
  supportsAcpAudioPrompt,
  supportsAcpMultimodalResourcePrompt,
  supportsAcpSystemPromptAppend,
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
import {
  discoverAgyMcpServers,
  findDuplicateAgyMcp,
  type AgyMcpDuplicateMatch,
  type AgyMcpServerDescriptor,
  type DiscoveredAgyMcpServers,
} from "./agy-mcp-discovery.js"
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
  readAgyUsageDelta,
  readAgyUsageDeltaWithCursor,
  type AgyUsageDeltaWithCursor,
  type DecodedGenMetadataUsage,
} from "./agy-usage-db.js"
import { acpEditDiffs } from "./acp-edit-diff.js"
import {
  buildCodeModeCatalogDeltaFromFingerprint,
  codeModeCatalogFingerprintsEqual,
  filterCodeModeCatalog,
  fingerprintCodeModeCatalog,
  summarizeCodeModeNamespaces,
  type CodeModeCatalogFingerprint,
} from "./codemode-catalog.js"
import {
  apiInstructionHashesEqual,
  apiInstructionsSignature,
  buildApiInstructionsBaseline,
  buildApiInstructionsDeltaFromHashes,
  buildPostCompactionApiReminder,
  hashApiInstructionEntries,
  normalizeApiInstructionEntries,
  renderApiInstructionsAppend,
  type ApiInstructionHashes,
} from "./host-instructions.js"
import {
  DEFAULT_CONTEXT_LIMIT,
  normalizeExtraDirs,
  parseAcpMode,
  parseMcpPassthroughMode,
  resolveModelLimits,
  resolvePluginConfig,
  toAcpMcpServer,
  type OpenCodeMcpServerConfig,
  type ResolvedPluginConfig,
} from "./config.js"
import { logNativeTool } from "./debug-tools-log.js"
import {
  ACP_NOTICE_METADATA_SOURCE,
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  TRAJECTORY_DESYNC_ERROR_PATTERN,
  TRANSIENT_NOT_FOUND_404_PATTERN,
  advanceStreamTextState,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  createStreamTextState,
  extractCompactionCheckpointFingerprints,
  extractToolResultsFromPrompt,
  extractTrajectoryDesyncChunk,
  extractUpstreamApiErrorChunk,
  hasTrailingUserMessageAfterToolResults,
  hasNonAcpAssistantHistory,
  hasUnseenNonAcpAssistantHistory,
  hashCompactionSummary,
  isCompactionCheckpointOnlyPrompt,
  isLocalStatusMessage,
  isSyntheticRestartAfterError,
  isTransientNotFound404Chunk,
  separateAdjacentTextBlocks,
  type AcpPromptMediaCapabilities,
  type StreamTextState,
} from "./history-sanitizer.js"
import { McpRelayServer, type McpCallToolResult, type McpToolDescriptor } from "./mcp-relay.js"
import { mapNativeTool } from "./native-tool-map.js"
import { readAcpPreamble } from "./preamble.js"
import {
  elicitationToQuestions,
  formAnswers,
  parseQuestionToolAnswers,
  type OpenCodeQuestion,
} from "./question-bridge.js"
import type { AcpContextUsage, AcpMcpPassthroughMode, AcpMcpServerSummary, AcpMode } from "./rpc.js"

/** OpenCode's built-in tool that asks the user questions. */
const OPENCODE_QUESTION_TOOL = "question"

/** Core OpenCode / Code Mode tools that MCP prefix deduplication must never hide. */
const PROTECTED_RELAY_TOOLS = new Set(["execute", "search", "subagent", OPENCODE_QUESTION_TOOL])

export type { AcpMcpPassthroughMode, AcpMode }
export { TRAJECTORY_DESYNC_ERROR_PATTERN, TRANSIENT_NOT_FOUND_404_PATTERN }

const PLUGIN_RELOAD_TOOL_FALLBACK = {
  status: "cancelled",
  message: "Tool call interrupted by plugin reload.",
} as const

const API_ERROR_TOOL_FALLBACK = {
  status: "cancelled",
  message: "Tool call interrupted: turn halted on upstream API/quota error.",
} as const

/** Timeout for an `agy acp` native `/compact` prompt before cancelling and falling back. */
const NATIVE_COMPACT_TIMEOUT_MS = 90_000
/** Backoff after a failed native `/compact` attempt so repeated turns don't hammer a broken endpoint. */
const NATIVE_COMPACT_RETRY_COOLDOWN_MS = 60_000

export interface CompactSessionOptions {
  readonly modelID?: string
  readonly variant?: string
  readonly fallbackSummary: string
  /**
   * Summary already supplied by another compaction hook. The hook preserves it
   * as the committed summary, so deferred native compaction must fingerprint it
   * instead of the locally generated fallback.
   */
  readonly adoptedSummary?: string
  /**
   * True when the compaction input messages contain unseen non-ACP assistant
   * turns since the last ACP turn, meaning any existing `acpSessionId` has
   * diverged and must rotate via handoff instead of running native `/compact`.
   */
  readonly hasUnseenNonAcpHistory?: boolean
}

export interface CompactSessionResult {
  readonly summary: string
  readonly compactedNative: boolean
  readonly deferred?: boolean
}

class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `setCodeMode()` / `resetSession()` (mode flip or generation bump).
 * The stale proc is disposed without being installed; the caller retries once
 * with the current mode.
 */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

const NATIVE_SHADOWED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "bash",
  "shell",
  "grep",
  "glob",
  "ls",
  "list",
  "webfetch",
  "web_fetch",
  "websearch",
  "web_search",
  "todowrite",
  "todo_write",
  "todoread",
  "todo_read",
  "codesearch",
  "code_search",
  // agy's own ask_question is bridged to this tool, so don't offer it twice.
  OPENCODE_QUESTION_TOOL,
])

const CODE_MODE_ONLY_TOOLS = new Set(["execute", "search", "subagent"])

/**
 * Passive background wait native tools (`schedule` -> `acp_schedule`,
 * `swarm_wait` -> `acp_swarm_wait`) stay `in_progress` across the entire sleep
 * or wait window. Within a single OpenCode step they remain in
 * `turn.activeNativeTools` so `finishUnconfirmedNativeTools` still emits a
 * terminal `cancelled` tool-result on steer/turn cancellation, while never
 * blocking steer deferral or relayed `mcp_oc_*` tool call flushing. If a
 * relayed flush closes the current OpenCode step while they are still open,
 * `settleOpenNativeToolsBeforeStepClose` closes them in that step and ignores
 * their late terminal `tool_call_update` in subsequent steps so OpenCode never
 * throws `Tool result before call`.
 */
const PASSIVE_WAIT_NATIVE_TOOLS = new Set(["acp_schedule", "acp_swarm_wait"])

export interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly dedupFilterSignature: string
  readonly rawCodeModeCatalog?: string
  readonly effectiveCodeModeCatalog?: string
  readonly codeModeFallbackSummary?: string
  readonly initialApiInstructions?: ReadonlyMap<string, string>
  readonly apiInstructionsSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
}

export interface SessionPublicState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
  readonly sandboxEnabled: boolean
  readonly extraDirs: readonly string[]
  readonly mcpPassthroughMode: AcpMcpPassthroughMode
  readonly agyMcpCount: number
  readonly passthroughMcpServers: readonly string[]
  readonly availableMcpServers: readonly AcpMcpServerSummary[]
  readonly planTier: string | null
  readonly contextUsage: AcpContextUsage | null
}

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  /** Terminal host result, retained only until this particular relay resolves. */
  hostResult?: McpCallToolResult
  abortCleanup?: () => void
  readonly userQuestion?: boolean
  /** agy's own pending ask_question call, closed when the question is shown. */
  readonly nativeToolCallId?: string
  /**
   * Question relayed to OpenCode while agy's own ask_question call could not
   * be identified: flush even if other native tools are still open, so the
   * user is actually asked instead of the turn hanging.
   */
  readonly bypassNativeTools?: boolean
}

interface ActiveTurn {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  textStreamState?: StreamTextState
  openReasoningId?: string
  partSeq: number
  readonly activeNativeTools: Map<string, string>
  /** Only commands with an agy task ID, never just a WaitMsBeforeAsync option. */
  backgroundCommands?: Set<string>
  /** Exact per-call measurements until the matching tool-result closes the card. */
  toolContexts?: Map<string, JSONObject>
  nativeSubagentRoles?: Map<string, string>
  parentTranscriptOffset?: number
  subagentWatcher?: AgySubagentProgressWatcher
  subagentProgressAfter?: number
  /** Searchable title/name/input of native tool calls, to find agy's ask_question call. */
  nativeToolText?: Map<string, string>
  readonly relayedUpdateIds: Set<string>
  /** In-flight relayed (`mcp_oc_*` / `ask_question`) ACP tool calls awaiting terminal `tool_call_update`. */
  readonly activeRelayedTools: Set<string>
  relayedToolsDrainWaiters?: Array<() => void>
  /** Cancel hooks for in-flight permission and form prompts. */
  readonly pendingPermissionCancels: Set<() => void>
  pendingForms?: Map<string, (answer?: Form.Answer) => void>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  flushTimer?: ReturnType<typeof setTimeout>
  idleTextFlushTimer?: ReturnType<typeof setTimeout>
  promptSettled: boolean
  promptPromise?: Promise<AcpPromptResult>
  aborted?: boolean
  finished?: boolean
  abortedOnApiError?: boolean
  /** Set when `agent_message_chunk` reports a transient upstream NOT_FOUND (404) blip. */
  sawTransientNotFound404?: boolean
  /** Number of automatic `"Continue."` retries already dispatched on this turn (bounded to 1). */
  notFoundRetryCount?: number
  /** Set when `agent_message_chunk` (or prompt error) reports a Cortex trajectory desync. */
  sawTrajectoryDesyncError?: boolean
  /** Armed on first steer while tool(s) are in flight; fires steer-cancel once all open tools settle. */
  pendingSteerCancel?: boolean
  /** True while Code Mode / ask_question trailing-steer handoff is draining relayed tool results before cancel. */
  handingOffSteer?: boolean
  /** True once a steer-cancel has been initiated on this turn. */
  steered?: boolean
  steerCancelPromise?: Promise<void>
  promptResult?: AcpPromptResult
  promptError?: Error
  /** ACP session ID bound to this turn for SQLite `gen_metadata` fallback lookup. */
  acpSessionId?: string
  acpGeneration?: number
  /** Last message/thought step in this ACP prompt, never an OpenCode message ID. */
  forkMessageId?: string
  sentHandoff?: boolean
  /** An update or client-side tool/permission request makes this attempt unsafe to replay. */
  promptActivity?: boolean
  /** `MAX(idx)` in `agy`'s `gen_metadata` table captured right before this turn's first prompt. */
  usageDbBaselineMaxIdx?: number
  /** Advancing `MAX(idx)` cursor updated as intermediate relay `tool-calls` steps emit usage. */
  usageDbCursorMaxIdx?: number
  /** Raw sum of rows already consumed at relay boundaries, for RPC tail subtraction. */
  consumedIntermediateUsage?: AcpPromptResult["usage"]
  /** Protocol fallback when SQLite is unavailable. A relay commits the turn to one source. */
  streamedUsage?: StreamedUsage
  /** Latest positive `usage_update` observed during this turn. */
  lastUsageUpdate?: { readonly used: number; readonly size: number | null }
  /** Separate from the accounting cursor: observing a round must not bill it. */
  liveGenerationIndex?: number
  /** Number of native tool calls started in this turn. */
  nativeToolCallCount: number
  /** False once any `session/prompt` settles without positive usage. */
  allPromptsHadUsage: boolean
  /**
   * Only after OpenCode applies a checkpoint during this turn. The old ACP
   * window would retrigger compaction until the deferred native reset runs.
   */
  suppressContextOverflowUsage?: boolean
}

interface RevertForkBaseline {
  readonly acpSessionId: string
  readonly baselineApiHashes?: ApiInstructionHashes
  readonly baselineCodeModeCatalog?: CodeModeCatalogFingerprint
}

interface NativeForkSource {
  readonly id: string
  readonly messageId?: string
  readonly isHeadFork?: boolean
  readonly baselineApiHashes?: ApiInstructionHashes
  readonly baselineCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly deliveredApiHashes?: ApiInstructionHashes
  readonly deliveredCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly isCurrent: () => boolean
}

interface AcpSessionOwner {
  readonly proc: AcpProcess
  readonly acpSessionId: string
  readonly generation: number
}

interface BridgeSession {
  runInLocation?: typeof Effect.runPromise
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  lastModelId?: string
  lastOpenCodeModelId?: string
  lastModeApplied?: AcpMode
  lastError: string | null
  lastTitleSent?: string
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  /** Only installed while a foreground request is preparing its first ACP prompt. */
  startupSteers?: Set<string>
  startLock?: Promise<void>
  /** Bumped by resetSession to invalidate in-flight ensureAcpSession starts. */
  startGeneration: number
  completedAcpTurn?: AcpSessionOwner & { readonly checkpoint: string }
  forkPending?: boolean
  /**
   * Armed by `handleSessionRevert` so the next foreground turn tries a native
   * `session/fork` at the last surviving ACP assistant turn's `forkPoint`
   * before falling back to plain-text handoff.
   */
  pendingRevertFork?: boolean
  /**
   * Pre-revert `S0` baseline snapshotted by `handleSessionRevert` so a
   * subsequent native revert `session/fork` retains the source trajectory's
   * true `systemPrompt.append` baseline instead of mistaking live state for `S0`.
   */
  revertForkBaseline?: RevertForkBaseline
  forkOrigin?: NonNullable<Session.Info["fork"]>
  forkResolved?: boolean
  forkNeedsStorageProof?: boolean
  lostAcpSessionId?: string
  lostStorageCleanup?: Promise<void>
  /** An empty replacement must not be resumed as if its handoff already arrived. */
  deferHandoffStorage?: boolean
  promptStorageWrite?: Promise<void>
  /**
   * Settles when the latest resetSession cleanup (including runStorageRemove)
   * finishes. Joiners and stale-start retries await it before reading storage
   * or spawning, so a replacement session never resumes a half-torn-down id.
   */
  resetLock?: Promise<void>
  /**
   * Set when a fresh `agy acp` session is installed while the OpenCode thread
   * already has prior turns (e.g. resume failed during a background warm).
   * Consumed by the next real turn, which restores context via text handoff.
   */
  pendingFreshHandoff?: boolean
  /**
   * Set when `agy acp` reports a Cortex trajectory desync error (`agent executor error:
   * expected (pending) tool step at index N`). Consumed at the start of the next turn
   * to run `softResetForHandoff` and re-establish a fresh `acpSessionId` via text handoff.
   */
  pendingDesyncReset?: boolean
  /** Warming can create a session before its first prompt is dispatched. */
  pendingPreambleSessionId?: string
  /**
   * Settles when the latest `proc.prompt()` so a follow-up turn can wait for a
   * cancelled prompt to settle server-side before sending a new prompt on
   * the same live proc. Never rejects; cleared on settle.
   */
  settlingPrompt?: Promise<void>
  /** Foreground reservations held by live doStream turns (excluded from idle LRU). */
  foregroundCount?: number
  /**
   * Signature of the MCP tool set actually served to `acpSessionId` at
   * session/new time (`agy acp` fetches `tools/list` once and caches it).
   * Compared against the live snapshot in `ensureAcpSession` so a warmed
   * empty-list session (or a mid-session tool change) forces a fresh ACP
   * session instead of reusing a stale 0-tool id.
   */
  acpToolsSignature?: string
  /** Cached `supportsSystemPromptAppend()` capability of the active/starting `agy` proc. */
  systemPromptAppendSupported?: boolean
  /**
   * Immutable `S0` Code Mode catalog fingerprint delivered via `systemPrompt.append`
   * when `acpSessionId` was created (`agy` persists it in `trajectory_metadata_blob`
   * across `/compact` and `session/resume`).
   */
  baselineCodeModeCatalog?: CodeModeCatalogFingerprint
  /**
   * Effective Code Mode catalog fingerprint last delivered to `acpSessionId`
   * (`S0` overlaid with any post-checkpoint in-band prompt deltas).
   */
  deliveredCodeModeCatalog?: CodeModeCatalogFingerprint
  /**
   * Direct MCP server names attached at the last `session/new` /
   * `session/resume` for this session. Used to compute the live catalog without
   * excluding servers that are only desired for a future launch.
   */
  acpAttachedServerNames?: string[]
  /** Signature for which the live-session drift diagnostic was already logged. */
  softToolDriftSignature?: string
  /**
   * Immutable `S0` per-key SHA-256 hashes of `api/*` entries delivered via
   * `systemPrompt.append` when `acpSessionId` was created. `undefined` only for
   * legacy sessions without a recorded `S0` baseline.
   */
  baselineApiHashes?: ApiInstructionHashes
  /** Latest per-key SHA-256 hashes of `api/*` entries visible in the active epoch (`D_cur`). */
  deliveredApiHashes?: ApiInstructionHashes
  /** True when `deliveredApiHashes` was populated from live `session.instructions.entry.list`. */
  deliveredApiFromLiveList?: boolean
  /** Monotonic version bumped whenever `api/*` entries may have drifted and should be re-read. */
  apiInstructionsVersion: number
  /** Highest `apiInstructionsVersion` whose state has been applied to `acpSessionId`. */
  deliveredApiInstructionsVersion: number
  /**
   * True ONLY when a legacy session (without a recorded `S0` baseline) goes
   * through compaction and needs a one-time conservative refresh on the next prompt.
   */
  pendingLegacyContextRebaseline?: boolean
  /**
   * True after compaction on a session with a recorded `S0` `api/*` baseline so
   * the next prompt includes a concise reminder for unchanged `<context>` keys
   * without duplicating their full system-prompt bodies.
   */
  pendingPostCompactionApiReminder?: boolean
  /**
   * Set when a legacy session without a persisted context-sync record is
   * resumed before any `context` hook has delivered a catalog snapshot, so the
   * first prompt adopts the live catalog instead of re-emitting a duplicate copy.
   */
  adoptUnrecordedCatalogBaseline?: boolean
  /**
   * Set when a legacy session without a persisted context-sync record is
   * resumed before `entry.list` or a `context` hook has delivered `api/*`
   * entries, so the first prompt adopts them without emitting a duplicate copy.
   */
  adoptUnrecordedApiBaseline?: boolean
  /**
   * Highest `steps.idx` of `step_type = 23` (CHECKPOINT) already accounted for
   * on `acpSessionId`, so `agy`'s internal auto-compactions are also detected.
   */
  lastCheckpointStepIdx?: number
  /** Serializes durable context-sync writes for this session. */
  contextSyncWrite?: Promise<void>
  /** True once the current `acpSessionId` has dispatched at least one real `proc.prompt` (or was resumed). */
  acpSessionHasDispatchedPrompt?: boolean
  /** Latest live context-window occupancy observed for this session (shown in ComposerPill / popover). */
  contextUsage?: AcpContextUsage
  /** Timestamp of the last context-usage-driven state broadcast (light throttling). */
  lastContextNotifyAt?: number
  /**
   * Whether the active `agy acp` session advertised `/compact` via
   * `available_commands_update`. `undefined` until received (falls back to
   * `agentInfo.version >= 1.3.5` check).
   */
  nativeCompactSupported?: boolean
  /**
   * Whether the active `agy acp` session advertised `/usage` via
   * `available_commands_update`. `undefined` until received (falls back to
   * `agentInfo.version >= 1.5.31` check).
   */
  nativeUsageSupported?: boolean
  /** In-flight native `/usage` barrier awaited by foreground turns, compaction, and resets. */
  nativeUsagePromise?: Promise<void>
  /** Active text capture buffer while a native `/usage` command is executing on an idle session. */
  nativeUsageCapture?: string[]
  /** True while a native `/compact` prompt is actively executing on this session. */
  compactingNative?: boolean
  /**
   * Deferred native `/compact` requested while `activeTurn` was running (e.g.
   * OpenCode auto-compaction between MCP relay steps). Flushed on turn stop or
   * right before the next foreground prompt.
   */
  pendingNativeCompact?: boolean
  /**
   * Deferred session rotation fallback when compaction fired on an older `agy`
   * (< 1.3.5) that does not support `/compact`. Consumed on the next turn via
   * `softResetForHandoff` so the underlying context actually resets.
   */
  pendingCompactHandoff?: boolean
  /** In-flight native `/compact` barrier awaited by foreground turns and resets. */
  compactingPromise?: Promise<void>
  /**
   * False immediately after a successful compaction until a real prompt is
   * dispatched, preventing redundant back-to-back `/compact` RPCs.
   */
  hasPromptSinceLastCompact?: boolean
  /**
   * Fingerprint of the summary returned by the latest `compactSession()`
   * call that has not yet appeared in an incoming OpenCode prompt. When
   * OpenCode caches a background pre-compaction, runs intervening prompts
   * (setting `hasPromptSinceLastCompact = true`), and only later adopts that
   * cached summary without calling the `compaction` hook again, matching this
   * fingerprint tells us `agy` needs a fresh `/compact` before the prompt runs.
   */
  unobservedCompactionSummaryFp?: string
  /**
   * True when `unobservedCompactionSummaryFp` came from a mid-turn deferred
   * `compactSession()` call (no native `/compact` ran yet), false when idle
   * `compactSession()` already ran native `/compact` or rotated the session.
   */
  unobservedCompactionDeferred?: boolean
  /** Timestamp of the last failed native `/compact` attempt (for backoff). */
  lastNativeCompactFailedAt?: number
}

interface PersistedContextSyncState {
  readonly version: 2
  readonly acpSessionId: string
  readonly baselineApiHashes?: ApiInstructionHashes
  readonly baselineCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly deliveredApiHashes?: ApiInstructionHashes
  readonly deliveredCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly pendingLegacyContextRebaseline?: boolean
  readonly pendingPostCompactionApiReminder?: boolean
  readonly lastCheckpointStepIdx?: number
}

interface WarmSpare {
  proc: AcpProcess
  cwd: string
  dangerouslySkipPermissions: boolean
  sandbox: boolean
  processPerSession: boolean
  extraDirsKey: string
  holder: { owner?: BridgeSession }
}

const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
const PREAMBLE_STORAGE_KEY_PREFIX = "antigravity-acp:preamble:"
const FORK_STORAGE_KEY_PREFIX = "antigravity-acp:fork-ready:"
const CONTEXT_SYNC_STORAGE_KEY_PREFIX = "antigravity-acp:context-sync:"
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const PASSTHROUGH_MCP_STORAGE_KEY_V1 = "antigravity-acp:passthrough-mcp:v1"
const PASSTHROUGH_MCP_STORAGE_KEY = "antigravity-acp:passthrough-mcp:v2"
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Upper bound on idle pre-warmed sessions. Clicking across many sessions must
 * not accumulate unbounded `agy acp` children; the LRU victim is torn down via
 * resetSession (never a session with an active turn or an in-flight start).
 */
const MAX_IDLE_WARMED_SESSIONS = 2

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

type CooldownBucket = QuotaBucket | "global"

const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Bounded grace window in `executeSteerCancel` after sending `session/cancel`
 * (a fire-and-forget notification) so `agy` can finish settling the cancelled
 * `session/prompt` and flush its `gen_metadata` row to SQLite before we report
 * turn usage. The next steered turn would await `s.settlingPrompt` anyway, so
 * waiting here adds zero end-to-end latency while preventing 0-token reports.
 */
const STEER_CANCEL_SETTLE_TIMEOUT_MS = 500

/**
 * When a native background tool (e.g. a long-running `run_command` or subagent)
 * keeps `session/prompt` open while the model pauses after streaming an interim
 * status message, close the open `text` block after this idle interval so
 * OpenCode persists the full text and stops showing "writing reply".
 */
const BACKGROUND_TEXT_IDLE_FLUSH_MS = 4000

/**
 * Bounded fallback when waiting for `agy acp` to emit a terminal
 * `tool_call_update` after a relayed MCP / `ask_question` result is resolved
 * (empirically ~2ms on live `agy acp`).
 */
const RELAYED_TOOL_DRAIN_TIMEOUT_MS = 500

/**
 * How long a plugin reload waits for active turns (including in-flight tool
 * calls) to finish naturally before force-cancelling them.
 */
const PLUGIN_RELOAD_GRACE_MS_DEFAULT = 30_000

function resolvePluginReloadGraceMs(): number {
  const raw = process.env.ANTIGRAVITY_ACP_RELOAD_GRACE_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return PLUGIN_RELOAD_GRACE_MS_DEFAULT
}

function isTerminalToolStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "error" ||
    status === "cancelled"
  )
}

function hasBlockingNativeTools(turn: ActiveTurn): boolean {
  for (const [id, name] of turn.activeNativeTools) {
    if (!PASSIVE_WAIT_NATIVE_TOOLS.has(name) && !turn.backgroundCommands?.has(id)) return true
  }
  return false
}

function isTurnClosing(turn: ActiveTurn): boolean {
  return !!(turn.finished || turn.aborted || turn.steered || turn.handingOffSteer || turn.abortedOnApiError)
}

function acpFinishReason(raw = "end_turn"): LanguageModelV3FinishReason {
  return { unified: raw === "max_tokens" ? "length" : raw === "refusal" ? "content-filter" : "stop", raw }
}

function isEffectiveForkMessage(message: SessionMessage.Info): boolean {
  return message.metadata?.source !== ACP_NOTICE_METADATA_SOURCE &&
    !(message.type === "idle" && message.outcome === "succeeded")
}

// OpenCode regenerates IDs on copy and inserts its own fork notice just
// before the first new user message. Keep it in the prompt, but do not
// mistake it for a change to the inherited history.
function isForkNotice(message: SessionMessage.Info, childID: string): boolean {
  return message.type === "synthetic" && message.id === `msg_fork_notice_${childID}`
}

/**
 * Reads the `forkCheckpoint` stored by OpenCode on an assistant message.
 * Real OpenCode unwraps `providerMetadata[providerID]` into `message.native`
 * directly (`{ acp: true, forkCheckpoint }`); keep the provider-scoped shape
 * as a fallback for callers/hosts that preserve nesting.
 */
function readForkCheckpoint(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant" || message.model.providerID !== ACP_PROVIDER_ID || message.error) return
  const native = message.native
  const data = native?.forkCheckpoint ? native : native?.[ACP_PROVIDER_ID]
  if (!data || typeof data !== "object" || !("forkCheckpoint" in data) ||
    typeof data.forkCheckpoint !== "string" || !data.forkCheckpoint) return
  const point = "forkPoint" in data ? data.forkPoint : undefined
  return {
    checkpoint: data.forkCheckpoint,
    point: point && typeof point === "object" && "sessionId" in point && "messageId" in point &&
      typeof point.sessionId === "string" && typeof point.messageId === "string" && point.messageId.trim()
      ? { sessionId: point.sessionId, messageId: point.messageId } : undefined,
  }
}

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

/**
 * Fatal/auth-level errors trip the "global" cooldown (all models blocked).
 * Everything else reaching the breaker is pool quota exhaustion.
 */
function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined
let sharedCatalogUpdatedAt = 0
let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

export function resetSharedCatalogForTests(): void {
  sharedCatalog = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as any).id === "string" &&
      typeof (item as any).name === "string" &&
      typeof (item as any).defaultAcpModelId === "string" &&
      Array.isArray((item as any).variants),
  )
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

/**
 * Merges two ACP `session/prompt` usage payloads using OpenCode / ClaudeAISDK
 * context-window semantics:
 * - `inputTokens` / `cachedReadTokens` / `cachedWriteTokens`: taken from the
 *   **latest** step (`next` when it carries positive input, else `prev`) so
 *   retries/continuations never multiply context occupancy.
 * - `outputTokens` / `thoughtTokens`: **summed** across steps.
 */
function mergePromptUsage(
  prev?: AcpPromptResult["usage"],
  next?: AcpPromptResult["usage"],
): AcpPromptResult["usage"] {
  if (!prev) return next
  if (!next) return prev
  const normPrev = buildUsage(prev)
  const normNext = buildUsage(next)
  const nextInputTotal = normNext.inputTokens.total ?? 0
  const useNextInput = nextInputTotal > 0 || (normPrev.inputTokens.total ?? 0) === 0
  const srcInput = useNextInput ? normNext.inputTokens : normPrev.inputTokens
  const inputTokens = srcInput.noCache ?? 0
  const cachedReadTokens = srcInput.cacheRead ?? 0
  const cachedWriteTokens = srcInput.cacheWrite ?? 0
  const outputTokens = (normPrev.outputTokens.total ?? 0) + (normNext.outputTokens.total ?? 0)
  const thoughtTokens = (normPrev.outputTokens.reasoning ?? 0) + (normNext.outputTokens.reasoning ?? 0)
  const totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
  }
}

/**
 * Pure additive sum across two ACP usage payloads (used only to track
 * cumulative intermediate usage for DB-less fallback subtraction).
 */
function sumPromptUsage(
  prev?: AcpPromptResult["usage"],
  next?: AcpPromptResult["usage"],
): AcpPromptResult["usage"] {
  if (!prev) return next
  if (!next) return prev
  const normPrev = buildUsage(prev)
  const normNext = buildUsage(next)
  const inputTokens = (normPrev.inputTokens.noCache ?? 0) + (normNext.inputTokens.noCache ?? 0)
  const cachedReadTokens = (normPrev.inputTokens.cacheRead ?? 0) + (normNext.inputTokens.cacheRead ?? 0)
  const cachedWriteTokens = (normPrev.inputTokens.cacheWrite ?? 0) + (normNext.inputTokens.cacheWrite ?? 0)
  const outputTokens = (normPrev.outputTokens.total ?? 0) + (normNext.outputTokens.total ?? 0)
  const thoughtTokens = (normPrev.outputTokens.reasoning ?? 0) + (normNext.outputTokens.reasoning ?? 0)
  const totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
  }
}

/**
 * Caps/scales cumulative multi-step RPC input tokens down to observed context
 * occupancy when SQLite `gen_metadata` is unavailable, preserving the
 * noCache / cacheRead / cacheWrite ratio and exact output/reasoning totals.
 */
function capInputUsageToContextOccupancy(
  raw: NonNullable<AcpPromptResult["usage"]>,
  contextUsed: number,
): NonNullable<AcpPromptResult["usage"]> {
  if (!Number.isFinite(contextUsed) || contextUsed <= 0) return raw
  const norm = buildUsage(raw)
  const noCache = norm.inputTokens.noCache ?? 0
  const cacheRead = norm.inputTokens.cacheRead ?? 0
  const cacheWrite = norm.inputTokens.cacheWrite ?? 0
  const inputTotal = noCache + cacheRead + cacheWrite
  if (inputTotal <= contextUsed) return raw

  const scale = contextUsed / inputTotal
  const scaledCacheRead = Math.round(cacheRead * scale)
  const scaledCacheWrite = Math.round(cacheWrite * scale)
  const scaledNoCache = Math.max(0, Math.round(contextUsed) - scaledCacheRead - scaledCacheWrite)
  const outputTokens = norm.outputTokens.total ?? 0
  const thoughtTokens = norm.outputTokens.reasoning ?? 0
  return {
    inputTokens: scaledNoCache,
    outputTokens,
    cachedReadTokens: scaledCacheRead,
    cachedWriteTokens: scaledCacheWrite,
    thoughtTokens,
    totalTokens: scaledNoCache + scaledCacheRead + scaledCacheWrite + outputTokens,
  }
}

/**
 * Subtracts usage already emitted on intermediate `finish=tool-calls` steps
 * from a turn's total `session/prompt` usage so:
 * - the sum across all OpenCode messages in the turn equals exact turn billing,
 * - and the final `finish=stop` message only carries the remaining tail step(s)
 *   rather than inflating OpenCode's context-window check with earlier steps.
 */
function subtractPromptUsage(
  total: NonNullable<AcpPromptResult["usage"]>,
  emitted: NonNullable<AcpPromptResult["usage"]>,
): NonNullable<AcpPromptResult["usage"]> {
  const normTotal = buildUsage(total)
  const normEmitted = buildUsage(emitted)
  const sub = (a: number | undefined, b: number | undefined): number =>
    Math.max(0, (a ?? 0) - (b ?? 0))
  const inputTokens = sub(normTotal.inputTokens.noCache, normEmitted.inputTokens.noCache)
  const cachedReadTokens = sub(normTotal.inputTokens.cacheRead, normEmitted.inputTokens.cacheRead)
  const cachedWriteTokens = sub(normTotal.inputTokens.cacheWrite, normEmitted.inputTokens.cacheWrite)
  const outputTokens = sub(normTotal.outputTokens.total, normEmitted.outputTokens.total)
  const thoughtTokens = Math.min(
    outputTokens,
    sub(normTotal.outputTokens.reasoning, normEmitted.outputTokens.reasoning),
  )
  const totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
  }
}

function hasPromptUsageMetrics(raw?: AcpPromptResult["usage"]): boolean {
  if (!raw || typeof raw !== "object") return false
  const r = raw as Record<string, unknown>
  const keys = [
    "inputTokens",
    "input_tokens",
    "outputTokens",
    "output_tokens",
    "cachedReadTokens",
    "cached_read_tokens",
    "cachedWriteTokens",
    "cached_write_tokens",
    "thoughtTokens",
    "thought_tokens",
    "totalTokens",
    "total_tokens",
  ]
  return keys.some((k) => {
    const v = r[k]
    return typeof v === "number" && Number.isFinite(v) && v > 0
  })
}

interface StreamedUsage {
  /** Cumulative within a single session/prompt; resets on a 404 continuation. */
  snapshot?: ReturnType<typeof extractAcpTurnUsage>
  /** Latest input and summed output since the previous OpenCode relay boundary. */
  pending?: AcpPromptResult["usage"]
  relayed?: boolean
}

function recordStreamedUsage(turn: ActiveTurn, update: AcpSessionUpdate): void {
  // Once SQLite billed a relay, its cursor owns the remaining rows.
  if (turn.consumedIntermediateUsage) return
  const next = extractAcpTurnUsage(update)
  if (!next) return
  const stream = turn.streamedUsage ??= { pending: turn.promptResult?.usage }
  const prev = stream.snapshot
  if (prev && (next.totalTokens <= prev.totalTokens || next.inputTokens < prev.inputTokens ||
    next.cachedReadTokens < prev.cachedReadTokens || next.cachedWriteTokens < prev.cachedWriteTokens ||
    next.outputTokens < prev.outputTokens || next.thoughtTokens < prev.thoughtTokens)) return

  // Adjacent snapshots give one model call. If notifications were skipped,
  // bound the combined input by occupancy, never the cumulative billed total.
  const delta = prev ? subtractPromptUsage(next, prev) : next
  stream.pending = mergePromptUsage(stream.pending, capInputUsageToContextOccupancy(delta, update.used ?? 0))
  stream.snapshot = next
}

function finishStreamedPrompt(stream: StreamedUsage, usage: NonNullable<AcpPromptResult["usage"]>): void {
  // The reply normally repeats the last snapshot. If an update was lost, only
  // add the unreported tail. The previous call's window cannot bound this one.
  const tail = stream.snapshot ? subtractPromptUsage(usage, stream.snapshot) : usage
  if (hasPromptUsageMetrics(tail)) stream.pending = mergePromptUsage(stream.pending, tail)
}

export function buildUsage(raw?: AcpPromptResult["usage"]): LanguageModelV3Usage {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens)
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens)
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens)
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens)
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens)
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens)
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  const rawCacheTotal = (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
  // `agy acp` reports non-inclusive `inputTokens` (uncached input only) with
  // `totalTokens === inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens`.
  // Only treat `rawInput` as inclusive of cache when `rawTotal` explicitly proves
  // `rawTotal === rawInput + rawOutput` and `rawCacheTotal <= rawInput`.
  const inputIsInclusive =
    rawInput !== undefined &&
    rawCacheTotal > 0 &&
    rawCacheTotal <= rawInput &&
    rawTotal !== undefined &&
    rawOutput !== undefined &&
    rawTotal === rawInput + rawOutput

  let inputTotal: number | undefined
  let cacheRead: number | undefined
  let cacheWrite: number | undefined
  let noCache: number | undefined

  if (rawInput !== undefined && !inputIsInclusive) {
    cacheRead = rawCacheRead
    cacheWrite = rawCacheWrite
    noCache = rawInput
    inputTotal = rawInput + rawCacheTotal
  } else {
    inputTotal = rawInput ?? derivedInputFromTotal
    cacheRead =
      rawCacheRead !== undefined && inputTotal !== undefined
        ? Math.min(rawCacheRead, inputTotal)
        : rawCacheRead
    cacheWrite =
      rawCacheWrite !== undefined && inputTotal !== undefined
        ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
        : rawCacheWrite
    noCache =
      inputTotal !== undefined
        ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
        : undefined
  }

  const outputTotal = rawOutput
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!base) base = "tool"
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

export const CODE_MODE_SUBAGENT_GUIDANCE = [
  "# Subagent Delegation",
  "When delegating general tasks to a subagent, prefer OpenCode's `mcp_oc_subagent` tool over native `invoke_subagent` so the host UI streams live child-session progress, tool calls, and cancellation. Reserve native `invoke_subagent` for Antigravity-specific capabilities (`research`, `image-generator`, `workspace: \"branch\"`, or `send_message` coordination).",
].join("\n")

export function enrichMcpToolDescription(
  toolName: string,
  rawDescription: string,
  options?: { readonly codeModeFallbackSummary?: string },
): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\nPrefer this OpenCode subagent tool over native \`invoke_subagent\` for general delegation so the host displays live child-session progress and tool activity; reserve \`invoke_subagent\` for Antigravity-specific capabilities (\`research\`, \`image-generator\`, \`workspace: "branch"\`, or \`send_message\`). Always pick \`agent\` strictly from the \`Available subagents:\` list in this tool description (other agent names may be denied by host permissions). Optional \`model\` uses "<provider>/<modelID>" (run \`opencode models\` only if you need to look up an exact model ID).`
  }
  if (toolName === "execute") {
    const suffix = options?.codeModeFallbackSummary
      ? `\n\n${options.codeModeFallbackSummary}`
      : ""
    return `${base}\n\nOpenCode Code Mode JavaScript runtime: call \`await tools.<namespace>.<tool>(...)\` or \`await search({ query })\` inside \`execute\` to discover and invoke Code Mode tools.${suffix}`
  }
  return base
}

function isExcludedByMcpPrefix(toolName: string, excludedPrefixes?: ReadonlySet<string>): boolean {
  if (!excludedPrefixes || excludedPrefixes.size === 0) return false
  if (PROTECTED_RELAY_TOOLS.has(toolName)) return false
  for (const prefix of excludedPrefixes) {
    if (toolName.startsWith(prefix)) return true
  }
  return false
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
  includeNativeShadowed: boolean,
  excludedMcpPrefixes?: ReadonlySet<string>,
  excludeCodeModeOnly = false,
  codeModeFallbackSummary?: string,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const used = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (!includeNativeShadowed && NATIVE_SHADOWED_TOOLS.has(toolName)) continue
    if (excludeCodeModeOnly && CODE_MODE_ONLY_TOOLS.has(toolName)) continue
    if (isExcludedByMcpPrefix(toolName, excludedMcpPrefixes)) continue
    const safeName = sanitizeMcpToolName(toolName, used)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(
        toolName,
        info.description || "",
        codeModeFallbackSummary ? { codeModeFallbackSummary } : undefined,
      ),
      inputSchema: info.input,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

function descriptorSignature(descriptors: readonly McpToolDescriptor[]): string {
  return descriptors
    .map((d) => {
      let schema: string
      try {
        const s = JSON.stringify(d.inputSchema ?? null)
        schema = typeof s === "string" ? s : String(typeof d.inputSchema)
      } catch {
        schema = String(typeof d.inputSchema)
      }
      return `${d.name}\0${d.description}\0${schema}`
    })
    .sort()
    .join("\0")
}

/**
 * Signature of the MCP tool set that `agy acp` actually sees for a session
 * (`tools/list` is fetched once at session/new and cached per acpSessionId).
 * Standard Pure ACP (no host/OpenChamber custom tools) stays `"pure"`; Pure ACP
 * with host-injected non-MCP tools fingerprints only those relayed descriptors;
 * Code Mode fingerprints the live snapshot so a warmed empty-list session or a
 * mid-session tool change is detectable.
 */
function acpToolsSignatureFor(s: BridgeSession): string {
  const snap = s.contextSnapshot
  if (!s.codeModeEnabled) {
    if (!snap || snap.mcpDescriptors.length === 0) return "pure"
    return `pure:host:${descriptorSignature(snap.mcpDescriptors)}`
  }
  if (!snap) return "code:__missing__"
  // Only fingerprint the actual `oc` relay tool surface that `agy` sees.
  // `snap.toolSignature` includes every host tool (built-ins, shadowed MCPs),
  // so a newly connected OpenCode MCP server or dynamic catalog refresh used
  // to force a full ACP session recreation and wipe native conversation state.
  return `code:relay:${descriptorSignature(snap.mcpDescriptors)}`
}

function extractToolContentText(update: AcpSessionUpdate, displayName: string): unknown {
  if (displayName === "edit" && update.status === "completed") {
    const patches = acpEditDiffs(update.content).map(({ patch }) => patch)
    if (patches.length > 0 && patches.every(Boolean)) {
      const output = update.rawOutput
      const hasOutput = output != null && (typeof output !== "object" || Object.keys(output).length > 0)
      const result = patches.join("\n")
      return hasOutput ? `${result}\n${typeof output === "string" ? output : JSON.stringify(output)}` : result
    }
  }
  if (update.rawOutput !== undefined) return update.rawOutput
  if (Array.isArray(update.content)) {
    const texts: string[] = []
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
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
  private readonly readUsageDbDeltaFn: (
    acpSessionId: string,
    baselineMaxIdx: number | undefined,
  ) => AcpPromptResult["usage"] | undefined
  private readonly readUsageDbDeltaWithCursorFn?: (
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
  private readonly nativeCompactTimeoutMs: number
  private readonly nativeCompactRetryCooldownMs: number
  private readonly pluginConfig: ResolvedPluginConfig
  private readonly discoverAgyMcpsOverride?: (cwd: string) => readonly AgyMcpServerDescriptor[]
  private readonly relayedToolDrainTimeoutMs: number
  private readonly backgroundTextIdleFlushMs: number
  private readonly sessionLease: AcpSessionLeaseManager
  private readonly onProcessExit: () => void
  private availableMcpConfigs = new Map<string, OpenCodeMcpServerConfig>()
  private mcpPassthroughMode: AcpMcpPassthroughMode
  private passthroughMcpNames = new Set<string>()
  private passthroughLoadPromise?: Promise<void> | null
  private planTier: string | null = null

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: {
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly readPreamble?: typeof readAcpPreamble
      readonly pluginConfig?: ResolvedPluginConfig
      /** Injectable `agy` MCP discoverer for tests; defaults to `discoverAgyMcpServers`. */
      readonly discoverAgyMcps?: (cwd: string) => readonly AgyMcpServerDescriptor[]
      readonly relayedToolDrainTimeoutMs?: number
      /** Idle delay before closing an open text block while native background tools are still running. */
      readonly backgroundTextIdleFlushMs?: number
      /** Injectable cross-process lease manager for tests; defaults to real `AcpSessionLeaseManager`. */
      readonly sessionLease?: AcpSessionLeaseManager
      /** Injectable `agy` SQLite `gen_metadata` baseline reader for tests. */
      readonly readUsageDbBaseline?: (acpSessionId: string) => number | undefined
      /** Injectable `agy` SQLite `gen_metadata` delta reader for tests. */
      readonly readUsageDbDelta?: (
        acpSessionId: string,
        baselineMaxIdx: number | undefined,
      ) => AcpPromptResult["usage"] | undefined
      /** Injectable cursor-advancing `gen_metadata` reader for intermediate relay steps. */
      readonly readUsageDbDeltaWithCursor?: (
        acpSessionId: string,
        baselineMaxIdx: number | undefined,
      ) => AgyUsageDeltaWithCursor | undefined
      /** Injectable latest-row `gen_metadata` reader for throttled live context telemetry fallback. */
      readonly readLatestContextUsage?: (
        acpSessionId: string,
      ) => { readonly idx: number; readonly usage: DecodedGenMetadataUsage } | undefined
      readonly readToolStep?: typeof readAgyToolStep
      /** Injectable `agy` checkpoint step baseline reader for native `/compact` summary extraction. */
      readonly readCheckpointStepBaseline?: (acpSessionId: string) => number | undefined
      /** Injectable `agy` checkpoint summary reader for native `/compact` summary extraction. */
      readonly readLatestCheckpointSummary?: (
        acpSessionId: string,
        baselineStepIdx?: number,
      ) => string | undefined
      /** Override timeout (ms) for native `/compact` prompts in tests. */
      readonly nativeCompactTimeoutMs?: number
      /** Override failure retry cooldown (ms) for native `/compact` in tests. */
      readonly nativeCompactRetryCooldownMs?: number
    },
  ) {
    this.onStateChanged = onStateChanged
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? ((cwd) => discoverAcpModels(cwd))
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    this.readPreamble = options?.readPreamble ?? readAcpPreamble
    this.readUsageDbBaselineFn =
      options?.readUsageDbBaseline ?? ((sid) => readAgyUsageBaselineMaxIdx(sid))
    this.readUsageDbDeltaFn =
      options?.readUsageDbDelta ?? ((sid, baseline) => readAgyUsageDelta(sid, baseline))
    this.readUsageDbDeltaWithCursorFn =
      options?.readUsageDbDeltaWithCursor ??
      (options?.readUsageDbDelta
        ? undefined
        : (sid, baseline) => readAgyUsageDeltaWithCursor(sid, baseline))
    this.readLatestContextUsageFn =
      options?.readLatestContextUsage ??
      (options?.readUsageDbDelta
        ? undefined
        : (sid) => readAgyLatestContextUsage(sid))
    this.readToolStepFn = options?.readToolStep ?? readAgyToolStep
    this.readCheckpointStepBaselineFn =
      options?.readCheckpointStepBaseline ?? ((sid) => readAgyCheckpointStepBaseline(sid))
    this.readLatestCheckpointSummaryFn =
      options?.readLatestCheckpointSummary ??
      ((sid, baseline) => readAgyLatestCheckpointSummary(sid, baseline))
    this.nativeCompactTimeoutMs = options?.nativeCompactTimeoutMs ?? NATIVE_COMPACT_TIMEOUT_MS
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
      getTools: (sessionID) => {
        const s = this.sessions.get(sessionID)
        if (s) this.ensureFreshDescriptors(s)
        return s?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
      onProxyAuthStateChanged: () => {
        if (this.disposed) return
        for (const s of this.sessions.values()) {
          this.ensureFreshDescriptors(s)
        }
        for (const sid of this.sessions.keys()) {
          this.notifyChanged(sid)
        }
      },
    })
  }

  async start(): Promise<void> {
    // Lazy: only start the loopback relay when at least one session has
    // Code Mode enabled, host-injected custom tools to relay in Pure ACP,
    // or an active HTTP MCP passthrough server requiring schema sanitization.
    for (const s of this.sessions.values()) {
      const resolved = this.resolveEffectivePassthroughMcps(s.cwd)
      this.ensureFreshDescriptors(s, resolved)
      if (this.shouldMountOcRelay(s) || this.hasActiveHttpPassthrough(resolved)) {
        await this.mcpRelay.start()
        return
      }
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

  private computeEffectiveCodeModeCatalog(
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

  private procSupportsSystemPromptAppend(proc: AcpProcess | undefined): boolean {
    if (!proc) return false
    if (typeof (proc as any).supportsSystemPromptAppend === "function") {
      return Boolean((proc as any).supportsSystemPromptAppend())
    }
    return supportsAcpSystemPromptAppend((proc as any).agentCapabilities)
  }

  private shouldUseProcessPerSession(): boolean {
    return this.pluginConfig.processPerSession || this.legacyHttpMcpFallback
  }

  private procNeedsProcessPerSessionFallback(proc: AcpProcess | undefined): boolean {
    if (!proc) return false
    return needsAcpProcessPerSessionFallback(
      (proc as any).agentCapabilities,
      (proc as any).agentVersion,
    )
  }

  private procPromptMediaCapabilities(proc: AcpProcess | undefined): AcpPromptMediaCapabilities {
    if (!proc) return {}
    const audio =
      typeof (proc as any).supportsAudioPrompt === "function"
        ? Boolean((proc as any).supportsAudioPrompt())
        : supportsAcpAudioPrompt((proc as any).agentCapabilities)
    const multimodalResource =
      typeof (proc as any).supportsMultimodalResourcePrompt === "function"
        ? Boolean((proc as any).supportsMultimodalResourcePrompt())
        : supportsAcpMultimodalResourcePrompt(
            (proc as any).agentCapabilities,
            (proc as any).agentVersion,
          )
    return {
      audio,
      video: multimodalResource,
      pdf: multimodalResource,
    }
  }

  private eagerMcpServersForLaunch(
    mcpServers: readonly AcpMcpServer[],
  ): readonly string[] | undefined {
    if (this.pluginConfig.eagerMcpServers.length === 0 || mcpServers.length === 0) {
      return undefined
    }
    const mountedNames = new Set(mcpServers.map((srv) => srv.name))
    const matched = this.pluginConfig.eagerMcpServers.filter((name) => mountedNames.has(name))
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

  private isApiInstructionsDirty(s: BridgeSession): boolean {
    return s.apiInstructionsVersion > s.deliveredApiInstructionsVersion
  }

  private hasLiveApiInstructionsEndpoint(): boolean {
    return typeof (this.ctx.session as any)?.instructions?.entry?.list === "function"
  }

  private async fetchLiveApiInstructions(
    s: BridgeSession,
  ): Promise<ReadonlyMap<string, string> | undefined> {
    const listFn = (this.ctx.session as any)?.instructions?.entry?.list
    if (typeof listFn !== "function") return undefined
    try {
      const res = await Effect.runPromise(listFn({ sessionID: s.sessionID as any }))
      const rawEntries = Array.isArray(res)
        ? res
        : Array.isArray((res as any)?.data)
          ? (res as any).data
          : undefined
      if (!rawEntries) return undefined
      return normalizeApiInstructionEntries(rawEntries)
    } catch {
      return undefined
    }
  }

  private async resolveCurrentApiInstructions(
    s: BridgeSession,
  ): Promise<{ readonly entries: ReadonlyMap<string, string>; readonly fromLiveList: boolean }> {
    if (!s.codeModeEnabled) return { entries: new Map(), fromLiveList: false }
    const live = await this.fetchLiveApiInstructions(s)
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
  private needsWarmZeroTurnApiRefresh(s: BridgeSession): boolean {
    if (!s.codeModeEnabled) return false
    if (s.acpSessionHasDispatchedPrompt) return false
    if (!this.procSupportsSystemPromptAppend(s.proc)) return false
    if (this.isApiInstructionsDirty(s)) return true
    if (s.deliveredApiFromLiveList) return false
    const snapApi = s.contextSnapshot?.initialApiInstructions
    if (!snapApi || snapApi.size === 0) return false
    return !apiInstructionHashesEqual(hashApiInstructionEntries(snapApi), s.deliveredApiHashes)
  }

  private systemPromptAppendForSession(
    s: BridgeSession,
    proc: AcpProcess,
    apiInstructions?: ReadonlyMap<string, string>,
  ): string | undefined {
    if (!s.codeModeEnabled) return undefined
    if (!this.procSupportsSystemPromptAppend(proc)) return undefined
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
    return parts.length > 0 ? parts.join("\n\n") : undefined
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
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = Object.entries(input.tools)
      .map(([name, info]) => {
        let schema: string
        try {
          const stringified = JSON.stringify(info.input ?? null)
          schema = typeof stringified === "string" ? stringified : String(typeof info.input)
        } catch {
          schema = String(typeof info.input)
        }
        return `${name}\0${info.description ?? ""}\0${schema}`
      })
      .sort()
      .join("\0")
    const resolved = this.resolveEffectivePassthroughMcps(s.cwd)
    const { serverNames, prefixes: excludedMcpPrefixes, signature } = this.buildExcludedMcpPrefixes(
      s.codeModeEnabled,
      resolved,
    )
    const rawCodeModeCatalog =
      s.codeModeEnabled && input.codeModeCatalog?.trim() ? input.codeModeCatalog.trim() : undefined
    const initialApiInstructions =
      s.codeModeEnabled && input.apiInstructions && input.apiInstructions.size > 0
        ? new Map(input.apiInstructions)
        : undefined
    const apiSig = apiInstructionsSignature(initialApiInstructions)
    const useFallbackSummary = s.systemPromptAppendSupported === false
    const dedupFilterSignature = `${s.codeModeEnabled ? "code" : "pure"}:${signature}:${useFallbackSummary ? "fb" : "sp"}`
    const prev = s.contextSnapshot
    if (
      prev &&
      prev.systemText === input.systemText &&
      prev.agent === input.agent &&
      prev.toolSignature === toolSignature &&
      prev.dedupFilterSignature === dedupFilterSignature &&
      prev.rawCodeModeCatalog === rawCodeModeCatalog &&
      prev.apiInstructionsSignature === apiSig
    ) {
      return
    }
    const effectiveCodeModeCatalog = this.computeEffectiveCodeModeCatalog(
      s.codeModeEnabled,
      rawCodeModeCatalog,
      serverNames,
    )
    const codeModeFallbackSummary =
      useFallbackSummary && effectiveCodeModeCatalog
        ? summarizeCodeModeNamespaces(effectiveCodeModeCatalog)
        : undefined
    const { mcpDescriptors, mcpSafeToOriginal } = buildDescriptors(
      input.tools,
      false,
      excludedMcpPrefixes,
      !s.codeModeEnabled,
      codeModeFallbackSummary,
    )
    s.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      dedupFilterSignature,
      ...(rawCodeModeCatalog ? { rawCodeModeCatalog } : {}),
      ...(effectiveCodeModeCatalog ? { effectiveCodeModeCatalog } : {}),
      ...(codeModeFallbackSummary ? { codeModeFallbackSummary } : {}),
      ...(initialApiInstructions ? { initialApiInstructions } : {}),
      apiInstructionsSignature: apiSig,
      tools: input.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
    }
    // Self-heal if OpenCode's `input.system` `api/*` snapshot changed on an
    // already-dispatched ACP session (e.g. OpenCode advanced its instruction
    // epoch after compaction, or a `session.instructions.updated` event was
    // missed). Bumping the dirty counter triggers a live `entry.list` check on
    // the next turn without letting stale same-epoch `initial_values` regress
    // mid-epoch deltas.
    if (
      s.codeModeEnabled &&
      s.acpSessionHasDispatchedPrompt &&
      (prev ? prev.apiInstructionsSignature !== apiSig : apiSig.length > 0)
    ) {
      s.apiInstructionsVersion++
    }
  }

  /** Returns original OpenCode tool names currently relayed through the `oc` MCP bridge. */
  getRelayedToolNames(sessionID: string): string[] {
    const s = this.sessions.get(sessionID)
    if (!s) return []
    this.ensureFreshDescriptors(s)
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
    if (s) s.completedAcpTurn = undefined
  }

  private async readSessionContext(sessionID: string): Promise<readonly SessionMessage.Info[] | undefined> {
    try {
      return await Effect.runPromise(this.ctx.session.context({ sessionID: sessionID as Session.ID }))
    } catch {
      return undefined
    }
  }

  /**
   * Authoritative OpenCode context-history check for unseen non-ACP activity
   * since the last completed ACP assistant turn. Covers the post-compaction
   * case where a non-ACP model (e.g. `magpie` / `openai`) compacted the thread
   * into a `role: "user"` `<conversation-checkpoint>` and left zero
   * `role: "assistant"` messages in `options.prompt`.
   *
   * Returns `undefined` when `ctx.session.context` is unavailable or empty so
   * callers can fall back to prompt-based heuristics only when authoritative
   * context is missing.
   */
  private async hasUnseenNonAcpContextHistory(sessionID: string): Promise<boolean | undefined> {
    const context = await this.readSessionContext(sessionID)
    if (!Array.isArray(context) || context.length === 0) return undefined
    const isEmptyPendingOrErroredAssistant = (
      msg: Extract<SessionMessage.Info, { readonly type: "assistant" }>,
    ): boolean => {
      const hasContent = Array.isArray(msg.content) && msg.content.length > 0
      if (hasContent) return false
      if (msg.error) return true
      // OpenCode inserts an empty in-progress assistant message (`content: []`,
      // no `finish` / `native` / `time.completed`) when `session.step.started`
      // fires before `doStream` produces output; never mistake the current
      // unstarted ACP turn for a prior completed turn.
      return !msg.finish && !msg.native && !msg.time?.completed
    }
    let lastAcpIdx = -1
    for (let i = context.length - 1; i >= 0; i--) {
      const msg = context[i]
      if (!msg || msg.type !== "assistant") continue
      if (msg.model.providerID !== ACP_PROVIDER_ID) continue
      if (isLocalStatusMessage(msg as any)) continue
      if (isEmptyPendingOrErroredAssistant(msg)) continue
      lastAcpIdx = i
      break
    }
    for (let i = lastAcpIdx + 1; i < context.length; i++) {
      const msg = context[i]
      if (!msg) continue
      if (msg.type === "assistant") {
        if (msg.model.providerID === ACP_PROVIDER_ID) continue
        if (isEmptyPendingOrErroredAssistant(msg)) continue
        return true
      }
      if (
        msg.type === "compaction" &&
        msg.status === "completed" &&
        typeof msg.model?.providerID === "string" &&
        msg.model.providerID.length > 0 &&
        msg.model.providerID !== ACP_PROVIDER_ID
      ) {
        return true
      }
    }
    return false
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

  private markAcpSessionLost(s: BridgeSession, owner: AcpSessionOwner): boolean {
    if (!this.ownsAcpSession(s, owner) || s.resetLock || this.disposed) return false
    s.completedAcpTurn = undefined
    if (s.lostAcpSessionId !== owner.acpSessionId) {
      s.lostAcpSessionId = owner.acpSessionId
      s.lastModelId = undefined
      s.lastModeApplied = undefined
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
  private async snapshotRevertForkBaseline(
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
    const storedId = await this.runStorageGet(sessionID)
    if (!storedId) return {}
    const persistedSync = await this.readPersistedContextSyncState(sessionID)
    const hasBaseline =
      persistedSync?.acpSessionId === storedId &&
      (persistedSync.baselineApiHashes !== undefined ||
        persistedSync.baselineCodeModeCatalog !== undefined)
    return {
      storedId,
      baseline: hasBaseline
        ? {
            acpSessionId: storedId,
            ...(persistedSync!.baselineApiHashes !== undefined
              ? { baselineApiHashes: persistedSync!.baselineApiHashes }
              : {}),
            ...(persistedSync!.baselineCodeModeCatalog !== undefined
              ? { baselineCodeModeCatalog: persistedSync!.baselineCodeModeCatalog }
              : {}),
          }
        : undefined,
    }
  }

  async handleSessionRevert(sessionID: string): Promise<void> {
    if (!sessionID || this.disposed) return
    const existing = this.sessions.get(sessionID)
    const snap = await this.snapshotRevertForkBaseline(sessionID, existing)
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

  /**
   * Handles OpenCode `session.moved` (e.g. moving a session into a git worktree):
   * `agy acp` binds process cwd, `--add-dir` (`extraDirs`), and cwd-scoped MCP
   * discovery at spawn time, so a directory change updates `s.cwd`, tears down
   * the old process + persisted `acpSessionId`, and marks `pendingFreshHandoff`
   * so the next turn spawns in the new directory with conversation handoff.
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
      // Session not active in memory: cold sessions don't store their previous
      // cwd, so drop any stored ACP session id to guarantee the next turn
      // spawns cleanly in the new directory (history recovers via text handoff).
      await this.runStorageRemove(sessionID)
      return
    }
    if (s.cwd === dir) return

    s.cwd = dir
    await this.resetSession(sessionID)
    const cur = this.sessions.get(sessionID)
    if (cur) {
      cur.cwd = dir
      cur.pendingFreshHandoff = true
      this.ensureFreshDescriptors(cur)
      this.notifyChanged(sessionID)
    }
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
    if (
      !s ||
      s.resetLock ||
      s.activeTurn ||
      s.startLock ||
      s.settlingPrompt ||
      s.compactingPromise ||
      s.nativeUsagePromise ||
      (s.foregroundCount && s.foregroundCount > 0)
    ) {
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
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      if (s.proc === proc) {
        s.proc = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.systemPromptAppendSupported = undefined
      }
      if (!proc.isClosed) {
        try {
          await proc.dispose()
        } catch {}
      }
      if (parkedAcpSid && !s.proc && !s.startLock) {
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
    if (!sessionID || this.disposed || background.length > 0) return
    const s = this.sessions.get(sessionID)
    if (
      !s ||
      !s.proc ||
      s.proc.isClosed ||
      s.activeTurn ||
      s.startLock ||
      s.settlingPrompt ||
      s.compactingPromise ||
      s.nativeUsagePromise ||
      (s.foregroundCount && s.foregroundCount > 0)
    ) {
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
      this.ensureFreshDescriptors(s)
    }
    this.syncHttpProxyTargets()
    for (const sid of this.sessions.keys()) {
      this.notifyChanged(sid)
    }
  }

  private safeDiscoverAgyMcps(cwd: string): DiscoveredAgyMcpServers {
    try {
      if (this.discoverAgyMcpsOverride) {
        const discovered = this.discoverAgyMcpsOverride(cwd)
        if (!Array.isArray(discovered)) return { active: [], disabled: [] }
        const active: AgyMcpServerDescriptor[] = []
        const disabled: AgyMcpServerDescriptor[] = []
        for (const srv of discovered) {
          if (srv.disabled === true) disabled.push(srv)
          else active.push(srv)
        }
        return { active, disabled }
      }
      return discoverAgyMcpServers({ cwd })
    } catch {
      return { active: [], disabled: [] }
    }
  }

  private buildExcludedMcpPrefixes(
    codeModeEnabled: boolean,
    resolved: ReturnType<SessionBridgeManager["resolveEffectivePassthroughMcps"]>,
  ): {
    readonly serverNames: ReadonlySet<string>
    readonly prefixes: Set<string>
    readonly signature: string
  } {
    const serverNames = new Set<string>()
    if (!codeModeEnabled) {
      // Pure ACP: never relay OpenCode MCP tools through `oc`; direct MCP
      // passthrough stays strictly governed by `mcpPassthroughMode` -> `mcpServers`.
      for (const name of this.availableMcpConfigs.keys()) {
        serverNames.add(name)
      }
    } else {
      // Code Mode: exclude any MCP server directly passed through in `mcpServers`
      // (prevents double-injection across manual/dedup/all modes), and in `dedup`
      // mode also exclude servers already active in `agy`.
      // Servers whose HTTP proxy reported `401 auth required` are NOT excluded so
      // OpenCode's authenticated `oc` relay still exposes them instead of dropping
      // them from both sides.
      for (const name of resolved.effectiveNames) {
        if (!this.mcpRelay.isHttpProxyAuthRequired(name)) {
          serverNames.add(name)
        }
      }
      if (resolved.mode === "dedup") {
        for (const name of resolved.duplicateServerNames) {
          serverNames.add(name)
        }
      }
    }

    const prefixes = new Set<string>()
    for (const name of [...serverNames].sort()) {
      prefixes.add(`${name}_`)
      const sanitizedHyphen = name.replace(/[^a-zA-Z0-9_-]/g, "_")
      if (sanitizedHyphen && sanitizedHyphen !== name) {
        prefixes.add(`${sanitizedHyphen}_`)
      }
      const sanitizedUnderscore = name.replace(/[^a-zA-Z0-9_]/g, "_")
      if (sanitizedUnderscore && sanitizedUnderscore !== name) {
        prefixes.add(`${sanitizedUnderscore}_`)
      }
    }
    return { serverNames, prefixes, signature: [...prefixes].sort().join("\0") }
  }

  private shouldMountOcRelay(s: BridgeSession): boolean {
    if (s.codeModeEnabled) return true
    return (s.contextSnapshot?.mcpDescriptors.length ?? 0) > 0
  }

  private isOcRelayToolName(s: BridgeSession, toolName: string): boolean {
    const prefix = "mcp_oc_"
    return toolName.startsWith(prefix) &&
      this.shouldMountOcRelay(s) &&
      s.contextSnapshot?.mcpSafeToOriginal.has(toolName.slice(prefix.length)) === true
  }

  /**
   * Returns true when an ACP tool call targets our loopback `oc` MCP relay —
   * either directly via an eager `mcp_oc_<tool>` declaration or via `agy`'s
   * lazy MCP meta-tool `call_mcp_tool(ServerName: "oc", ToolName: "<tool>")`.
   *
   * Recognizing the lazy `call_mcp_tool` form is essential to avoid a circular
   * deadlock where `acp_call_mcp_tool` sits in `turn.activeNativeTools` while
   * `tryFlushToolCalls` waits for blocking native tools to settle before
   * dispatching the relayed tool call (`openchamber_render`, `openchamber_secret`,
   * `openchamber_workflow`, `skill`, etc.) to OpenCode.
   */
  private isOcRelayToolCall(
    s: BridgeSession,
    toolName: string,
    rawInput?: unknown,
  ): boolean {
    if (this.isOcRelayToolName(s, toolName)) return true
    if (toolName.trim().toLowerCase() !== "call_mcp_tool" || !this.shouldMountOcRelay(s)) {
      return false
    }
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      return false
    }
    const input = rawInput as Record<string, unknown>
    const serverName = input.ServerName ?? input.serverName ?? input.server_name
    const targetTool = input.ToolName ?? input.toolName ?? input.tool_name
    return (
      typeof serverName === "string" &&
      serverName.trim() === "oc" &&
      typeof targetTool === "string" &&
      s.contextSnapshot?.mcpSafeToOriginal.has(targetTool.trim()) === true
    )
  }

  private hasActiveHttpPassthrough(
    resolved: ReturnType<SessionBridgeManager["resolveEffectivePassthroughMcps"]>,
  ): boolean {
    return resolved.activeAcpServers.some((srv) => "type" in srv && srv.type === "http")
  }

  private syncHttpProxyTargets(
    preResolvedCwd?: string,
    preResolved?: ReturnType<SessionBridgeManager["resolveEffectivePassthroughMcps"]>,
  ): void {
    const activeNames = new Set<string>()
    const cwds = new Set<string>()
    if (preResolvedCwd) cwds.add(preResolvedCwd)
    for (const s of this.sessions.values()) {
      cwds.add(s.cwd)
    }
    if (cwds.size === 0) {
      cwds.add(this.defaultCwd)
    }

    const relayStarted = this.mcpRelay.isStarted()
    for (const cwd of cwds) {
      const resolved =
        preResolved && preResolvedCwd === cwd
          ? preResolved
          : this.resolveEffectivePassthroughMcps(cwd)
      for (const srv of resolved.activeAcpServers) {
        if ("type" in srv && srv.type === "http") {
          activeNames.add(srv.name)
          if (relayStarted) {
            this.mcpRelay.registerHttpProxy(srv.name, {
              url: srv.url,
              headers: srv.headers,
            })
          }
        }
      }
    }
    this.mcpRelay.syncHttpProxies(activeNames)
  }

  private resolveEffectivePassthroughMcps(cwd: string): {
    readonly mode: AcpMcpPassthroughMode
    readonly agyServers: readonly AgyMcpServerDescriptor[]
    readonly entries: ReadonlyArray<{
      readonly name: string
      readonly config: OpenCodeMcpServerConfig
      readonly disabled: boolean
      readonly duplicateOf?: AgyMcpDuplicateMatch
      readonly skippedByDedup: boolean
      readonly effectiveEnabled: boolean
      readonly manualSelected: boolean
      readonly acpServer?: AcpMcpServer
    }>
    readonly activeAcpServers: readonly AcpMcpServer[]
    readonly effectiveNames: readonly string[]
    readonly duplicateServerNames: ReadonlySet<string>
  } {
    const mode = this.mcpPassthroughMode
    const discoveredAgy = this.safeDiscoverAgyMcps(cwd)
    const agyServers = discoveredAgy.active
    const agyDisabledServers = discoveredAgy.disabled
    const entries: Array<{
      readonly name: string
      readonly config: OpenCodeMcpServerConfig
      readonly disabled: boolean
      readonly duplicateOf?: AgyMcpDuplicateMatch
      readonly skippedByDedup: boolean
      readonly effectiveEnabled: boolean
      readonly manualSelected: boolean
      readonly acpServer?: AcpMcpServer
    }> = []
    const activeAcpServers: AcpMcpServer[] = []
    const effectiveNames: string[] = []
    const duplicateServerNames = new Set<string>()

    for (const [name, config] of [...this.availableMcpConfigs.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const disabled = config.disabled === true
      const duplicateOf =
        findDuplicateAgyMcp(name, config, agyServers) ??
        findDuplicateAgyMcp(name, config, agyDisabledServers)
      // Only exclude servers actively running in `agy` from Code Mode / `oc`
      // relay; servers explicitly disabled in `agy` are skipped from direct
      // passthrough in `dedup` mode (preventing backflow/budget blowup) while
      // staying reachable on demand inside Code Mode `execute`.
      if (!disabled && duplicateOf && !duplicateOf.disabledInAgy) {
        duplicateServerNames.add(name)
      }
      const manualSelected = this.passthroughMcpNames.has(name)
      const skippedByDedup = !disabled && mode === "dedup" && duplicateOf !== undefined
      const effectiveEnabled =
        !disabled &&
        (mode === "all"
          ? true
          : mode === "dedup"
            ? duplicateOf === undefined
            : mode === "manual"
              ? manualSelected
              : false)
      const acpServer = effectiveEnabled ? toAcpMcpServer(name, config) : undefined
      if (acpServer) {
        activeAcpServers.push(acpServer)
        effectiveNames.push(name)
      }
      entries.push({
        name,
        config,
        disabled,
        ...(duplicateOf ? { duplicateOf } : {}),
        skippedByDedup,
        effectiveEnabled,
        manualSelected,
        ...(acpServer ? { acpServer } : {}),
      })
    }

    return {
      mode,
      agyServers,
      entries,
      activeAcpServers,
      effectiveNames,
      duplicateServerNames,
    }
  }

  private ensureFreshDescriptors(
    s: BridgeSession,
    preResolved?: ReturnType<SessionBridgeManager["resolveEffectivePassthroughMcps"]>,
  ): void {
    const snap = s.contextSnapshot
    if (!snap) return
    const resolved = preResolved ?? this.resolveEffectivePassthroughMcps(s.cwd)
    const { serverNames, prefixes, signature } = this.buildExcludedMcpPrefixes(
      s.codeModeEnabled,
      resolved,
    )
    const useFallbackSummary = s.systemPromptAppendSupported === false
    const filterKey = `${s.codeModeEnabled ? "code" : "pure"}:${signature}:${useFallbackSummary ? "fb" : "sp"}`
    if (snap.dedupFilterSignature === filterKey) return
    const effectiveCodeModeCatalog = this.computeEffectiveCodeModeCatalog(
      s.codeModeEnabled,
      snap.rawCodeModeCatalog,
      serverNames,
    )
    const codeModeFallbackSummary =
      useFallbackSummary && effectiveCodeModeCatalog
        ? summarizeCodeModeNamespaces(effectiveCodeModeCatalog)
        : undefined
    const { mcpDescriptors, mcpSafeToOriginal } = buildDescriptors(
      snap.tools,
      false,
      prefixes,
      !s.codeModeEnabled,
      codeModeFallbackSummary,
    )
    const initialApiInstructions =
      s.codeModeEnabled && snap.initialApiInstructions && snap.initialApiInstructions.size > 0
        ? snap.initialApiInstructions
        : undefined
    const nextSnap: SessionContextSnapshot = {
      systemText: snap.systemText,
      agent: snap.agent,
      toolSignature: snap.toolSignature,
      dedupFilterSignature: filterKey,
      ...(snap.rawCodeModeCatalog ? { rawCodeModeCatalog: snap.rawCodeModeCatalog } : {}),
      ...(effectiveCodeModeCatalog ? { effectiveCodeModeCatalog } : {}),
      ...(codeModeFallbackSummary ? { codeModeFallbackSummary } : {}),
      ...(initialApiInstructions ? { initialApiInstructions } : {}),
      apiInstructionsSignature: apiInstructionsSignature(initialApiInstructions),
      tools: snap.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
    }
    s.contextSnapshot = nextSnap
  }

  async loadPersistedPassthroughMcps(): Promise<void> {
    if (this.passthroughLoadPromise === null) return
    if (!this.passthroughLoadPromise) {
      const p = (async () => {
        try {
          const rawV2 = await Effect.runPromise(this.ctx.storage.get(PASSTHROUGH_MCP_STORAGE_KEY))
          if (rawV2 && typeof rawV2 === "object" && !Array.isArray(rawV2)) {
            const rec = rawV2 as { readonly mode?: unknown; readonly servers?: unknown }
            const parsedMode = parseMcpPassthroughMode(rec.mode)
            if (parsedMode) {
              this.mcpPassthroughMode = parsedMode
            }
            if (Array.isArray(rec.servers)) {
              this.passthroughMcpNames = new Set(
                rec.servers.filter(
                  (item): item is string => typeof item === "string" && item.trim().length > 0,
                ),
              )
            }
          } else {
            // Seamless read migration from legacy v1 `string[]` storage.
            const rawV1 = await Effect.runPromise(
              this.ctx.storage.get(PASSTHROUGH_MCP_STORAGE_KEY_V1),
            )
            if (Array.isArray(rawV1)) {
              this.passthroughMcpNames = new Set(
                rawV1.filter(
                  (item): item is string => typeof item === "string" && item.trim().length > 0,
                ),
              )
            }
          }
        } catch {}
        this.passthroughLoadPromise = null
      })()
      this.passthroughLoadPromise = p
    }
    await this.passthroughLoadPromise
  }

  private async persistPassthroughMcps(): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(PASSTHROUGH_MCP_STORAGE_KEY, {
          mode: this.mcpPassthroughMode,
          servers: [...this.passthroughMcpNames].sort(),
        }),
      )
    } catch {}
  }

  async setMcpPassthroughMode(
    sessionID: string,
    mode: AcpMcpPassthroughMode,
  ): Promise<SessionPublicState> {
    await this.loadPersistedPassthroughMcps()
    if (this.mcpPassthroughMode !== mode) {
      this.mcpPassthroughMode = mode
      await this.persistPassthroughMcps()
      for (const s of this.sessions.values()) {
        this.ensureFreshDescriptors(s)
      }
      this.syncHttpProxyTargets()
      const s = this.sessions.get(sessionID)
      if (s && (s.proc || s.startLock || s.acpSessionId)) {
        await this.softResetForHandoff(sessionID)
        s.pendingFreshHandoff = true
      }
      for (const sid of this.sessions.keys()) {
        this.notifyChanged(sid)
      }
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
      await this.persistPassthroughMcps()
      for (const s of this.sessions.values()) {
        this.ensureFreshDescriptors(s)
      }
      this.syncHttpProxyTargets()
      const s = this.sessions.get(sessionID)
      if (s && (s.proc || s.startLock || s.acpSessionId)) {
        await this.softResetForHandoff(sessionID)
        s.pendingFreshHandoff = true
      }
      for (const sid of this.sessions.keys()) {
        this.notifyChanged(sid)
      }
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
      await this.persistPassthroughMcps()
      for (const s of this.sessions.values()) {
        this.ensureFreshDescriptors(s)
      }
      this.syncHttpProxyTargets()
      const s = this.sessions.get(sessionID)
      if (s && (s.proc || s.startLock || s.acpSessionId)) {
        await this.softResetForHandoff(sessionID)
        s.pendingFreshHandoff = true
      }
      for (const sid of this.sessions.keys()) {
        this.notifyChanged(sid)
      }
    }
    return this.getState(sessionID)
  }

  private buildMcpServersForSession(
    cwd: string,
    mountOcRelay: boolean,
    relayUrl: string,
    preResolved?: ReturnType<SessionBridgeManager["resolveEffectivePassthroughMcps"]>,
  ): AcpMcpServer[] {
    const servers: AcpMcpServer[] = []
    const seen = new Set<string>()
    if (mountOcRelay && relayUrl) {
      seen.add("oc")
      servers.push({
        type: "http",
        name: "oc",
        url: relayUrl,
        headers: this.mcpRelay.authHeaders(),
      })
    }
    const resolved = preResolved ?? this.resolveEffectivePassthroughMcps(cwd)
    const relayStarted = this.mcpRelay.isStarted()
    for (const srv of resolved.activeAcpServers) {
      if (seen.has(srv.name)) continue
      seen.add(srv.name)
      if ("type" in srv && srv.type === "http" && relayStarted) {
        const proxyUrl = this.mcpRelay.registerHttpProxy(srv.name, {
          url: srv.url,
          headers: srv.headers,
        })
        servers.push({
          type: "http",
          name: srv.name,
          url: proxyUrl,
          headers: this.mcpRelay.authHeaders(),
        })
      } else {
        servers.push(srv)
      }
    }
    this.syncHttpProxyTargets(cwd, resolved)
    return servers
  }

  private acpToolsSignatureForSession(s: BridgeSession): string {
    const resolved = this.resolveEffectivePassthroughMcps(s.cwd)
    this.ensureFreshDescriptors(s, resolved)
    const base = acpToolsSignatureFor(s)
    const excludedSig = s.codeModeEnabled
      ? this.buildExcludedMcpPrefixes(true, resolved).signature
      : ""
    const passthrough = resolved.activeAcpServers.map((srv) => JSON.stringify(srv)).join("\0")
    const parts = [base, `mcpMode:${resolved.mode}`]
    if (excludedSig) parts.push(`excl:${excludedSig}`)
    if (passthrough) parts.push(`mcp:${passthrough}`)
    return parts.join("\0")
  }

  /**
   * Computes the Code Mode catalog that reflects what the *live* ACP session
   * can actually call right now. Servers merely desired for a future launch are
   * not excluded yet, so their namespaces stay reachable inside `execute` and
   * can be advertised via an in-band catalog delta without destroying history.
   */
  private liveCodeModeCatalogForSession(
    s: BridgeSession,
    preResolved?: ReturnType<SessionBridgeManager["resolveEffectivePassthroughMcps"]>,
  ): string | undefined {
    if (!s.codeModeEnabled) return undefined
    const raw = s.contextSnapshot?.rawCodeModeCatalog
    if (!raw) return undefined
    const resolved = preResolved ?? this.resolveEffectivePassthroughMcps(s.cwd)
    const excluded = new Set<string>(resolved.duplicateServerNames)
    for (const name of s.acpAttachedServerNames ?? []) {
      if (!this.mcpRelay.isHttpProxyAuthRequired(name)) excluded.add(name)
    }
    return this.computeEffectiveCodeModeCatalog(true, raw, excluded)
  }

  private canSoftAcceptAcpToolDrift(s: BridgeSession): boolean {
    return (
      s.codeModeEnabled === true &&
      s.acpSessionHasDispatchedPrompt === true &&
      Boolean(s.acpSessionId) &&
      Boolean(s.proc) &&
      !s.proc!.isClosed
    )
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
      const extraDirsKey = extraDirs.join("\0")
      const spawnWarmProc = async (processPerSession: boolean): Promise<AcpProcess> => {
        const holder: { owner?: BridgeSession } = {}
        const proc = this.createProcFn({
          cwd: this.defaultCwd,
          dangerouslySkipPermissions,
          sandbox,
          ...(processPerSession ? { processPerSession: true } : {}),
          ...(extraDirs.length > 0 ? { extraDirs } : {}),
          onUpdate: (sid, update) => {
            this.recordProcAvailableCompact(proc, sid, update)
            const owner = holder.owner
            if (owner?.proc === proc && owner.acpSessionId === sid) this.handleAcpUpdate(owner, update)
          },
          onPermissionRequest: (params) =>
            holder.owner
              ? this.handlePermissionRequest(holder.owner, params)
              : Promise.resolve({ outcome: "cancelled" as const }),
          onElicitation: (params) =>
            holder.owner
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
          if (this.disposed) throw new PluginDisposedError()
          if (!processPerSession && this.procNeedsProcessPerSessionFallback(proc)) {
            this.legacyHttpMcpFallback = true
            this.intentionallyDisposed.add(proc)
            this.activeProcs.delete(proc)
            try {
              await proc.dispose()
            } catch {}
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
            extraDirsKey,
            holder,
          }
          return proc
        } catch (err) {
          this.intentionallyDisposed.add(proc)
          this.activeProcs.delete(proc)
          try {
            await proc.dispose()
          } catch {}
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
    try {
      const authRes = await proc.authenticate()
      this.capturePlanTier(authRes)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
    }
  }

  private supportsProcFamilyDefaultEffort(proc: AcpProcess): boolean {
    if (typeof (proc as any).supportsFamilyDefaultEffort === "function") {
      return Boolean((proc as any).supportsFamilyDefaultEffort())
    }
    const ver = (proc as any).agentVersion
    return typeof ver === "string" && isAgyVersionAtLeast(ver, MIN_AGY_FAMILY_DEFAULT_EFFORT_VERSION)
  }

  private resolveAppliedModelId(
    proc: AcpProcess,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ): string {
    if (
      !target.explicitVariant &&
      target.baseModelId !== target.acpModelId &&
      this.supportsProcFamilyDefaultEffort(proc)
    ) {
      return target.baseModelId
    }
    return target.acpModelId
  }

  private async applyAcpModelTarget(
    proc: AcpProcess,
    acpSessionId: string,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ): Promise<string> {
    const keepSessionError = (error: unknown) => {
      if (isAcpSessionNotFound(error)) throw error
    }
    // agy >= 1.5.31 honors each model family's server-configured default
    // reasoning effort and saved per-family preference when given the base
    // model family ID without an explicit effort suffix.
    if (
      !target.explicitVariant &&
      target.baseModelId !== target.acpModelId &&
      this.supportsProcFamilyDefaultEffort(proc)
    ) {
      try {
        await proc.setModel(acpSessionId, target.baseModelId)
        return target.baseModelId
      } catch (err) {
        if (isAcpSessionNotFound(err)) throw err
      }
      try {
        await proc.setConfigOption(acpSessionId, "model", target.baseModelId)
        return target.baseModelId
      } catch (err) {
        if (isAcpSessionNotFound(err)) throw err
      }
    }
    try {
      await proc.setModel(acpSessionId, target.acpModelId)
      return target.acpModelId
    } catch (err) {
      if (isAcpSessionNotFound(err)) throw err
      // Fallback to configOptions if combined ID isn't accepted on a model update
      await proc.setConfigOption(acpSessionId, "model", target.baseModelId).catch(keepSessionError)
      if (target.thoughtLevel) {
        await proc
          .setConfigOption(acpSessionId, "thought_level", target.thoughtLevel)
          .catch(keepSessionError)
      }
      return target.acpModelId
    }
  }

  private async trackWarmedIdle(sessionID: string): Promise<void> {
    if (this.disposed) return
    const s = this.sessions.get(sessionID)
    // Only genuinely idle warmed sessions count: an in-flight start, a live
    // turn, a foreground reservation, a dead proc, or a torn-down session
    // means there's nothing to bound.
    if (!s || (s.foregroundCount ?? 0) > 0 || !s.proc || s.proc.isClosed || s.activeTurn || s.startLock || s.resetLock || s.settlingPrompt || s.compactingPromise || s.nativeUsagePromise || !s.acpSessionId) return
    this.untrackWarmedIdle(sessionID)
    this.warmedIdleSessions.push(sessionID)
    while (this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS) {
      const victimID = this.warmedIdleSessions.find((id) => {
        const v = this.sessions.get(id)
        return (
          !!v &&
          !v.resetLock &&
          !v.activeTurn &&
          !v.startLock &&
          !v.settlingPrompt &&
          !v.compactingPromise &&
          !v.nativeUsagePromise &&
          !(v.foregroundCount && v.foregroundCount > 0) &&
          v.proc &&
          !v.proc.isClosed
        )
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
    const resolved = this.resolveEffectivePassthroughMcps(cwd)
    if (s) {
      this.ensureFreshDescriptors(s, resolved)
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
        if (this.ownsAcpSession(s, owner) && s.mode === mode && s.lostAcpSessionId !== owner.acpSessionId) {
          s.lastModeApplied = mode
        }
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
    this.ensureFreshDescriptors(s)
    // Reset ACP session so agy re-fetches MCP tools/list cleanly on next turn
    await this.resetSession(sessionID)
    s.pendingFreshHandoff = true
    return this.getState(sessionID)
  }

  private async applyLaunchMode(proc: AcpProcess, id: string, mode: AcpMode, required = false): Promise<boolean> {
    try {
      // Turbo uses the process flag for approvals; agy's auto mode also changes terminal sandboxing.
      await proc.setMode(id, mode === "turbo" ? "default" : mode)
      return true
    } catch (err) {
      if (required || isAcpSessionNotFound(err)) throw err
      return false
    }
  }

  async resetSession(sessionID: string): Promise<SessionPublicState> {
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
      // A torn-down session is idle-warmed no longer; drop it so stale
      // entries can't inflate the cap or get evicted later.
      this.untrackWarmedIdle(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        // Invalidate any in-flight ensureAcpSession start, then wait for it to
        // settle so it cannot install a stale proc after we clean up.
        // Note: a foreground turn already awaiting ensureAcpSession transparently
        // retries after this reset and installs with the current mode (seamless
        // setCodeMode handoff) — that post-reset install is by design. Background
        // warms never retry, so a user reset during a pure warm stays torn down.
        s.startGeneration++
        s.completedAcpTurn = undefined
        if (s.forkPending) s.forkResolved = true
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset by user")
        if ((s.compactingNative || s.nativeUsageCapture) && s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            s.proc.notifyCancel(s.acpSessionId)
          } catch {}
        }
        for (const pendingOp of [s.compactingPromise, s.nativeUsagePromise]) {
          if (!pendingOp) continue
          let opTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            pendingOp.catch(() => {}),
            new Promise<void>((resolve) => {
              opTimer = setTimeout(resolve, SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (opTimer) clearTimeout(opTimer)
        }
        const prevAcpSid = s.acpSessionId
        if (s.proc) {
          const proc = s.proc
          const acpSid = s.acpSessionId
          this.intentionallyDisposed.add(proc)
          s.proc = undefined
          s.acpSessionId = undefined
          if (acpSid) await proc.closeSession(acpSid)
          try {
            await proc.dispose()
          } catch {}
          this.activeProcs.delete(proc)
        }
        s.acpSessionId = undefined
        this.releaseSessionLease(prevAcpSid, s)
        s.acpToolsSignature = undefined
        s.systemPromptAppendSupported = undefined
        s.acpAttachedServerNames = undefined
        this.clearContextSyncState(s)
        s.acpSessionHasDispatchedPrompt = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.pendingRevertFork = undefined
        s.revertForkBaseline = undefined
        s.lostAcpSessionId = undefined
        s.deferHandoffStorage = undefined
        s.pendingDesyncReset = undefined
        s.pendingPreambleSessionId = undefined
        s.settlingPrompt = undefined
        s.contextUsage = undefined
        s.lastContextNotifyAt = undefined
        this.clearNativeCompactState(s)
        this.untrackWarmedIdle(sessionID)
        await this.runStorageRemove(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async deleteSession(sessionID: string): Promise<void> {
    await this.resetSession(sessionID)
    const s = this.sessions.get(sessionID)
    if (s && !s.activeTurn && !s.startLock && !(s.foregroundCount ?? 0)) {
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
    postReset?: {
      readonly pendingFreshHandoff?: boolean
      readonly pendingRevertFork?: boolean
      readonly revertForkBaseline?: RevertForkBaseline
    },
  ): Promise<SessionPublicState> {
    const s = this.sessions.get(sessionID)
    if (s) {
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
        s.completedAcpTurn = undefined
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        if (s.activeTurn) await this.handleInterrupt(sessionID, "Session reset for handoff")
        if ((s.compactingNative || s.nativeUsageCapture) && s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            s.proc.notifyCancel(s.acpSessionId)
          } catch {}
        }
        for (const pendingOp of [s.compactingPromise, s.nativeUsagePromise]) {
          if (!pendingOp) continue
          let opTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            pendingOp.catch(() => {}),
            new Promise<void>((resolve) => {
              opTimer = setTimeout(resolve, SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (opTimer) clearTimeout(opTimer)
        }
        const prevAcpSid = s.acpSessionId
        const settling = s.settlingPrompt
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            const wedged = s.proc
            if (wedged && !wedged.isClosed) {
              this.intentionallyDisposed.add(wedged)
              this.activeProcs.delete(wedged)
              try {
                await wedged.dispose()
              } catch {}
            } else if (wedged) {
              this.activeProcs.delete(wedged)
            }
            s.proc = undefined
            s.acpSessionId = undefined
            s.systemPromptAppendSupported = undefined
            if (s.settlingPrompt === settling) s.settlingPrompt = undefined
          }
        }
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            await s.proc.closeSession(s.acpSessionId)
          } catch {}
        }
        s.acpSessionId = undefined
        this.releaseSessionLease(prevAcpSid, s)
        s.acpToolsSignature = undefined
        s.systemPromptAppendSupported = undefined
        s.acpAttachedServerNames = undefined
        this.clearContextSyncState(s)
        s.acpSessionHasDispatchedPrompt = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastError = null
        s.pendingFreshHandoff = postReset?.pendingFreshHandoff ? true : undefined
        s.pendingRevertFork = postReset?.pendingRevertFork ? true : undefined
        s.revertForkBaseline = postReset?.revertForkBaseline
        s.deferHandoffStorage = undefined
        s.pendingDesyncReset = undefined
        s.pendingPreambleSessionId = undefined
        s.settlingPrompt = undefined
        s.contextUsage = undefined
        s.lastContextNotifyAt = undefined
        this.clearNativeCompactState(s)
        this.untrackWarmedIdle(sessionID)
        await this.runStorageRemove(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset!()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  private clearNativeCompactState(s: BridgeSession): void {
    s.nativeCompactSupported = undefined
    s.nativeUsageSupported = undefined
    s.pendingNativeCompact = undefined
    s.pendingCompactHandoff = undefined
    s.hasPromptSinceLastCompact = undefined
    s.unobservedCompactionSummaryFp = undefined
    s.unobservedCompactionDeferred = undefined
    s.lastNativeCompactFailedAt = undefined
  }

  private extractAvailableCommandNames(update: AcpSessionUpdate): ReadonlySet<string> | undefined {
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

  private recordProcAvailableCompact(
    proc: AcpProcess,
    acpSessionId: string,
    update: AcpSessionUpdate,
  ): void {
    const names = this.extractAvailableCommandNames(update)
    if (!names) return
    let bySession = this.procAvailableCommandsBySession.get(proc)
    if (!bySession) {
      bySession = new Map<string, ReadonlySet<string>>()
      this.procAvailableCommandsBySession.set(proc, bySession)
    }
    bySession.set(acpSessionId, names)
  }

  private canRunNativeCompact(s: BridgeSession, proc: AcpProcess | undefined): boolean {
    if (s.nativeCompactSupported === true) return true
    if (s.nativeCompactSupported === false) return false
    if (proc && s.acpSessionId) {
      const observed = this.procAvailableCommandsBySession.get(proc)?.get(s.acpSessionId)
      if (observed) return observed.has("compact")
    }
    if (!proc) return false
    if (typeof (proc as any).supportsNativeCompactVersion === "function") {
      return Boolean((proc as any).supportsNativeCompactVersion())
    }
    const ver = (proc as any).agentVersion
    return typeof ver === "string" && isAgyVersionAtLeast(ver, MIN_AGY_NATIVE_COMPACT_VERSION)
  }

  private canRunNativeUsage(s: BridgeSession, proc: AcpProcess | undefined): boolean {
    if (s.nativeUsageSupported === true) return true
    if (s.nativeUsageSupported === false) return false
    if (proc && s.acpSessionId) {
      const observed = this.procAvailableCommandsBySession.get(proc)?.get(s.acpSessionId)
      if (observed) return observed.has("usage")
    }
    if (!proc) return false
    if (typeof (proc as any).supportsNativeUsageVersion === "function") {
      return Boolean((proc as any).supportsNativeUsageVersion())
    }
    const ver = (proc as any).agentVersion
    return typeof ver === "string" && isAgyVersionAtLeast(ver, MIN_AGY_NATIVE_USAGE_VERSION)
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
    if (this.disposed) return null
    const s = this.sessions.get(sessionID)
    if (
      !s ||
      s.resetLock ||
      s.startLock ||
      s.activeTurn ||
      s.settlingPrompt ||
      s.compactingPromise ||
      s.nativeUsagePromise
    ) {
      return null
    }
    const proc = s.proc
    const acpSessionId = s.acpSessionId
    if (!proc || proc.isClosed || !acpSessionId) return null
    if (!this.canRunNativeUsage(s, proc)) return null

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
      if (this.disposed || s.startGeneration !== generation || s.acpSessionId !== acpSessionId) {
        return null
      }
      const rawText = capture.join("").trim()
      if (!rawText) return null
      const planTier = this.getPlanTier()
      return {
        markdown: formatNativeUsageMarkdown(rawText, planTier),
        summary: formatNativeUsageSummary(rawText, planTier),
      }
    } catch (err) {
      if ((err as any)?.acpTimeout && !proc.isClosed) {
        try {
          proc.notifyCancel(acpSessionId)
        } catch {}
      }
      if (isAcpSessionNotFound(err)) {
        this.markAcpSessionLost(s, { proc, acpSessionId, generation })
      }
      return null
    } finally {
      if (s.nativeUsageCapture === capture) s.nativeUsageCapture = undefined
      s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
      if (s.nativeUsagePromise === gate) s.nativeUsagePromise = undefined
      releaseUsage()
    }
  }

  private isNativeCompactInFailureBackoff(s: BridgeSession): boolean {
    if (s.lastNativeCompactFailedAt === undefined) return false
    return Date.now() - s.lastNativeCompactFailedAt < this.nativeCompactRetryCooldownMs
  }

  private suppressInputOccupancy(usage: LanguageModelV3Usage): LanguageModelV3Usage {
    return {
      inputTokens: {
        total: 0,
        noCache: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: usage.outputTokens,
    }
  }

  private async waitForCompactingBarrier(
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
            timer = setTimeout(resolve, this.nativeCompactTimeoutMs + 1_000)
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
  private async runNativeCompact(
    s: BridgeSession,
    options?: { readonly modelID?: string; readonly variant?: string },
  ): Promise<{
    readonly compactedNative: boolean
    readonly summary?: string
    readonly unsupported?: boolean
    readonly resetFresh?: boolean
  }> {
    if (this.disposed || s.resetLock || s.activeTurn) {
      return { compactedNative: false }
    }
    if (s.compactingPromise) {
      await s.compactingPromise.catch(() => {})
      if (s.hasPromptSinceLastCompact === false) {
        const sid = s.acpSessionId
        const latestSummary = sid ? this.readLatestCheckpointSummaryFn?.(sid) : undefined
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
      if (s.nativeUsagePromise) {
        let usageTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          s.nativeUsagePromise.catch(() => {}),
          new Promise<void>((resolve) => {
            usageTimer = setTimeout(resolve, SETTLING_PROMPT_TIMEOUT_MS)
          }),
        ])
        if (usageTimer) clearTimeout(usageTimer)
      }
      if (s.settlingPrompt) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          s.settlingPrompt.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SETTLING_PROMPT_TIMEOUT_MS)
          }),
        ])
        if (timer) clearTimeout(timer)
      }
      if (this.disposed || s.resetLock || s.activeTurn) {
        return { compactedNative: false }
      }

      let proc = s.proc
      let acpSessionId = s.acpSessionId
      if (!proc || proc.isClosed || !acpSessionId) {
        let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
        try {
          ensured = await this.ensureAcpSession(s)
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

      if (!this.canRunNativeCompact(s, proc)) {
        s.pendingNativeCompact = false
        return { compactedNative: false, unsupported: true }
      }

      if (this.isNativeCompactInFailureBackoff(s)) {
        s.pendingNativeCompact = false
        return { compactedNative: false }
      }

      const cooldownModel = options?.modelID ?? s.lastOpenCodeModelId
      if (cooldownModel) {
        await this.loadPersistedCooldown()
        if (this.cooldownForModel(cooldownModel)) {
          s.pendingNativeCompact = false
          return { compactedNative: false }
        }
      }

      const compactGeneration = s.startGeneration
      if (options?.modelID) {
        const target = resolveAcpModelTarget(this.catalog, options.modelID, options.variant)
        const desiredModelId = this.resolveAppliedModelId(proc, target)
        if (s.lastModelId !== desiredModelId) {
          try {
            const appliedModelId = await this.applyAcpModelTarget(proc, acpSessionId, target)
            if (s.startGeneration === compactGeneration && s.lostAcpSessionId !== acpSessionId) {
              s.lastModelId = appliedModelId
            }
          } catch (err) {
            if (isAcpSessionNotFound(err)) {
              this.markAcpSessionLost(s, { proc, acpSessionId, generation: compactGeneration })
            }
            s.pendingNativeCompact = false
            return { compactedNative: false }
          }
        }
      }

      const stepBaseline = this.safeReadCheckpointStepBaseline(acpSessionId)

      s.compactingNative = true
      try {
        await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }], {
          timeoutMs: this.nativeCompactTimeoutMs,
        })
      } catch (err) {
        if ((err as any)?.acpTimeout && !proc.isClosed) {
          try {
            proc.notifyCancel(acpSessionId)
          } catch {}
        }
        if (isAcpSessionNotFound(err)) {
          this.markAcpSessionLost(s, { proc, acpSessionId, generation: compactGeneration })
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

      if (this.disposed || s.startGeneration !== compactGeneration || s.acpSessionId !== acpSessionId) {
        return { compactedNative: false }
      }

      s.pendingNativeCompact = false
      s.pendingCompactHandoff = false
      s.hasPromptSinceLastCompact = false
      s.lastNativeCompactFailedAt = undefined
      s.completedAcpTurn = undefined
      s.contextUsage = undefined
      s.lastContextNotifyAt = undefined
      // agy's native `/compact` keeps `S0` (`systemPrompt.append`) in its
      // trajectory metadata, but summarizes/drops pre-compact `<USER_REQUEST>`
      // deltas. Revert `D_cur` back to `S0` so the next prompt re-delivers ONLY
      // `diff(S0, Live)` (restoring updates and invalidating removed keys without
      // duplicating unchanged system-prompt context).
      const latestCheckpointIdx = this.safeReadCheckpointStepBaseline(acpSessionId)
      this.revertDeliveredContextToBaseline(s, latestCheckpointIdx)
      await this.persistContextSyncState(s, acpSessionId)
      this.notifyChanged(s.sessionID)

      let nativeSummary: string | undefined
      try {
        nativeSummary = this.readLatestCheckpointSummaryFn?.(acpSessionId, stepBaseline)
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

  private flushDeferredNativeCompact(
    s: BridgeSession,
    options?: { readonly modelID?: string; readonly variant?: string },
  ): void {
    if (
      this.disposed ||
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
    void this.runNativeCompact(s, options)
      .then((res) => {
        if (res.unsupported && !this.disposed && !s.resetLock) {
          s.pendingCompactHandoff = true
        }
      })
      .catch(() => {})
  }

  /** Background preparation does not publish this event; adoption does. */
  handleCompactionEnded(
    sessionID: string,
    summary: string,
    model?: { readonly providerID?: string; readonly id?: string; readonly variant?: string },
  ): void {
    const s = this.sessions.get(sessionID)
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
        this.deferNativeCompact(s, turn)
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
      if (!this.canRunNativeCompact(s, s.proc)) {
        s.pendingCompactHandoff = true
      } else if (!this.isNativeCompactInFailureBackoff(s)) {
        s.pendingNativeCompact = true
        this.flushDeferredNativeCompact(
          s,
          model?.id
            ? {
                modelID: String(model.id),
                ...(model.variant ? { variant: String(model.variant) } : {}),
              }
            : undefined,
        )
      }
    } else if (!this.isNativeCompactInFailureBackoff(s)) {
      s.pendingNativeCompact = true
    }
  }

  private deferNativeCompact(s: BridgeSession, turn: ActiveTurn): void {
    s.unobservedCompactionSummaryFp = undefined
    s.unobservedCompactionDeferred = undefined
    turn.suppressContextOverflowUsage = true
    if (!s.proc || s.proc.isClosed || !s.acpSessionId) return
    if (!this.canRunNativeCompact(s, s.proc)) {
      s.pendingCompactHandoff = true
    } else if (!this.isNativeCompactInFailureBackoff(s)) {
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
  async compactSession(
    sessionID: string,
    options: CompactSessionOptions,
  ): Promise<CompactSessionResult> {
    const fallback = options.fallbackSummary
    if (!sessionID || this.disposed) {
      return { summary: fallback, compactedNative: false }
    }

    const existing = this.sessions.get(sessionID)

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
      await this.snapshotDispatchedToolResultsFromContext(existing, existing.activeTurn)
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
      const storedId = await this.runStorageGet(sessionID)
      hasBackingHistory = Boolean(storedId)
    }
    if (!hasBackingHistory) {
      return { summary: fallback, compactedNative: false }
    }

    // If a non-ACP model ran after the last ACP turn (e.g. user switched back
    // to ACP and triggered `/compact` before prompting), never run `/compact`
    // against the diverged stale ACP trajectory; rotate cleanly so the next
    // ACP turn starts fresh with the compacted summary as handoff.
    const ctxDiverged = await this.hasUnseenNonAcpContextHistory(sessionID)
    const divergedByNonAcp =
      ctxDiverged !== undefined ? ctxDiverged : options.hasUnseenNonAcpHistory === true
    if (divergedByNonAcp) {
      if (!this.disposed && !existing?.activeTurn && !existing?.resetLock) {
        if (existing) {
          await this.softResetForHandoff(sessionID, { pendingFreshHandoff: true })
        } else {
          await this.runStorageRemove(sessionID)
        }
        const cur = this.getOrCreateSession(sessionID)
        cur.pendingFreshHandoff = true
        cur.hasPromptSinceLastCompact = false
      }
      return { summary: fallback, compactedNative: false }
    }

    const s = existing ?? this.getOrCreateSession(sessionID)
    if (
      s.hasPromptSinceLastCompact === false &&
      !s.pendingNativeCompact &&
      !s.pendingCompactHandoff
    ) {
      return { summary: fallback, compactedNative: false }
    }

    if (options.modelID) {
      await this.loadPersistedCooldown()
      if (this.cooldownForModel(options.modelID)) {
        return { summary: fallback, compactedNative: false }
      }
    }

    const outcome = await this.runNativeCompact(s, {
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
    if (outcome.unsupported && !this.disposed && !s.activeTurn && !s.resetLock) {
      // Older `agy` (< 1.3.5) without `/compact`: rotate to a fresh ACP session
      // on the same live proc so the next turn hands off the compacted summary
      // and resets context occupancy instead of looping auto-compaction.
      await this.softResetForHandoff(sessionID)
      s.pendingFreshHandoff = true
      s.hasPromptSinceLastCompact = false
      s.unobservedCompactionSummaryFp = hashCompactionSummary(options.adoptedSummary ?? fallback)
      s.unobservedCompactionDeferred = false
    }
    return { summary: fallback, compactedNative: false }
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

  private failPendingMcpCall(call: PendingMcpCall, message: string): void {
    const wasResolved = call.resolved
    call.resolved = true
    try {
      call.abortCleanup?.()
    } catch {}
    call.abortCleanup = undefined
    if (!wasResolved) {
      call.resolve({ content: [{ type: "text", text: message }], isError: true })
    }
  }

  private drainTurnPendingResources(turn: ActiveTurn, message: string): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    this.clearIdleTextFlushTimer(turn)
    this.cancelPendingPermissions(turn)
    for (const call of turn.pendingMcpCalls.values()) {
      this.failPendingMcpCall(call, message)
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()
    this.notifyRelayedToolsDrained(turn)
  }

  private notifyRelayedToolsDrained(turn: ActiveTurn): void {
    const waiters = turn.relayedToolsDrainWaiters
    if (!waiters || waiters.length === 0) return
    turn.relayedToolsDrainWaiters = undefined
    for (const waiter of waiters) {
      try {
        waiter()
      } catch {}
    }
  }

  private waitForRelayedToolsDrain(turn: ActiveTurn): Promise<boolean> {
    if (turn.activeRelayedTools.size === 0 || turn.promptSettled) {
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      const done = (drained: boolean) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(drained)
      }
      const waiter = () => done(true)
      ;(turn.relayedToolsDrainWaiters ??= []).push(waiter)
      const timer = setTimeout(() => {
        const list = turn.relayedToolsDrainWaiters
        if (list) {
          const idx = list.indexOf(waiter)
          if (idx >= 0) list.splice(idx, 1)
        }
        done(false)
      }, this.relayedToolDrainTimeoutMs)
      timer.unref?.()
    })
  }

  private maybeTriggerDeferredSteer(s: BridgeSession, turn: ActiveTurn): boolean {
    if (
      !turn.pendingSteerCancel ||
      turn.steered ||
      turn.handingOffSteer ||
      turn.promptSettled ||
      turn.abortedOnApiError ||
      this.disposed
    ) {
      return false
    }
    if (
      hasBlockingNativeTools(turn) ||
      turn.pendingForms?.size ||
      turn.activeRelayedTools.size > 0 ||
      turn.dispatchedCallIds.size > 0
    ) {
      return false
    }
    void this.executeSteerCancel(s, turn)
    return true
  }

  private onRelayedToolsChanged(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.activeRelayedTools.size === 0) {
      this.notifyRelayedToolsDrained(turn)
    }
    this.maybeTriggerDeferredSteer(s, turn)
  }

  clearStartupSteer(sessionID: string, inboxID: string): void {
    this.sessions.get(sessionID)?.startupSteers?.delete(inboxID)
  }

  /**
   * Handles OpenCode `steer` inbox notifications (`session.inbox.enqueued` /
   * `session.inbox.delivery.changed` with `delivery === "steer"`).
   *
   * - Before dispatch: yield the step to OpenCode once setup completes so it
   *   can deliver all pending user input together, without starting stale work.
   * - If no tool is currently in flight: immediately triggers steer-cancel and
   *   closes the active stream cleanly (`finishReason: { unified: "stop", raw: "steered" }`)
   *   so OpenCode stays alive and drains the steer message into the next
   *   `doStream()` on the same live `acpSessionId`.
   * - If native or relayed tools are currently in flight:
   *   - First steer arms `turn.pendingSteerCancel = true` so in-flight tools
   *     finish cleanly and preserve their results in `agy`'s server-side context.
   *   - Second steer while `pendingSteerCancel` is already armed immediately
   *     cancels (safety hatch for stuck long-running commands).
   */
  async handleSteer(sessionID: string, inboxID = ""): Promise<void> {
    if (!this.pluginConfig.steerEnabled || this.disposed) return
    const s = this.sessions.get(sessionID)
    if (!s) return
    const turn = s.activeTurn
    if (!turn) {
      s.startupSteers?.add(inboxID)
      return
    }
    if (
      turn.steered ||
      turn.handingOffSteer ||
      turn.promptSettled ||
      turn.abortedOnApiError
    ) {
      return
    }

    const hasInFlightTools =
      hasBlockingNativeTools(turn) ||
      turn.pendingForms?.size ||
      turn.activeRelayedTools.size > 0 ||
      turn.dispatchedCallIds.size > 0 ||
      turn.pendingMcpCalls.size > 0
    if (hasInFlightTools && !turn.pendingSteerCancel) {
      turn.pendingSteerCancel = true
      return
    }

    await this.executeSteerCancel(s, turn)
  }

  private async executeSteerCancel(s: BridgeSession, turn: ActiveTurn): Promise<void> {
    if (turn.steerCancelPromise) return turn.steerCancelPromise
    if (turn.steered || turn.promptSettled || turn.abortedOnApiError) return

    turn.steered = true
    turn.finished = true
    turn.pendingSteerCancel = false

    const run = (async () => {
      this.drainTurnPendingResources(turn, "Turn steered by user.")

      if (s.proc && !s.proc.isClosed && s.acpSessionId) {
        try {
          await s.proc.cancel(s.acpSessionId)
        } catch {}
      }

      // `proc.cancel()` is a fire-and-forget JSON-RPC notification; give `agy`
      // a short bounded window to settle the cancelled `session/prompt` and
      // commit its `gen_metadata` row to SQLite before reading usage.
      const pendingPrompt = turn.promptPromise
      if (pendingPrompt && !turn.promptSettled) {
        let settleTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          pendingPrompt.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            settleTimer = setTimeout(resolve, STEER_CANCEL_SETTLE_TIMEOUT_MS)
            settleTimer.unref?.()
          }),
        ])
        if (settleTimer) clearTimeout(settleTimer)
      }

      if (turn.controller) {
        this.closeOpenBlocks(turn)
        this.finishUnconfirmedNativeTools(turn, {
          status: "cancelled",
          message: "Tool call cancelled by user steer.",
        })
        this.emitPart(turn, {
          type: "finish",
          finishReason: { unified: "stop", raw: "steered" },
          usage: this.resolveTurnUsage(s, turn),
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        const ctrl = this.detachController(turn)
        try {
          ctrl?.close()
        } catch {}
      } else {
        turn.activeNativeTools.clear()
      }

      if (s.activeTurn === turn) {
        s.activeTurn = undefined
      }
      this.notifyChanged(s.sessionID)
    })()

    turn.steerCancelPromise = run
    await run
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    const s = this.sessions.get(sessionID)
    s?.startupSteers?.clear()
    if (s) s.completedAcpTurn = undefined
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    turn.aborted = true
    turn.finished = true
    turn.pendingSteerCancel = false
    this.drainTurnPendingResources(turn, reason)

    // Keep the controller attached so finishControllerWithError can send the error and close it.
    if (s.proc && !s.proc.isClosed && s.acpSessionId &&
      (turn.acpSessionId === undefined || s.acpSessionId === turn.acpSessionId)) {
      try {
        await s.proc.cancel(s.acpSessionId)
      } catch {}
    }
    this.finishControllerWithError(turn, new Error(reason))
    if (s.activeTurn === turn) s.activeTurn = undefined
    this.notifyChanged(sessionID)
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
    turn.pendingSteerCancel = false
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
      usage: this.resolveTurnUsage(s, turn),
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
      this.intentionallyDisposed.add(spare.proc)
      this.activeProcs.delete(spare.proc)
      try {
        await spare.proc.dispose()
      } catch {}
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
        const acpSid = s.acpSessionId
        this.intentionallyDisposed.add(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
        this.activeProcs.delete(proc)
        disposeJobs.push(
          (async () => {
            try {
              await proc.dispose()
            } catch {}
          })(),
        )
      }
    }
    await Promise.allSettled(disposeJobs)
    const remaining = [...this.activeProcs]
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.intentionallyDisposed.add(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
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

  private safeReadCheckpointStepBaseline(acpSessionId: string | undefined): number | undefined {
    if (!acpSessionId || !this.readCheckpointStepBaselineFn) return undefined
    try {
      const idx = this.readCheckpointStepBaselineFn(acpSessionId)
      return typeof idx === "number" && Number.isInteger(idx) && idx >= -1 ? idx : undefined
    } catch {
      return undefined
    }
  }

  private parseApiInstructionHashes(raw: unknown): ApiInstructionHashes | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof key === "string" && key.length > 0 && typeof value === "string" && value.length > 0) {
        out[key] = value
      }
    }
    return out
  }

  private parseCodeModeCatalogFingerprint(raw: unknown): CodeModeCatalogFingerprint | undefined {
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

  private hasPersistableContextSyncState(s: BridgeSession): boolean {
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

  private contextSyncState(s: BridgeSession, acpSessionId: string): PersistedContextSyncState {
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

  private async readPersistedContextSyncState(
    sessionID: string,
  ): Promise<PersistedContextSyncState | undefined> {
    try {
      const raw = await Effect.runPromise(
        this.ctx.storage.get(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${sessionID}`),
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
      const baselineApiHashes = this.parseApiInstructionHashes(parsed.baselineApiHashes)
      const baselineCodeModeCatalog = this.parseCodeModeCatalogFingerprint(
        parsed.baselineCodeModeCatalog,
      )
      const deliveredApiHashes = this.parseApiInstructionHashes(parsed.deliveredApiHashes)
      const deliveredCodeModeCatalog = this.parseCodeModeCatalogFingerprint(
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

  private persistContextSyncState(
    s: BridgeSession,
    acpSessionId = s.acpSessionId,
    opts?: { readonly allowClear?: boolean },
  ): Promise<void> {
    if (!acpSessionId) return Promise.resolve()
    const persistable = this.hasPersistableContextSyncState(s)
    if (!persistable && !opts?.allowClear) return Promise.resolve()
    const writeGeneration = s.startGeneration
    const payload = persistable ? JSON.stringify(this.contextSyncState(s, acpSessionId)) : undefined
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
              this.ctx.storage.set(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${s.sessionID}`, payload),
            )
          } else {
            await Effect.runPromise(
              this.ctx.storage.remove(`${CONTEXT_SYNC_STORAGE_KEY_PREFIX}${s.sessionID}`),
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

  private clearContextSyncState(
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

  private installFreshContextBaseline(
    s: BridgeSession,
    launch: {
      readonly appliedApiInstructions: ReadonlyMap<string, string> | undefined
      readonly appliedApiFromLiveList: boolean
      readonly observedApiVersion: number
      readonly effectiveCodeModeCatalog: string | undefined
    },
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
    const checkpointIdx = this.safeReadCheckpointStepBaseline(acpSessionId)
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
  private installForkedContextBaseline(
    s: BridgeSession,
    launch: {
      readonly appliedApiInstructions: ReadonlyMap<string, string> | undefined
      readonly appliedApiFromLiveList: boolean
      readonly observedApiVersion: number
      readonly effectiveCodeModeCatalog: string | undefined
    },
    acpSessionId: string,
    forkSource?: NativeForkSource,
  ): void {
    s.lastCheckpointStepIdx = this.safeReadCheckpointStepBaseline(acpSessionId)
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
    const liveListEndpoint = this.hasLiveApiInstructionsEndpoint()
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
  private revertDeliveredContextToBaseline(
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

  /**
   * Reconciles `s.lastCheckpointStepIdx` against `agy`'s live `step_type = 23`
   * checkpoint watermark. Returns `true` when context-sync state changed and
   * should be persisted.
   */
  private syncCheckpointAdvancement(s: BridgeSession, acpSessionId: string): boolean {
    const liveCheckpointIdx = this.safeReadCheckpointStepBaseline(acpSessionId)
    if (liveCheckpointIdx === undefined) return false
    if (s.lastCheckpointStepIdx !== undefined && liveCheckpointIdx > s.lastCheckpointStepIdx) {
      this.revertDeliveredContextToBaseline(s, liveCheckpointIdx)
      return true
    }
    if (s.lastCheckpointStepIdx === undefined) {
      s.lastCheckpointStepIdx = liveCheckpointIdx
      return true
    }
    return false
  }

  private async runStorageRemove(sessionID: string): Promise<void> {
    const session = this.sessions.get(sessionID)
    // Snapshot pending writes before the first await: lostStorageCleanup may
    // be assigned to this very call, and draining context-sync first could
    // otherwise make it await itself.
    const pendingWrites = [
      session?.promptStorageWrite,
      session?.lostStorageCleanup,
      session?.contextSyncWrite,
    ]
    await Promise.allSettled(pendingWrites)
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
    opts?: { readonly swallowRelayStartError?: boolean },
  ): Promise<{
    readonly mcpServers: AcpMcpServer[]
    readonly systemPromptAppend: string | undefined
    readonly eagerMcpServers: readonly string[] | undefined
    readonly forceAllToolsEager: boolean
    readonly appliedSignature: string
    readonly appliedApiInstructions: ReadonlyMap<string, string> | undefined
    readonly appliedApiFromLiveList: boolean
    readonly observedApiVersion: number
    readonly effectiveCodeModeCatalog: string | undefined
    readonly attachedServerNames: readonly string[]
  }> {
    s.systemPromptAppendSupported = this.procSupportsSystemPromptAppend(proc)
    const resolvedMcps = this.resolveEffectivePassthroughMcps(s.cwd)
    this.ensureFreshDescriptors(s, resolvedMcps)
    const mountOc = this.shouldMountOcRelay(s)
    const needHttpProxy = this.hasActiveHttpPassthrough(resolvedMcps)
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
        relayUrl = this.mcpRelay.urlForSession(s.sessionID)
      } catch {}
    }
    const mcpServers = this.buildMcpServersForSession(
      s.cwd,
      mountOc,
      relayUrl,
      resolvedMcps,
    )
    const eagerMcpServers = this.eagerMcpServersForLaunch(mcpServers)
    const forceAllToolsEager = this.pluginConfig.forceAllToolsEager
    const observedApiVersion = s.apiInstructionsVersion
    const resolvedApi =
      s.codeModeEnabled && s.systemPromptAppendSupported
        ? await this.resolveCurrentApiInstructions(s)
        : undefined
    const appliedApiInstructions = resolvedApi?.entries
    const appliedApiFromLiveList = resolvedApi?.fromLiveList ?? false
    const systemPromptAppend = this.systemPromptAppendForSession(s, proc, appliedApiInstructions)
    const appliedSignature = this.acpToolsSignatureForSession(s)
    return {
      mcpServers,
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
      attachedServerNames: mcpServers.map((srv) => srv.name).filter((name) => name !== "oc"),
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
    let candidateLeased = false
    let leaseConflictWarning: string | undefined
    const usedByAnotherSession = (id: string) =>
      [...this.sessions.values()].some((other) => other !== s && other.acpSessionId === id)
    const tryLeaseCandidate = (id: string) => {
      // The lease manager treats this instance re-acquiring an ID as success.
      // A new ID must also be distinct from other local sessions/starts.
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
      if (!id) return
      // An invalidation can arrive before we tried to lease the returned ID.
      // Only close it if we can establish ownership.
      if (!leased && (this.disposed || proc.isClosed || !tryLeaseCandidate(id).acquired)) return
      try {
        if (!proc.isClosed && !usedByAnotherSession(id)) await proc.closeSession(id).catch(() => {})
      } finally {
        this.releaseSessionLease(id, s)
      }
    }

    try {
      checkCurrent()
      let launch = await this.prepareAcpSessionLaunch(s, proc, { swallowRelayStartError: true })
      checkCurrent()
      s.acpSessionId = undefined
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

      let retriedLaunch = false
      for (;;) {
        const res = await proc.newSession({
          cwd: s.cwd,
          mcpServers: launch.mcpServers,
          ...(launch.systemPromptAppend ? { systemPromptAppend: launch.systemPromptAppend } : {}),
          ...(launch.eagerMcpServers ? { eagerMcpServers: launch.eagerMcpServers } : {}),
          ...(launch.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
        })
        candidateId = res?.sessionId ? String(res.sessionId) : undefined
        checkCurrent()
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
          console.warn(`[opencode-antigravity-acp] ${leaseConflictWarning}`)
          continue
        }
        candidateLeased = true

        // MCP proxy auth can change while agy attaches servers. Recreate the
        // zero-turn session once so its tools match the current catalog.
        if (
          !retriedLaunch &&
          s.contextSnapshot &&
          this.acpToolsSignatureForSession(s) !== launch.appliedSignature
        ) {
          retriedLaunch = true
          await discardCandidate()
          checkCurrent()
          launch = await this.prepareAcpSessionLaunch(s, proc, { swallowRelayStartError: true })
          checkCurrent()
          continue
        }

        const mode = s.mode
        const modeApplied = mode !== "default" && await this.applyLaunchMode(proc, candidateId, mode)
        checkCurrent()
        if (!s.deferHandoffStorage) await this.runStorageSet(s.sessionID, candidateId)
        checkCurrent()

        s.acpSessionId = candidateId
        s.lostAcpSessionId = undefined
        s.pendingPreambleSessionId = candidateId
        s.pendingFreshHandoff = true
        s.acpToolsSignature = launch.appliedSignature
        s.acpAttachedServerNames = [...launch.attachedServerNames]
        this.installFreshContextBaseline(s, launch, candidateId, { freshSession: true })
        s.acpSessionHasDispatchedPrompt = false
        s.lastModelId = undefined
        s.lastModeApplied = modeApplied ? mode : undefined
        s.contextUsage = undefined
        s.lastContextNotifyAt = undefined
        s.lastError = leaseConflictWarning ?? null
        if (!s.deferHandoffStorage) await this.persistContextSyncState(s, candidateId)
        return true
      }
    } catch (err) {
      if (candidateId) await discardCandidate()
      checkCurrent()
      if (s.acpSessionId) throw err
      s.acpToolsSignature = undefined
      s.acpAttachedServerNames = undefined
      this.clearContextSyncState(s)
      s.acpSessionHasDispatchedPrompt = undefined
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      // Once an ID was contended, only a successfully leased replacement can
      // recover this refresh. Do not fall back to resuming a stored ID.
      if (leaseConflictWarning || isAcpSessionNotFound(err)) throw err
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
        // `agy acp` caches `tools/list` per acpSessionId: if the live snapshot
        // now serves a different tool set than the session was created with
        // (warmed empty list, or mid-session tool/agent/MCP change), refresh the
        // ACP session on the SAME proc (no extra spawn) with the correct tools.
        // freshSession=true arms the plain-text handoff so history is preserved.
        const currentToolSignature = this.acpToolsSignatureForSession(s)
        const toolSurfaceDrift =
          s.acpToolsSignature !== undefined &&
          s.acpToolsSignature !== currentToolSignature
        if (
          (s.lostAcpSessionId === s.acpSessionId && !s.settlingPrompt) ||
          (toolSurfaceDrift && !this.canSoftAcceptAcpToolDrift(s)) ||
          this.needsWarmZeroTurnApiRefresh(s)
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
    // Boxed so the adoption below survives analysis: assignments made inside
    // the start closure are invisible to outer control-flow narrowing, which
    // would otherwise shrink a plain `let` to its `undefined` initializer.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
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
      const preResolvedMcps = this.resolveEffectivePassthroughMcps(s.cwd)
      this.ensureFreshDescriptors(s, preResolvedMcps)
      const preMountOc = this.shouldMountOcRelay(s)
      if (preMountOc || this.hasActiveHttpPassthrough(preResolvedMcps)) {
        await this.mcpRelay.start()
        if (this.disposed) throw new PluginDisposedError()
      }
      if (this.disposed) throw new PluginDisposedError()
      const extraDirs = await this.resolveSessionExtraDirs(s.cwd)
      const extraDirsKey = extraDirs.join("\0")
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
            this.recordProcAvailableCompact(created, sid, update)
            if (s.proc === created && s.acpSessionId === sid) this.handleAcpUpdate(s, update)
          },
          onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
          onElicitation: (params) => this.handleElicitation(s, params),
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
        spare.extraDirsKey === extraDirsKey &&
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
          await proc.initialize()
          if (this.disposed) throw new PluginDisposedError()
          // Explicit ACP auth: gemini-api-key when GEMINI_API_KEY is set,
          // else ANTIGRAVITY_ACP_AUTH_METHOD override, else oauth-personal.
          // Benign already-authenticated errors are ignored so cached/env auth works.
          await this.authenticateProc(proc)
        }
        if (this.disposed) throw new PluginDisposedError()
        // Unbounded waits above (initialize/authenticate, possibly gated for a
        // long time): re-check before touching storage or the ACP session.
        throwIfStale()
        // Code Mode by default (or Pure ACP when host/OpenChamber custom tools
        // are present): attaches the single 'oc' MCP relay when needed, plus any
        // direct passthrough MCP servers selected by the active mode.
        let launch = await this.prepareAcpSessionLaunch(s, proc)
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
          this.procNeedsProcessPerSessionFallback(proc)
        ) {
          this.legacyHttpMcpFallback = true
          this.intentionallyDisposed.add(proc)
          this.activeProcs.delete(proc)
          if (s.proc === proc) s.proc = undefined
          try {
            await proc.dispose()
          } catch {}
          if (this.disposed) throw new PluginDisposedError()
          throwIfStale()
          proc = createSessionProc(true)
          procUsedProcessPerSession = true
          this.activeProcs.add(proc)
          await proc.initialize()
          if (this.disposed) throw new PluginDisposedError()
          await this.authenticateProc(proc)
          if (this.disposed) throw new PluginDisposedError()
          throwIfStale()
          launch = await this.prepareAcpSessionLaunch(s, proc)
          if (this.disposed) throw new PluginDisposedError()
          throwIfStale()
        }
        let appliedSignature = launch.appliedSignature

        await s.lostStorageCleanup
        s.lostStorageCleanup = undefined
        throwIfStale()
        let storedId = s.acpSessionId ?? (await this.runStorageGet(s.sessionID))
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
        let resumedMode: { mode: AcpMode; applied: boolean } | undefined
        let leaseConflictWarning: string | undefined
        if (storedId && storedId !== s.lostAcpSessionId) {
          const lease = this.sessionLease.tryAcquire(storedId, s.sessionID)
          if (!lease.acquired) {
            leaseConflictWarning = `Another OpenCode process (PID ${lease.ownerPid}) already owns ACP session ${storedId}; starting an isolated ACP session with plain-text handoff to prevent trajectory corruption.`
            console.warn(`[opencode-antigravity-acp] ${leaseConflictWarning}`)
            s.lastError = leaseConflictWarning
            s.pendingFreshHandoff = true
          } else {
            leasedAcpSessionId = storedId
            try {
              res = await proc.resumeSession({
                sessionId: storedId,
                cwd: s.cwd,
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
                resumedMode = { mode, applied: await this.applyLaunchMode(proc, storedId, mode) }
              }
            } catch (err) {
              if (err instanceof StaleAcpStartError || err instanceof PluginDisposedError) throw err
              if (isAcpSessionNotFound(err)) {
                throwIfStale()
                if (this.disposed) throw new PluginDisposedError()
                s.deferHandoffStorage = true
                s.lostAcpSessionId = storedId
                await this.runStorageRemove(s.sessionID)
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
          proc.supportsSessionFork?.()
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
              if (candidateId && source.isCurrent() && this.acpToolsSignatureForSession(s) === appliedSignature) {
                const mode = s.mode
                await this.applyLaunchMode(proc, candidateId, mode, true)
                throwIfStale()
                if (this.disposed) throw new PluginDisposedError()
                if (source.isCurrent() && s.mode === mode &&
                  this.acpToolsSignatureForSession(s) === appliedSignature) {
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
            if (context?.some((message) => message.type === "user" || message.type === "assistant")) {
              s.deferHandoffStorage = true
            }
          }
          freshSession = true
          if (this.acpToolsSignatureForSession(s) !== appliedSignature) {
            launch = await this.prepareAcpSessionLaunch(s, proc)
            if (this.disposed) throw new PluginDisposedError()
            throwIfStale()
            appliedSignature = launch.appliedSignature
          }
          res = await proc.newSession({
            cwd: s.cwd,
            mcpServers: launch.mcpServers,
            ...(launch.systemPromptAppend
              ? { systemPromptAppend: launch.systemPromptAppend }
              : {}),
            ...(launch.eagerMcpServers ? { eagerMcpServers: launch.eagerMcpServers } : {}),
            ...(launch.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
          })
          this.capturePlanTier(res)
          if (res?.sessionId) {
            const newId = String(res.sessionId)
            this.sessionLease.tryAcquire(newId, s.sessionID)
            leasedAcpSessionId = newId
          }
          if (this.disposed) throw new PluginDisposedError()
          throwIfStale()
          // If a remote HTTP MCP proxy tripped 401 (OAuth required) while `agy`
          // connected `mcpServers` during `session/new`, immediately re-create
          // this brand-new (0-turn) session once on the same proc so Turn 1
          // sees the restored Code Mode catalog and `oc` relay tools right away.
          if (
            res?.sessionId &&
            !proc.isClosed &&
            s.contextSnapshot &&
            this.acpToolsSignatureForSession(s) !== appliedSignature
          ) {
            const staleNewId = String(res.sessionId)
            await proc.closeSession(staleNewId).catch(() => {})
            if (leasedAcpSessionId) {
              this.sessionLease.release(leasedAcpSessionId)
              leasedAcpSessionId = undefined
            }
            launch = await this.prepareAcpSessionLaunch(s, proc)
            if (this.disposed) throw new PluginDisposedError()
            throwIfStale()
            appliedSignature = launch.appliedSignature
            res = await proc.newSession({
              cwd: s.cwd,
              mcpServers: launch.mcpServers,
              ...(launch.systemPromptAppend
                ? { systemPromptAppend: launch.systemPromptAppend }
                : {}),
              ...(launch.eagerMcpServers ? { eagerMcpServers: launch.eagerMcpServers } : {}),
              ...(launch.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
            })
            this.capturePlanTier(res)
            if (res?.sessionId) {
              const retryId = String(res.sessionId)
              this.sessionLease.tryAcquire(retryId, s.sessionID)
              leasedAcpSessionId = retryId
            }
          }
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
          : await this.readPersistedContextSyncState(s.sessionID)
        if (this.disposed) throw new PluginDisposedError()
        // Mode flipped (or session reset) while this start was in flight:
        // let the catch block dispose the stale proc without installing it.
        throwIfStale()
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          // Lost a concurrent-start race after the entry check (defense in
          // depth — the join loop above normally prevents this): dispose our
          // just-created proc and adopt the winner instead of orphaning it.
          disposedByBridge = true
          this.activeProcs.delete(proc)
          await proc.dispose()
          this.releaseSessionLease(leasedAcpSessionId)
          adoption.winner = { proc: s.proc, acpSessionId: s.acpSessionId }
          return
        }
        const mode = s.mode
        const modeApplied = resumedMode?.mode === mode
          ? resumedMode.applied
          : forkMode === mode || ((forked || mode !== "default") &&
            await this.applyLaunchMode(proc, String(res.sessionId), mode, forked))
        if (this.disposed) throw new PluginDisposedError()
        throwIfStale()
        const prevAcpSid = s.acpSessionId
        const resumedExisting = !freshSession && !forked
        const previousBaselineCatalog = s.baselineCodeModeCatalog
        const previousDeliveredCatalog = s.deliveredCodeModeCatalog
        const previousBaselineApi = s.baselineApiHashes
        const previousDeliveredApi = s.deliveredApiHashes
        const previousDeliveredApiFromLiveList = s.deliveredApiFromLiveList
        const previousDeliveredApiVersion = s.deliveredApiInstructionsVersion
        const previousPendingLegacy = s.pendingLegacyContextRebaseline === true
        const previousPendingPostCompactionReminder = s.pendingPostCompactionApiReminder === true
        const previousAdoptUnrecordedCatalog = s.adoptUnrecordedCatalogBaseline
        const previousAdoptUnrecordedApi = s.adoptUnrecordedApiBaseline
        const previousCheckpointIdx = s.lastCheckpointStepIdx
        s.proc = proc
        s.acpSessionId = String(res.sessionId)
        s.lostAcpSessionId = undefined
        if (forked || freshSession || (prevAcpSid && prevAcpSid !== s.acpSessionId)) {
          s.completedAcpTurn = undefined
          s.contextUsage = undefined
          s.lastContextNotifyAt = undefined
        }
        if (prevAcpSid && prevAcpSid !== s.acpSessionId) {
          this.releaseSessionLease(prevAcpSid, s)
        }
        s.pendingPreambleSessionId =
          freshSession || forked || deliveredPreambleId !== s.acpSessionId ? s.acpSessionId : undefined
        s.acpToolsSignature = appliedSignature
        s.acpAttachedServerNames = [...launch.attachedServerNames]
        // Set dispatch state before restoring context sync so checkpoint
        // advancement on a cold-resumed legacy session properly activates
        // `pendingLegacyContextRebaseline`.
        s.acpSessionHasDispatchedPrompt = !freshSession
        // On resume, `agy` keeps the persisted `S0` `systemPrompt.append` from
        // `session/new` across both `/compact` and `session/resume`. Restore
        // both `S0` (`baseline*`) and `D_cur` (`delivered*`) so normal turns
        // send only `diff(D_cur, Live)` and post-compaction turns send only
        // `diff(S0, Live)` — without false drift when resuming before a
        // `context` hook has delivered `contextSnapshot`.
        let shouldPersistContextSync = false
        if (resumedExisting && prevAcpSid !== undefined && prevAcpSid === s.acpSessionId) {
          s.baselineCodeModeCatalog = previousBaselineCatalog
          s.deliveredCodeModeCatalog = previousDeliveredCatalog
          s.baselineApiHashes = previousBaselineApi
          s.deliveredApiHashes = previousDeliveredApi
          s.deliveredApiFromLiveList = previousDeliveredApiFromLiveList
          s.deliveredApiInstructionsVersion = previousDeliveredApiVersion
          s.pendingLegacyContextRebaseline = previousPendingLegacy
          s.pendingPostCompactionApiReminder = previousPendingPostCompactionReminder
          s.adoptUnrecordedCatalogBaseline = previousAdoptUnrecordedCatalog
          s.adoptUnrecordedApiBaseline = previousAdoptUnrecordedApi
          s.lastCheckpointStepIdx = previousCheckpointIdx
          if (this.syncCheckpointAdvancement(s, s.acpSessionId)) {
            shouldPersistContextSync = true
          }
          if (s.codeModeEnabled && s.systemPromptAppendSupported) {
            const liveListEndpoint = this.hasLiveApiInstructionsEndpoint()
            const shouldRetryLiveList = liveListEndpoint && !launch.appliedApiFromLiveList
            const canCompareApi =
              launch.appliedApiFromLiveList || (!liveListEndpoint && s.contextSnapshot !== undefined)
            if (
              (shouldRetryLiveList ||
                (canCompareApi &&
                  !apiInstructionHashesEqual(
                    previousDeliveredApi,
                    hashApiInstructionEntries(launch.appliedApiInstructions),
                  ))) &&
              s.apiInstructionsVersion <= previousDeliveredApiVersion
            ) {
              s.apiInstructionsVersion = previousDeliveredApiVersion + 1
            }
          }
        } else if (resumedExisting) {
          const persisted =
            persistedContextSync?.acpSessionId === s.acpSessionId ? persistedContextSync : undefined
          if (persisted) {
            s.baselineApiHashes = persisted.baselineApiHashes
            s.baselineCodeModeCatalog = persisted.baselineCodeModeCatalog
            s.deliveredApiHashes = persisted.deliveredApiHashes
            s.deliveredCodeModeCatalog = persisted.deliveredCodeModeCatalog
            s.pendingLegacyContextRebaseline =
              previousPendingLegacy || persisted.pendingLegacyContextRebaseline === true
            s.pendingPostCompactionApiReminder =
              previousPendingPostCompactionReminder ||
              persisted.pendingPostCompactionApiReminder === true
            s.adoptUnrecordedCatalogBaseline = undefined
            s.adoptUnrecordedApiBaseline = undefined
            s.lastCheckpointStepIdx = persisted.lastCheckpointStepIdx
            s.deliveredApiFromLiveList = false
            s.deliveredApiInstructionsVersion = 0
            // Re-check live `entry.list` once on the next prompt to pick up
            // any per-key drift that happened while the plugin was unloaded.
            s.apiInstructionsVersion = Math.max(s.apiInstructionsVersion + 1, 1)
            if (this.syncCheckpointAdvancement(s, s.acpSessionId)) {
              shouldPersistContextSync = true
            }
          } else {
            // Legacy pre-v2 session without a recorded `S0` baseline: assume
            // `agy` already holds its original append and avoid re-sending a
            // full copy unless a compaction already marked legacy rebaseline.
            s.baselineApiHashes = undefined
            s.baselineCodeModeCatalog = undefined
            s.lastCheckpointStepIdx = this.safeReadCheckpointStepBaseline(s.acpSessionId)
            if (previousPendingLegacy) {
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
              const liveListEndpoint = this.hasLiveApiInstructionsEndpoint()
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
            shouldPersistContextSync = true
          }
        } else if (forked) {
          this.installForkedContextBaseline(s, launch, s.acpSessionId, forkSource)
          shouldPersistContextSync = true
        } else {
          this.installFreshContextBaseline(s, launch, s.acpSessionId, { freshSession })
          shouldPersistContextSync = true
        }
        s.lastModelId = undefined
        s.lastModeApplied = modeApplied ? mode : undefined
        if (forked || !freshSession || opts?.forkPrompt) {
          s.forkResolved = true
          s.forkPending = undefined
          s.pendingRevertFork = undefined
          s.revertForkBaseline = undefined
        }
        if (forked) {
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
          await this.runStorageSet(s.sessionID, s.acpSessionId)
          if (shouldPersistContextSync) {
            await this.persistContextSyncState(s, s.acpSessionId)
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
          s.proc = undefined
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
          s.systemPromptAppendSupported = undefined
          s.acpAttachedServerNames = undefined
          this.clearContextSyncState(s)
          s.acpSessionHasDispatchedPrompt = undefined
          s.nativeCompactSupported = undefined
          s.nativeUsageSupported = undefined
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
    // Adopted a concurrent winner that installed while we were in flight
    // (defense-in-depth; the join loop above normally prevents this).
    const winner = adoption.winner
    if (winner) {
      if (this.disposed) throw new PluginDisposedError()
      this.notifyChanged(s.sessionID)
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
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
    s.acpSessionId = undefined
    s.completedAcpTurn = undefined
    this.releaseSessionLease(exitedAcpSid, s)
    s.acpToolsSignature = undefined
    s.systemPromptAppendSupported = undefined
    s.acpAttachedServerNames = undefined
    this.clearContextSyncState(s, { preservePendingLegacy: true })
    s.acpSessionHasDispatchedPrompt = undefined
    s.nativeCompactSupported = undefined
    s.nativeUsageSupported = undefined
    s.lastModelId = undefined
    s.lastModeApplied = undefined
    s.settlingPrompt = undefined
    s.pendingFreshHandoff = undefined
    if (s.activeTurn) {
      const turn = s.activeTurn
      turn.aborted = true
      turn.finished = true
      turn.pendingSteerCancel = false
      turn.subagentWatcher?.dispose()
      turn.subagentWatcher = undefined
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

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    if (params.sessionId && params.sessionId !== s.acpSessionId) return { outcome: "cancelled" }
    const turn = s.activeTurn
    if (turn && isTurnClosing(turn)) {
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
    if (s.mode === "turbo" || (!autoReview?.escalated && this.isOcRelayToolCall(s, toolName, params.toolCall?.rawInput))) {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    const autoReviewNote = autoReview ? formatAcpAutoReviewNote(autoReview) : undefined
    const title = String(params.toolCall?.title ?? toolName)
    const resources: string[] = []
    if (Array.isArray(params.toolCall?.locations)) {
      for (const loc of params.toolCall.locations) {
        if (loc?.path) resources.push(loc.path)
      }
    }
    if (resources.length === 0) resources.push(title)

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

    try {
      const outcome = await Promise.race([
        (s.runInLocation ?? Effect.runPromise)(
          this.ctx.permission.assert({
            sessionID: s.sessionID as any,
            agent: (s.contextSnapshot?.agent ?? "build") as any,
            action: `antigravity.${params.toolCall?.kind ?? toolName}`,
            resources,
            metadata: {
              tool: toolName,
              title,
              rawInput: params.toolCall?.rawInput,
              ...(autoReview && {
                autoReview: autoReview.raw,
                ...(autoReview.trigger ? { autoReviewTrigger: autoReview.trigger } : {}),
                ...(autoReview.reason ? { autoReviewReason: autoReview.reason } : {}),
                ...(autoReview.decision ? { autoReviewDecision: autoReview.decision } : {}),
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
      if (outcome === "cancelled") {
        return { outcome: "cancelled" }
      }
      if (outcome === "allowed") {
        return allowOpt
          ? { outcome: "selected", optionId: allowOpt.optionId }
          : { outcome: "cancelled" }
      }
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" }
    } finally {
      turn?.pendingPermissionCancels.delete(cancelWait)
    }
  }

  private async handleElicitation(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    if (params.sessionId && params.sessionId !== s.acpSessionId) return { action: "cancel" }
    if (s.activeTurn) s.activeTurn.promptActivity = true
    let bridged
    try {
      bridged = elicitationToQuestions(params)
    } catch (err) {
      this.diag(s, "question bridge: failed to translate elicitation", err)
      return { action: "cancel" }
    }
    if (!bridged) {
      this.diag(s, "question bridge: declined unsupported elicitation form", undefined, {
        mode: params.mode,
      })
      return { action: "decline" }
    }
    const turn = s.activeTurn
    if (!turn || isTurnClosing(turn)) return { action: "cancel" }
    const native = this.supportsSessionForms() && s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]
      ? await this.askSessionForm(s, turn, bridged.fields)
      : null
    if (s.activeTurn !== turn || isTurnClosing(turn)) return { action: "cancel" }
    // Only an unavailable form API or a failed creation can fall back. A
    // dismissal or permission denial is final and must never prompt twice.
    const answers = native === null
      ? await this.askOpenCodeQuestions(s, bridged.questions, params.toolCallId)
      : native && formAnswers(bridged.fields, native)
    if (!answers) {
      this.diag(s, "question bridge: question cancelled or unavailable")
      return { action: "cancel" }
    }
    const content = bridged.respond(answers)
    if (!content) {
      this.diag(s, "question bridge: no answers, cancelling elicitation")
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
          metadata: { tool: OPENCODE_QUESTION_TOOL },
        }), { signal: controller.signal })
      } catch {
        return undefined
      }
      if (controller.signal.aborted) return undefined
      try {
        await run(form.create({
          id: formID, sessionID, title: "Questions", metadata: { kind: "question" }, fields,
        }))
      } catch {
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
      turn.pendingPermissionCancels.delete(cancel)
      if (turn.pendingSteerCancel && !hasBlockingNativeTools(turn)) {
        // Elicitation can precede tool_call. Let the ACP reply go out first.
        setImmediate(() => {
          if (s.activeTurn === turn && !turn.pendingMcpCalls.size) this.maybeTriggerDeferredSteer(s, turn)
        })
      }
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
      console.warn(
        `[antigravity-acp:${s.sessionID}] ${message}${detail ? ` (${detail})` : ""}`,
        meta ?? "",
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
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        emittedToOpenCode: false,
        resolved: false,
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
    if (!s || !turn || turn.promptSettled || isTurnClosing(turn)) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }
    turn.promptActivity = true

    const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((resolve) => {
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)

      const onAbort = () => {
        if (!entry.resolved) {
          entry.resolved = true
          entry.abortCleanup = undefined
          turn.pendingMcpCalls.delete(toolCallId)
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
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
      for (const [id, call] of turn.pendingMcpCalls) {
        if (call.emittedToOpenCode) continue
        turn.pendingMcpCalls.delete(id)
        this.failPendingMcpCall(call, "Turn ended before OpenCode tool dispatch.")
      }
      return
    }
    if (!turn.controller) return
    const unsent = [...turn.pendingMcpCalls.values()].filter(
      (c) => !c.emittedToOpenCode && (!turn.promptSettled || c.userQuestion),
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
      let awaitingCommand = false
      for (const [id, name] of turn.activeNativeTools) {
        if ((name !== "bash" && name !== "acp_run_command") || turn.backgroundCommands?.has(id)) continue
        this.observeToolStep(s, turn, id)
        if (!turn.backgroundCommands?.has(id)) awaitingCommand = true
      }
      if (hasBlockingNativeTools(turn)) {
        if (awaitingCommand && !turn.flushTimer) this.scheduleFlushToolCalls(s, turn, 1_000)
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
      turn.toolContexts?.get(id) ?? this.observeToolStep(s, turn, id),
    )
    const sharedContext = relayContexts.length === unsent.length &&
      !unsent.some((call) => call.userQuestion) &&
      relayContexts.every((ctx) => ctx?.generationIndex === relayContexts[0]?.generationIndex)
      ? relayContexts[0] : undefined
    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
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
      usage: this.consumeIntermediateStepUsage(s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    if (turn.finished || turn.aborted || turn.steered) {
      turn.subagentWatcher?.dispose()
      turn.subagentWatcher = undefined
    } else {
      turn.subagentWatcher?.pause()
    }
    const ctrl = turn.controller
    turn.controller = undefined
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
        if (abortSignal) {
          const onAbort = () => {
            if (turn.controller === stepController) {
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
        this.watchSubagents(s, turn)
      },
      cancel: () => {
        if (turn.controller === stepController) {
          void this.handleInterrupt(s.sessionID, "Stream cancelled")
        }
      },
    })
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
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
    turn.textStreamState = undefined
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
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
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    this.closeOpenTextBlock(turn)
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
      const names = this.extractAvailableCommandNames(update)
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
          s.lastModeApplied = parsed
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
      this.handleUsageUpdate(s, update)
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
    if (turn.abortedOnApiError || turn.steered) return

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
        turn.abortedOnApiError = true
        if (isGlobalBreakerError(apiErrorText)) {
          // Fatal/auth-level: trip the global breaker and tear the session down.
          const rec = this.tripCircuitBreaker(apiErrorText, "global")
          s.lastError = rec.reason
          void this.runStorageRemove(s.sessionID)

          const proc = s.proc
          const sid = s.acpSessionId
          s.proc = undefined
          s.acpSessionId = undefined
          this.clearContextSyncState(s)
          s.acpSessionHasDispatchedPrompt = undefined
          s.lastModelId = undefined
          s.lastModeApplied = undefined
          s.settlingPrompt = undefined
          if (proc) {
            this.intentionallyDisposed.add(proc)
            this.activeProcs.delete(proc)
            if (!proc.isClosed) {
              if (sid) proc.notifyCancel(sid)
              proc.killImmediate()
            }
          }
          this.releaseSessionLease(sid, s)

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${apiErrorText}`,
            "api_error_halted",
            false,
            API_ERROR_TOOL_FALLBACK,
          )
        } else {
          // Model-pool quota: trip only this model's bucket and keep the live
          // session intact (proc, acpSessionId, and storage all preserved) so
          // switching to a healthy model in another pool resumes seamlessly.
          const bucket = quotaBucketForModel(s.lastModelId ?? "")
          const rec = this.tripCircuitBreaker(apiErrorText, bucket)
          s.lastError = rec.reason
          if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            s.proc.notifyCancel(s.acpSessionId)
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${apiErrorText}`,
            "quota_cooldown",
            false,
            API_ERROR_TOOL_FALLBACK,
          )
        }
        this.notifyChanged(s.sessionID)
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

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        turn.textStreamState = createStreamTextState()
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      turn.textStreamState ??= createStreamTextState()
      advanceStreamTextState(turn.textStreamState, emittedText)
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: emittedText,
      })
      this.scheduleIdleTextFlush(s, turn)
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "")
      if (!callId) return

      const status = String(update.status ?? "")
      if (turn.relayedUpdateIds.has(callId)) {
        if (turn.activeRelayedTools.has(callId) && isTerminalToolStatus(status)) {
          turn.activeRelayedTools.delete(callId)
          turn.toolContexts?.delete(callId)
          this.onRelayedToolsChanged(s, turn)
        }
        return
      }

      // OpenCode requires the result to use the name emitted on the call.
      let displayName = turn.activeNativeTools.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        const contextUsage = kind === "tool_call" ? this.observeToolStep(s, turn, callId) : undefined
        // Relayed MCP calls already have their own OpenCode tool parts.
        if (this.isOcRelayToolCall(s, name, update.rawInput ?? update.args)) {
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
        turn.activeNativeTools.set(callId, displayName)
        turn.nativeToolCallCount += 1
        logNativeTool(name, update.kind, rawInput, displayName)
        const jsonInput = JSON.stringify(
          toolName === "bash" && typeof update.title === "string" && update.title.trim()
            ? { description: update.title, ...(input as Record<string, unknown>) }
            : input,
        )
        ;(turn.nativeToolText ??= new Map()).set(callId, `${name}\n${update.title ?? ""}\n${JSON.stringify(rawInput)}`)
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
      }

      if (isTerminalToolStatus(status)) {
        if (turn.openTextId) {
          this.closeOpenTextBlock(turn)
        }
        // A fast tool_call notification can beat SQLite commit. Retry once
        // on its result; never attach the latest unrelated model invocation.
        const contextUsage = turn.toolContexts?.get(callId) ??
          (kind === "tool_call_update" ? this.observeToolStep(s, turn, callId) : undefined)
        turn.toolContexts?.delete(callId)
        turn.activeNativeTools.delete(callId)
        turn.backgroundCommands?.delete(callId)
        if (turn.activeNativeTools.size === 0) {
          this.clearIdleTextFlushTimer(turn)
        }
        const isError = status !== "completed"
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

        // If a deferred steer-cancel was armed while tools were in flight,
        // trigger it now before flushing any newly queued MCP tool calls.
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

  private emitReasoningChunk(turn: ActiveTurn, text: string): void {
    this.closeOpenTextBlock(turn)
    if (!turn.openReasoningId) {
      turn.openReasoningId = `r_${++turn.partSeq}`
      this.emitPart(turn, {
        type: "reasoning-start",
        id: turn.openReasoningId,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    this.emitPart(turn, {
      type: "reasoning-delta",
      id: turn.openReasoningId,
      delta: text,
    })
  }

  private noteSubagentLaunch(s: BridgeSession, turn: ActiveTurn, roleHint?: string): void {
    const parentId = turn.acpSessionId
    if (!parentId || turn.aborted || turn.finished || turn.steered) return
    if (!turn.subagentWatcher) {
      turn.subagentWatcher = new AgySubagentProgressWatcher(parentId, {
        initialParentOffset: turn.parentTranscriptOffset ?? 0,
        canEmit: () =>
          Boolean(
            turn.controller &&
              s.activeTurn === turn &&
              !turn.aborted &&
              !turn.finished &&
              !turn.steered &&
              Date.now() >= (turn.subagentProgressAfter ?? 0),
          ),
        onProgress: (event) => {
          if (
            !turn.controller ||
            s.activeTurn !== turn ||
            turn.aborted ||
            turn.finished ||
            turn.steered
          ) {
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
    const turn = this.sessions.get(sessionID)?.activeTurn
    const call = turn?.pendingMcpCalls.get(callId)
    if (!call?.emittedToOpenCode || call.resolved || call.hostResult) return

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
  }

  private async snapshotDispatchedToolResultsFromContext(
    s: BridgeSession,
    turn: ActiveTurn,
    matched?: ReadonlyMap<string, McpCallToolResult>,
  ): Promise<void> {
    const missing = new Set([...turn.dispatchedCallIds].filter(
      (id) => !matched?.has(id) && !turn.pendingMcpCalls.get(id)?.hostResult,
    ))
    if (!missing.size) return
    const contextMessages = await this.readSessionContext(s.sessionID)
    if (s.activeTurn !== turn || !Array.isArray(contextMessages)) return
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

  private deliverToolResults(turn: ActiveTurn, results: ReadonlyMap<string, McpCallToolResult>): void {
    for (const id of turn.dispatchedCallIds) {
      const pending = turn.pendingMcpCalls.get(id)
      if (!pending) continue
      turn.pendingMcpCalls.delete(id)
      try { pending.abortCleanup?.() } catch {}
      pending.abortCleanup = undefined
      if (pending.resolved) continue
      pending.resolved = true
      if (pending.userQuestion && pending.nativeToolCallId) {
        turn.activeRelayedTools.add(pending.nativeToolCallId)
      }
      const result = results.get(id) ?? pending.hostResult
      pending.resolve(result
        ? { content: result.content, isError: result.isError }
        : {
            content: [{ type: "text", text: `Tool result missing for ${id}. Execution may have succeeded; verify the outcome before retrying.` }],
            isError: true,
          })
    }
    turn.dispatchedCallIds.clear()
  }

  private resolveContextWindowLimit(s: BridgeSession): number {
    const modelId = s.lastOpenCodeModelId ?? s.lastModelId
    const matched = modelId
      ? this.catalog.find(
          (m) =>
            m.id === modelId ||
            m.defaultAcpModelId === modelId ||
            m.variants.some((v) => v.acpModelId === modelId),
        )
      : undefined
    return modelId
      ? resolveModelLimits(matched ?? { id: modelId }, this.pluginConfig).context
      : this.pluginConfig.contextLimit ?? DEFAULT_CONTEXT_LIMIT
  }

  private handleUsageUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    const rawUsed =
      typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0
        ? Math.round(update.used)
        : undefined
    if (rawUsed === undefined) return
    const rawSize =
      typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0
        ? Math.round(update.size)
        : undefined
    // Ignore initial 0-token updates before any real usage has been observed.
    if (rawUsed === 0 && !s.contextUsage) return

    const size = rawSize ?? s.contextUsage?.size ?? this.resolveContextWindowLimit(s)
    if (s.activeTurn && rawUsed > 0) {
      s.activeTurn.lastUsageUpdate = { used: rawUsed, size }
    }

    const prev = s.contextUsage
    if (prev && prev.used === rawUsed && prev.size === size) {
      return
    }
    const now = Date.now()
    s.contextUsage = {
      used: rawUsed,
      size,
      source: "usage_update",
      updatedAt: now,
    }
    s.lastContextNotifyAt = now
    this.notifyChanged(s.sessionID)
  }

  private updateSessionContextFromGenMetadata(
    s: BridgeSession,
    usage: AcpPromptResult["usage"] | DecodedGenMetadataUsage | undefined,
    notify: boolean,
    generationIndex?: number,
  ): void {
    if (!usage) return
    const norm = buildUsage(usage)
    const inputTokens = norm.inputTokens.noCache ?? 0
    const cachedReadTokens = norm.inputTokens.cacheRead ?? 0
    const outputTokens = norm.outputTokens.total ?? 0
    const used = inputTokens + cachedReadTokens
    if (used <= 0) return

    const size = s.contextUsage?.size ?? this.resolveContextWindowLimit(s)
    const prev = s.contextUsage
    const changed =
      !prev ||
      prev.used !== used ||
      prev.size !== size ||
      prev.inputTokens !== inputTokens ||
      prev.cachedReadTokens !== cachedReadTokens ||
      prev.outputTokens !== outputTokens ||
      prev.generationIndex !== generationIndex ||
      prev.source !== "gen_metadata"
    const now = Date.now()
    s.contextUsage = {
      used,
      size,
      ...(generationIndex !== undefined ? { generationIndex } : {}),
      inputTokens,
      cachedReadTokens,
      outputTokens,
      source: "gen_metadata",
      updatedAt: now,
    }
    if (notify && changed) {
      s.lastContextNotifyAt = now
      this.notifyChanged(s.sessionID)
    }
  }

  private observeToolStep(s: BridgeSession, turn: ActiveTurn, callId: string): JSONObject | undefined {
    const acpSid = turn.acpSessionId ?? s.acpSessionId
    if (!acpSid) return
    try {
      const step = this.readToolStepFn(acpSid, callId)
      // A row may not have committed yet. The latest measurement can update
      // live state, but only a verified call→generation link belongs on a tool.
      const round = step?.generation ?? this.readLatestContextUsageFn?.(acpSid)
      if (step?.background && (!step.generation || step.generation.idx > (turn.usageDbBaselineMaxIdx ?? -1))) {
        ;(turn.backgroundCommands ??= new Set()).add(callId)
      }
      if (!round || round.idx <= (turn.usageDbBaselineMaxIdx ?? -1)) return
      const { idx, usage } = round
      const used = usage.inputTokens + usage.cachedReadTokens
      if (used <= 0) return
      if (idx > (turn.liveGenerationIndex ?? -1)) {
        turn.liveGenerationIndex = idx
        this.updateSessionContextFromGenMetadata(s, usage, true, idx)
      }
      if (step?.generation) {
        const context = { generationIndex: idx, used, inputTokens: usage.inputTokens, cachedReadTokens: usage.cachedReadTokens }
        ;(turn.toolContexts ??= new Map()).set(callId, context)
        return context
      }
    } catch {
      // Usage and task metadata are optional on older agy versions.
    }
  }

  /**
   * Emits incremental `gen_metadata` token usage on intermediate `finish=tool-calls`
   * relay steps using OpenCode / ClaudeAISDK semantics:
   * - `inputTokens` / `cachedReadTokens` reflect the latest internal LLM call in
   *   this slice (actual context-window occupancy, preventing false auto-compaction),
   * - `outputTokens` / `thoughtTokens` sum all generated tokens in this slice.
   */
  private consumeIntermediateStepUsage(s: BridgeSession, turn: ActiveTurn): LanguageModelV3Usage {
    const acpSid = turn.acpSessionId ?? s.acpSessionId
    const cursor = turn.usageDbCursorMaxIdx ?? turn.usageDbBaselineMaxIdx
    const stream = turn.streamedUsage
    let delta: AgyUsageDeltaWithCursor | undefined
    if (!stream?.relayed && acpSid && cursor !== undefined) {
      try {
        delta = this.readUsageDbDeltaWithCursorFn?.(acpSid, cursor)
      } catch {}
    }
    if (!delta || !hasPromptUsageMetrics(delta.usage)) {
      if (!stream?.pending) return buildUsage()
      // A late SQLite commit can contain the very same calls. Never replay it.
      stream.relayed = true
      const usage = buildUsage(stream.pending)
      stream.pending = undefined
      return turn.suppressContextOverflowUsage ? this.suppressInputOccupancy(usage) : usage
    }
    turn.streamedUsage = undefined
    turn.usageDbCursorMaxIdx = delta.maxIdx
    if (delta.maxIdx >= (turn.liveGenerationIndex ?? -1)) {
      turn.liveGenerationIndex = delta.maxIdx
      this.updateSessionContextFromGenMetadata(s, delta.usage, true, delta.maxIdx)
    }
    turn.consumedIntermediateUsage = sumPromptUsage(
      turn.consumedIntermediateUsage,
      delta.sumUsage ?? delta.usage,
    )
    // The host owns the window, buffer and background lead. Even a large
    // measurement is useful until the host actually replaces its history.
    const built = buildUsage(delta.usage)
    return turn.suppressContextOverflowUsage ? this.suppressInputOccupancy(built) : built
  }

  private resolveTurnUsage(s: BridgeSession, turn: ActiveTurn): LanguageModelV3Usage {
    const finishUsage = (raw?: AcpPromptResult["usage"]): LanguageModelV3Usage => {
      const built = buildUsage(raw)
      return turn.suppressContextOverflowUsage ? this.suppressInputOccupancy(built) : built
    }
    const acpSid = turn.acpSessionId ?? s.acpSessionId
    const cursor = turn.usageDbCursorMaxIdx ?? turn.usageDbBaselineMaxIdx
    if (turn.streamedUsage?.relayed) return finishUsage(turn.streamedUsage.pending)
    // Prefer SQLite `gen_metadata` first (even on normal `end_turn`) because
    // `agy acp`'s `session/prompt` response sums `inputTokens` and
    // `cachedReadTokens` across every internal native-tool step, which can
    // reach 1M-16M tokens and blow up OpenCode's context bar / auto-compaction.
    // SQLite `gen_metadata` gives exact latest-step input/cacheRead + cumulative
    // output/thought since `cursor`, matching OpenCode's ClaudeAISDK semantics.
    if (acpSid && cursor !== undefined) {
      let dbDelta: AcpPromptResult["usage"] | undefined
      try {
        dbDelta = this.readUsageDbDeltaFn(acpSid, cursor)
      } catch {
        dbDelta = undefined
      }
      if (hasPromptUsageMetrics(dbDelta)) {
        this.updateSessionContextFromGenMetadata(s, dbDelta, false)
        return finishUsage(dbDelta)
      }
    }

    if (turn.streamedUsage?.pending) return finishUsage(turn.streamedUsage.pending)
    const rpcUsage = turn.promptResult?.usage
    const consumed = turn.consumedIntermediateUsage
    if (rpcUsage && hasPromptUsageMetrics(rpcUsage) && (!consumed || (turn.promptSettled && turn.allPromptsHadUsage))) {
      let raw = consumed
        ? subtractPromptUsage(rpcUsage, consumed)
        : rpcUsage
      if (turn.nativeToolCallCount > 0 && turn.lastUsageUpdate && turn.lastUsageUpdate.used > 0) {
        raw = capInputUsageToContextOccupancy(raw, turn.lastUsageUpdate.used)
      }
      return finishUsage(raw)
    }
    return buildUsage()
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    turn.finished = true
    turn.pendingSteerCancel = false
    this.drainTurnPendingResources(turn, "Turn ended before OpenCode tool dispatch.")

    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)

    const stopReason = turn.promptResult?.stopReason
    let checkpoint: string | undefined
    if (stopReason === "end_turn" && !turn.sentHandoff && !turn.sawTrajectoryDesyncError &&
      !s.pendingDesyncReset && !s.lostAcpSessionId && s.proc &&
      turn.acpSessionId && s.acpSessionId === turn.acpSessionId &&
      turn.acpGeneration === s.startGeneration && s.activeTurn === turn) {
      checkpoint = randomUUID()
      s.completedAcpTurn = { proc: s.proc, acpSessionId: turn.acpSessionId, generation: s.startGeneration, checkpoint }
    }
    const forkPoint = checkpoint && turn.forkMessageId && turn.acpSessionId
      ? { sessionId: turn.acpSessionId, messageId: turn.forkMessageId } : undefined

    this.emitPart(turn, {
      type: "finish",
      finishReason: acpFinishReason(stopReason),
      usage: this.resolveTurnUsage(s, turn),
      // OpenCode stores finish provider metadata in the assistant's native data.
      providerMetadata: {
        [ACP_PROVIDER_ID]: { acp: true, ...(checkpoint ? { forkCheckpoint: checkpoint } : {}), ...(forkPoint ? { forkPoint } : {}) },
      },
    })

    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (s.pendingNativeCompact) {
      this.flushDeferredNativeCompact(s)
    }
    this.notifyChanged(s.sessionID)
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
  ): ReadableStream<LanguageModelV3StreamPart> {
    // Local harness statuses (cooldown blocks, restarts, missing CLI), not
    // turns that ran through `agy acp`. Tagged with a localStatus marker so
    // hasUnseenNonAcpAssistantHistory skips them: they are neither a completed
    // ACP handoff checkpoint nor a foreign model turn.
    const id = "t_1"
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        if (text) {
          controller.enqueue({ type: "text-start", id, ...localMeta })
          controller.enqueue({ type: "text-delta", id, delta: text })
          controller.enqueue({ type: "text-end", id, ...localMeta })
        }
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(),
          ...localMeta,
        })
        controller.close()
      },
    })
  }

  /**
   * Executes a transient `kind: "generate"` or sessionless request in a
   * dedicated, short-lived `agy acp` session without touching or mutating any
   * main session's `acpSessionId`, `activeTurn`, `contextSnapshot`, or storage.
   */
  private async runIsolatedGenerateStream(input: {
    readonly modelID: string
    readonly variant?: string
    readonly parentSessionID?: string
    readonly options: LanguageModelV3CallOptions
  }): Promise<{ readonly stream: ReadableStream<LanguageModelV3StreamPart> }> {
    const { modelID, variant, parentSessionID, options } = input
    options.abortSignal?.throwIfAborted()
    if (this.disposed || this.reloadDraining) {
      return {
        stream: this.createImmediateTextStream(
          "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
          "plugin_disposed",
        ),
      }
    }

    await this.loadPersistedCooldown()
    const activeCooldown = this.cooldownForModel(modelID)
    if (activeCooldown) {
      const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
      return {
        stream: this.createImmediateTextStream(
          `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`,
          "circuit_open",
        ),
      }
    }

    let cwd = parentSessionID ? this.sessions.get(parentSessionID)?.cwd : undefined
    if (!cwd && parentSessionID) {
      try {
        const info = await Effect.runPromise(
          this.ctx.session.get({ sessionID: parentSessionID as any }),
        )
        const dir = (info as any)?.location?.directory ?? (info as any)?.directory
        if (typeof dir === "string" && dir.trim().length > 0) {
          cwd = dir.trim()
        }
      } catch {}
    }
    cwd = cwd || this.defaultCwd

    const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length

    let streamController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    let openTextId: string | undefined
    let textStreamState: StreamTextState | undefined
    let openReasoningId: string | undefined
    let partSeq = 0
    let finished = false
    let abortedOnApiError = false
    let acpSessionId: string | undefined
    let streamedUsage: AcpPromptResult["usage"]

    const closeOpen = () => {
      if (!streamController) return
      if (openReasoningId) {
        try {
          streamController.enqueue({ type: "reasoning-end", id: openReasoningId })
        } catch {}
        openReasoningId = undefined
      }
      if (openTextId) {
        try {
          streamController.enqueue({ type: "text-end", id: openTextId })
        } catch {}
        openTextId = undefined
      }
      textStreamState = undefined
    }

    const proc = this.createProcFn({
      cwd,
      dangerouslySkipPermissions: false,
      sandbox: this.pluginConfig.sandbox,
      ...(this.pluginConfig.processPerSession ? { processPerSession: true } : {}),
      onUpdate: (sid, update) => {
        if (finished || !streamController) return
        if (update.sessionUpdate === "usage_update") {
          if (sid === acpSessionId) {
            const next = extractAcpTurnUsage(update)
            if (next && next.totalTokens > (streamedUsage?.totalTokens ?? 0)) streamedUsage = next
          }
          return
        }
        if (update.sessionUpdate === "agent_thought_chunk") {
          const content = update.content
          const text =
            content && !Array.isArray(content) && typeof (content as { readonly text?: unknown }).text === "string"
              ? ((content as { readonly text: string }).text)
              : ""
          if (!text) return
          if (openTextId) {
            try {
              streamController.enqueue({ type: "text-end", id: openTextId })
            } catch {}
            openTextId = undefined
            textStreamState = undefined
          }
          if (!openReasoningId) {
            openReasoningId = `r_${++partSeq}`
            try {
              streamController.enqueue({ type: "reasoning-start", id: openReasoningId })
            } catch {}
          }
          try {
            streamController.enqueue({ type: "reasoning-delta", id: openReasoningId, delta: text })
          } catch {}
          return
        }
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = update.content
          const text =
            content && !Array.isArray(content) && typeof (content as { readonly text?: unknown }).text === "string"
              ? ((content as { readonly text: string }).text)
              : ""
          if (!text) return
          const apiErrorText = extractUpstreamApiErrorChunk(text, textStreamState)
          if (apiErrorText) {
            abortedOnApiError = true
            finished = true
            const bucket = isGlobalBreakerError(apiErrorText) ? "global" : quotaBucketForModel(modelID)
            const rec = this.tripCircuitBreaker(apiErrorText, bucket)
            if (acpSessionId && !proc.isClosed) {
              try {
                proc.notifyCancel(acpSessionId)
              } catch {}
            }
            closeOpen()
            try {
              streamController.enqueue({
                type: "error",
                error: new Error(
                  `Antigravity ACP halted generate immediately after upstream error (${rec.reason}).`,
                ),
              })
            } catch {}
            try {
              streamController.close()
            } catch {}
            streamController = undefined
            if (!proc.isClosed && typeof (proc as any).killImmediate === "function") {
              try {
                proc.killImmediate()
              } catch {}
            }
            void runCleanup()
            return
          }
          if (openReasoningId) {
            try {
              streamController.enqueue({ type: "reasoning-end", id: openReasoningId })
            } catch {}
            openReasoningId = undefined
          }
          if (!openTextId) {
            openTextId = `t_${++partSeq}`
            textStreamState = createStreamTextState()
            try {
              streamController.enqueue({ type: "text-start", id: openTextId })
            } catch {}
          }
          textStreamState ??= createStreamTextState()
          advanceStreamTextState(textStreamState, text)
          try {
            streamController.enqueue({ type: "text-delta", id: openTextId, delta: text })
          } catch {}
        }
      },
      onPermissionRequest: async () => ({ outcome: "cancelled" }),
      onElicitation: async () => ({ action: "cancel" }),
    })
    this.activeProcs.add(proc)

    const cleanupProc = async () => {
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      const sidToClose = acpSessionId
      acpSessionId = undefined
      if (sidToClose && !proc.isClosed) {
        try {
          await proc.closeSession(sidToClose)
        } catch {}
      }
      if (!proc.isClosed) {
        try {
          await proc.dispose()
        } catch {}
      }
    }

    let cleanupOnce: Promise<void> | undefined
    const runCleanup = () => {
      cleanupOnce ??= cleanupProc()
      return cleanupOnce
    }

    let startupAborted = false
    const onStartupAbort = () => {
      startupAborted = true
      if (acpSessionId && !proc.isClosed) {
        try {
          proc.notifyCancel(acpSessionId)
        } catch {}
      }
      void runCleanup()
    }
    options.abortSignal?.addEventListener("abort", onStartupAbort, { once: true })

    let promptBlocks: AcpContentBlock[]
    try {
      await proc.initialize()
      if (this.disposed) throw new PluginDisposedError()
      options.abortSignal?.throwIfAborted()
      const mediaCapabilities = this.procPromptMediaCapabilities(proc)
      promptBlocks =
        nonSystemTurnCount > 1
          ? buildTextOnlyHandoffPromptBlocks(options.prompt, {
              maxChars: 16_000,
              mediaCapabilities,
            })
          : buildThinAcpPromptBlocks(options.prompt, { mediaCapabilities })
      await this.authenticateProc(proc)
      if (this.disposed) throw new PluginDisposedError()
      options.abortSignal?.throwIfAborted()

      const res = await proc.newSession({ cwd, mcpServers: [] })
      this.capturePlanTier(res)
      if (!res?.sessionId) {
        throw new Error("empty sessionId from isolated ACP generate session")
      }
      acpSessionId = String(res.sessionId)

      const target = resolveAcpModelTarget(this.catalog, modelID, variant)
      await this.applyAcpModelTarget(proc, acpSessionId, target)
      if (this.disposed) throw new PluginDisposedError()
      options.abortSignal?.throwIfAborted()
    } catch (err) {
      await runCleanup()
      if (startupAborted || options.abortSignal?.aborted) {
        throw options.abortSignal?.reason ?? (err instanceof Error ? err : new Error("Aborted"))
      }
      if (err instanceof PluginDisposedError || this.disposed) {
        return {
          stream: this.createImmediateTextStream(
            "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
            "plugin_disposed",
          ),
        }
      }
      if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          stream: this.createImmediateTextStream(msg, "agy_unavailable"),
        }
      }
      throw err
    } finally {
      options.abortSignal?.removeEventListener("abort", onStartupAbort)
    }

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        streamController = controller
        try {
          controller.enqueue({ type: "stream-start", warnings: [] })
        } catch {}

        const onAbort = () => {
          if (finished) return
          finished = true
          if (acpSessionId && !proc.isClosed) {
            void proc.cancel(acpSessionId).catch(() => {})
          }
          closeOpen()
          try {
            controller.enqueue({
              type: "error",
              error: options.abortSignal?.reason ?? new Error("Aborted"),
            })
          } catch {}
          try {
            controller.close()
          } catch {}
          streamController = undefined
          void runCleanup()
        }
        if (options.abortSignal?.aborted) {
          onAbort()
          return
        }
        options.abortSignal?.addEventListener("abort", onAbort, { once: true })

        const activeSid = acpSessionId!
        let isolatedUsageBaseline: number | undefined
        try {
          isolatedUsageBaseline = this.readUsageDbBaselineFn(activeSid)
        } catch {
          isolatedUsageBaseline = undefined
        }
        proc
          .prompt(activeSid, separateAdjacentTextBlocks(promptBlocks))
          .then((promptRes) => {
            if (finished) return
            finished = true
            closeOpen()
            if (abortedOnApiError) {
              try {
                controller.enqueue({
                  type: "error",
                  error: new Error("Antigravity ACP rate limit / quota error during generate."),
                })
              } catch {}
              try {
                controller.close()
              } catch {}
              return
            }
            let resolvedRawUsage = hasPromptUsageMetrics(promptRes?.usage)
              ? promptRes?.usage
              : undefined
            if (!resolvedRawUsage && isolatedUsageBaseline !== undefined) {
              try {
                const dbDelta = this.readUsageDbDeltaFn(activeSid, isolatedUsageBaseline)
                if (hasPromptUsageMetrics(dbDelta)) {
                  resolvedRawUsage = dbDelta
                }
              } catch {}
            }
            try {
              controller.enqueue({
                type: "finish",
                finishReason: acpFinishReason(promptRes?.stopReason),
                usage: buildUsage(resolvedRawUsage ?? streamedUsage),
                providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
              })
            } catch {}
            try {
              controller.close()
            } catch {}
          })
          .catch((err) => {
            if (finished) return
            finished = true
            const error = err instanceof Error ? err : new Error(String(err))
            if (API_ERROR_ABORT_PATTERN.test(error.message)) {
              const bucket = isGlobalBreakerError(error.message)
                ? "global"
                : quotaBucketForModel(modelID)
              this.tripCircuitBreaker(error.message, bucket)
            }
            closeOpen()
            try {
              controller.enqueue({ type: "error", error })
            } catch {}
            try {
              controller.close()
            } catch {}
          })
          .finally(() => {
            options.abortSignal?.removeEventListener("abort", onAbort)
            streamController = undefined
            void runCleanup()
          })
      },
      cancel: () => {
        if (!finished) {
          finished = true
          if (acpSessionId && !proc.isClosed) {
            void proc.cancel(acpSessionId).catch(() => {})
          }
        }
        streamController = undefined
        return runCleanup()
      },
    })

    return { stream }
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
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          }
        }
        const hdrs = options.headers ?? {}
        const rawSessionID = String(hdrs["x-opencode-session-id"] ?? "").trim()
        const requestKind = String(hdrs["x-opencode-request-kind"] ?? "").trim()
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        const isAuxiliaryRequest = requestKind.length > 0 && requestKind !== "primary"
        if (isAuxiliaryRequest || !rawSessionID) {
          return bridge.runIsolatedGenerateStream({
            modelID,
            variant,
            parentSessionID: rawSessionID || undefined,
            options,
          })
        }
        const sessionID = rawSessionID
        const s = bridge.getOrCreateSession(sessionID)
        // During a graceful reload drain, reject brand-new turns but allow the
        // continuation step of an already-active turn (e.g. after tool execution).
        if (bridge.reloadDraining) {
          const ongoing = s.activeTurn
          const isToolContinuation = Boolean(ongoing && ongoing.dispatchedCallIds.size > 0)
          if (!isToolContinuation) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
        }
        s.lastOpenCodeModelId = modelID

        // Check if this is an OpenCode tool-result continuation step for an active ACP turn
        let continuingSteerSameSession = false
        const existingTurn = s.activeTurn
        const checkpointFps = extractCompactionCheckpointFingerprints(options.prompt)
        if (existingTurn && existingTurn.dispatchedCallIds.size > 0) {
          const matchedResults = extractToolResultsFromPrompt(
            options.prompt,
            existingTurn.dispatchedCallIds,
          )
          // A cached checkpoint can be adopted between relay steps without
          // another hook call. Consume it here, before the continuation returns.
          if (s.unobservedCompactionSummaryFp && checkpointFps.includes(s.unobservedCompactionSummaryFp)) {
            bridge.deferNativeCompact(s, existingTurn)
          }
          const flattened = checkpointFps.length > 0 && matchedResults.size === 0
          if (checkpointFps.length && matchedResults.size < existingTurn.dispatchedCallIds.size) {
            await bridge.snapshotDispatchedToolResultsFromContext(s, existingTurn, matchedResults)
            options.abortSignal?.throwIfAborted()
            if (s.activeTurn !== existingTurn || isTurnClosing(existingTurn)) {
              throw new StaleAcpStartError()
            }
          }
          if (matchedResults.size > 0 || flattened) {
            const hasTrailingUser = flattened
              ? !isCompactionCheckpointOnlyPrompt(options.prompt)
              : hasTrailingUserMessageAfterToolResults(
                  options.prompt,
                  existingTurn.dispatchedCallIds,
                )
            if (!hasTrailingUser) {
              const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
                while (existingTurn.bufferedParts.length > 0) {
                  controller.enqueue(existingTurn.bufferedParts.shift()!)
                }

                bridge.deliverToolResults(existingTurn, matchedResults)

                if (existingTurn.promptSettled) {
                  if (existingTurn.promptError) {
                    existingTurn.finished = true
                    bridge.finishControllerWithError(existingTurn, existingTurn.promptError)
                    s.activeTurn = undefined
                  } else {
                    bridge.finalizeTurnStop(s, existingTurn)
                  }
                } else if (!existingTurn.flushTimer && existingTurn.pendingMcpCalls.size > 0) {
                  bridge.scheduleFlushToolCalls(s, existingTurn)
                }
              })
              return { stream }
            }

            // Code Mode / ask_question trailing user steer message present:
            // 1. Resolve all matched MCP/question calls cleanly with their unmodified results.
            // 2. Wait for agy's terminal tool_call_update(completed) (bounded fallback).
            // 3. Cancel the in-flight prompt, clear activeTurn, and fall through to
            //    the normal session/prompt path (which awaits s.settlingPrompt) so
            //    the trailing user steer message is sent on the SAME live acpSessionId.
            existingTurn.handingOffSteer = true
            existingTurn.pendingSteerCancel = false
            if (existingTurn.flushTimer) {
              clearTimeout(existingTurn.flushTimer)
              existingTurn.flushTimer = undefined
            }

            bridge.deliverToolResults(existingTurn, matchedResults)

            if (!existingTurn.promptSettled && existingTurn.activeRelayedTools.size > 0) {
              await bridge.waitForRelayedToolsDrain(existingTurn)
            }

            existingTurn.steered = true
            bridge.drainTurnPendingResources(existingTurn, "Turn steered by user.")

            if (!existingTurn.promptSettled && s.proc && !s.proc.isClosed && s.acpSessionId) {
              try {
                await s.proc.cancel(s.acpSessionId)
              } catch {}
            }
            if (s.activeTurn === existingTurn) {
              existingTurn.subagentWatcher?.dispose()
              existingTurn.subagentWatcher = undefined
              s.activeTurn = undefined
            }
            bridge.notifyChanged(sessionID)
            continuingSteerSameSession = true
            options.abortSignal?.throwIfAborted()
          } else {
            // Mismatched turn (user interrupted & sent new prompt): tear down stale activeTurn
            await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
          }
        } else if (existingTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        }

        if (isSyntheticRestartAfterError(options.prompt)) {
          return {
            stream: bridge.createImmediateTextStream(
              "Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.",
              "restart_skipped",
            ),
          }
        }

        // Own the inbox window per request, not per proc: warmups and idle
        // sessions must never arm a steer for the next foreground request.
        const startupSteers = new Set<string>()
        s.startupSteers = startupSteers
        s.foregroundCount = (s.foregroundCount ?? 0) + 1
        try {
        await bridge.loadPersistedCooldown()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const activeCooldown = bridge.cooldownForModel(modelID)
        if (activeCooldown) {
          const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
          return {
            stream: bridge.createImmediateTextStream(
              `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`,
              "circuit_open",
            ),
          }
        }

        // A real turn is starting on this session: it is no longer an idle
        // warmed session, so drop it from the LRU pool (eviction only bounds
        // sessions that never ran a turn).
        bridge.untrackWarmedIdle(sessionID)

        s.completedAcpTurn = undefined
        // A quota-cancelled prompt resolves asynchronously server-side; don't
        // fire a new prompt on the same live proc until the previous one has
        // settled. `s.settlingPrompt` stays installed as the shared recovery
        // barrier until the cancelled prompt settles OR the wedged proc is
        // replaced (including storage cleanup) — it is never cleared before
        // awaiting, so concurrent follow-ups all join the same barrier instead
        // of racing past it. Bounded wait — a wedged proc is torn down instead.
        // The wait is tied to the exact proc + startGeneration that owned the
        // prompt: only that owner is disposed, and only if still current.
        const settling = s.settlingPrompt
        const settlingProc = s.proc
        const settlingGeneration = s.startGeneration
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            if (
              settlingProc &&
              !settlingProc.isClosed &&
              s.proc === settlingProc &&
              s.startGeneration === settlingGeneration &&
              s.settlingPrompt === settling
            ) {
              const wedgedAcpSid = s.acpSessionId
              bridge.intentionallyDisposed.add(settlingProc)
              bridge.activeProcs.delete(settlingProc)
              s.proc = undefined
              s.acpSessionId = undefined
              bridge.clearContextSyncState(s)
              s.acpSessionHasDispatchedPrompt = undefined
              // Drop cached model/mode targets so the replacement proc below
              // is (re)configured instead of inheriting the wedged state.
              s.lastModelId = undefined
              s.lastModeApplied = undefined
              s.lastError =
                "Previous Antigravity prompt did not settle in time; started a fresh session."
              // Await the removal so the replacement session below never
              // resumes the wedged id, even if storage is slow.
              await bridge.runStorageRemove(sessionID)
              try {
                await settlingProc.dispose()
              } catch {}
              bridge.releaseSessionLease(wedgedAcpSid, s)
              // Replaced (including storage cleanup): release the barrier.
              if (s.settlingPrompt === settling) s.settlingPrompt = undefined
            }
          }
          // Settled path: the tracked prompt clears `s.settlingPrompt` itself
          // on settle; the barrier stays until it does, so a concurrent
          // follow-up still joins it rather than racing past.
        }

        // Wait for any in-flight native `/compact` or `/usage` command so the
        // follow-up prompt never races on the same `acpSessionId`.
        if (s.compactingPromise || s.nativeUsagePromise) {
          await bridge.waitForCompactingBarrier(s, options.abortSignal)
        }
        options.abortSignal?.throwIfAborted()

        // The settling prompt may have tripped a pool breaker while we waited:
        // recheck AFTER the barrier (and before ensureAcpSession) so the
        // follow-up is blocked for that pool while unrelated pools proceed.
        {
          const postSettleCooldown = bridge.cooldownForModel(modelID)
          if (postSettleCooldown) {
            const secs = Math.ceil((postSettleCooldown.until - Date.now()) / 1000)
            return {
              stream: bridge.createImmediateTextStream(
                `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${postSettleCooldown.reason}) to protect your account from retry loops.`,
                "circuit_open",
              ),
            }
          }
        }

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
        const needsCompactHandoff = s.pendingCompactHandoff === true
        if (needsCompactHandoff) {
          s.pendingCompactHandoff = false
        }
        let needsHandoff =
          needsDesyncReset ||
          needsCompactHandoff ||
          (!continuingSteerSameSession && hasUnseenNonAcpAssistantHistory(options.prompt))
        if (!needsHandoff && !continuingSteerSameSession && checkpointFps.length > 0) {
          needsHandoff = (await bridge.hasUnseenNonAcpContextHistory(sessionID)) === true
          options.abortSignal?.throwIfAborted()
        }
        if (needsHandoff) {
          s.pendingNativeCompact = false
          await bridge.softResetForHandoff(sessionID)
          if (needsDesyncReset || needsCompactHandoff) {
            s.pendingFreshHandoff = true
          }
        } else if (s.deferHandoffStorage && s.pendingFreshHandoff &&
          s.acpSessionHasDispatchedPrompt && !s.lostAcpSessionId) {
          // A failed/cancelled handoff may have already changed the empty trajectory.
          await bridge.softResetForHandoff(sessionID)
          s.deferHandoffStorage = true
          s.pendingFreshHandoff = true
        }
        await bridge.resolveForegroundFork(s)
        options.abortSignal?.throwIfAborted()
        const firstForkTurn = s.forkPending

        let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
        try {
          ensured = await bridge.ensureAcpSession(s, { forkPrompt: options.prompt })
        } catch (err) {
          if (err instanceof PluginDisposedError || bridge.disposed) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
          if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
            const msg = err instanceof Error ? err.message : String(err)
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return {
              stream: bridge.createImmediateTextStream(msg, "agy_unavailable"),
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
            (turn && (isTurnClosing(turn) || turn.pendingSteerCancel))) return false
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

        // Apply model + thinking level target
        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant)
        const applyModelTarget = async (): Promise<void> => {
          const desiredModelId = bridge.resolveAppliedModelId(proc, target)
          if (s.lastModelId !== desiredModelId) {
            const appliedModelId = await bridge.applyAcpModelTarget(proc, acpSessionId, target)
            if (!isStaleInstall() && s.lostAcpSessionId !== acpSessionId) s.lastModelId = appliedModelId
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
        await configureModel()
        if (isStaleInstall()) {
          const retry = await bridge.ensureAcpSession(s, { forkPrompt: options.prompt })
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

        // Consume any deferred native `/compact` that couldn't run at turn end
        // (e.g. previous turn was interrupted/steered before `finalizeTurnStop`),
        // or sync `/compact` when OpenCode belatedly adopts a cached background
        // compaction summary without invoking the `compaction` hook again after
        // intervening prompts have grown `agy`'s context back up.
        const adoptedCachedCompaction =
          s.unobservedCompactionSummaryFp !== undefined &&
          checkpointFps.includes(s.unobservedCompactionSummaryFp)
        if (adoptedCachedCompaction) {
          s.unobservedCompactionSummaryFp = undefined
          s.unobservedCompactionDeferred = undefined
        }
        const hasUnsyncedAdoptedCompaction =
          adoptedCachedCompaction &&
          !freshSession &&
          !needsHandoff &&
          s.acpSessionHasDispatchedPrompt === true &&
          s.hasPromptSinceLastCompact === true

        if (freshSession || needsHandoff) {
          s.pendingNativeCompact = false
        } else if (
          (s.pendingNativeCompact || hasUnsyncedAdoptedCompaction) &&
          s.acpSessionHasDispatchedPrompt &&
          !options.abortSignal?.aborted
        ) {
          if (hasUnsyncedAdoptedCompaction && !s.pendingNativeCompact) {
            bridge.diag(s, "syncing native /compact for belatedly adopted OpenCode background compaction")
          }
          const deferredOutcome = await bridge.runNativeCompact(s, { modelID, variant })
          options.abortSignal?.throwIfAborted()
          if (deferredOutcome.unsupported) {
            await bridge.softResetForHandoff(sessionID)
            s.pendingFreshHandoff = true
            const rotated = await bridge.ensureAcpSession(s, { forkPrompt: options.prompt })
            proc = rotated.proc
            acpSessionId = rotated.acpSessionId
            freshSession = true
            ensuredGeneration = s.startGeneration
            await configureModel()
          } else if (isStaleInstall()) {
            const retry = await bridge.ensureAcpSession(s, { forkPrompt: options.prompt })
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
        const preparePrompt = async () => {
          const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length
          const hadFreshStart = freshSession || s.pendingFreshHandoff === true
          const useHandoff = needsHandoff || (hadFreshStart && nonSystemTurnCount > 1)
          const stripCompactionCheckpoint = !useHandoff && !hadFreshStart && s.acpSessionHasDispatchedPrompt === true
          const activeUserCount = useHandoff && firstForkTurn ? await bridge.forkHandoffUserCount(s) : undefined
          const mediaCapabilities = bridge.procPromptMediaCapabilities(proc)
          const blocks = useHandoff
            ? buildTextOnlyHandoffPromptBlocks(options.prompt, {
                maxChars: 16_000,
                activeUserCount,
                mediaCapabilities,
              })
            : buildThinAcpPromptBlocks(options.prompt, {
                stripCompactionCheckpoint,
                mediaCapabilities,
              })
          options.abortSignal?.throwIfAborted()
          if (isStaleInstall() || s.resetLock) throw new StaleAcpStartError()
          // Detect any internal `agy` auto-compaction (`step_type = 23`
          // CHECKPOINT) that occurred outside our own `runNativeCompact()` call
          // and revert `D_cur` back to `S0` before computing deltas.
          if (
            !hadFreshStart &&
            s.acpSessionHasDispatchedPrompt &&
            bridge.syncCheckpointAdvancement(s, acpSessionId)
          ) {
            void bridge.persistContextSyncState(s, acpSessionId)
          }
          const observedApiVersion = s.apiInstructionsVersion
          const legacyRebaseline = s.pendingLegacyContextRebaseline === true
          const postCompactionApiReminder = s.pendingPostCompactionApiReminder === true
          let liveApi: ReadonlyMap<string, string> | undefined
          let liveApiFromLiveList = false
          if (
            s.codeModeEnabled &&
            bridge.procSupportsSystemPromptAppend(proc) &&
            (legacyRebaseline ||
              postCompactionApiReminder ||
              s.adoptUnrecordedApiBaseline === true ||
              bridge.isApiInstructionsDirty(s))
          ) {
            if (bridge.hasLiveApiInstructionsEndpoint()) {
              const fetched = await bridge.fetchLiveApiInstructions(s)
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
            ? bridge.liveCodeModeCatalogForSession(s)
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
              !bridge.procSupportsSystemPromptAppend(proc) ||
              liveApi !== undefined) &&
              (!s.codeModeEnabled ||
                !s.contextSnapshot?.rawCodeModeCatalog ||
                liveCodeModeCatalogFp !== undefined))
          options.abortSignal?.throwIfAborted()
          if (isStaleInstall() || s.resetLock) throw new StaleAcpStartError()
          return {
            blocks,
            liveApi,
            liveApiFromLiveList,
            observedApiVersion,
            legacyRebaseline,
            legacyRebaselineCovered,
            postCompactionApiReminder,
            useHandoff,
            liveCodeModeCatalogFp,
            codeModeCatalogDelta,
          }
        }
        const prepared = await preparePrompt()

        // No ACP work has started yet. Leave the preamble and fresh-session
        // handoff intact for the next call with the original input + steer.
        if (startupSteers.size > 0) {
          return { stream: bridge.createImmediateTextStream("", "steered") }
        }

        const turn: ActiveTurn = {
          bufferedParts: [],
          partSeq: 0,
          activeNativeTools: new Map(),
          relayedUpdateIds: new Set(),
          activeRelayedTools: new Set(),
          pendingPermissionCancels: new Set(),
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          promptSettled: false,
          acpSessionId,
          acpGeneration: ensuredGeneration,
          nativeToolCallCount: 0,
          allPromptsHadUsage: true,
        }
        s.activeTurn = turn
        bridge.notifyChanged(sessionID)

        const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
          const dispatchPrompt = (blocks: AcpContentBlock[], request?: Awaited<ReturnType<typeof preparePrompt>>) => {
            turn.forkMessageId = undefined
            const attemptId = acpSessionId
            const sendsPreamble = !!request && s.pendingPreambleSessionId === attemptId
            const persistsHandoff = !!request && s.deferHandoffStorage === true
            if (request) {
              turn.acpSessionId = attemptId
              turn.acpGeneration = ensuredGeneration
              turn.sentHandoff = request.useHandoff
              turn.promptActivity = false
              turn.allPromptsHadUsage = true
              if (!persistsHandoff) s.pendingFreshHandoff = undefined
              let contextSyncChanged = false
              let clearedLegacyRebaseline = false
              if (request.liveApi !== undefined) {
                const nextApiHashes = hashApiInstructionEntries(request.liveApi)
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
                !bridge.hasLiveApiInstructionsEndpoint() &&
                s.contextSnapshot !== undefined
              ) {
                s.adoptUnrecordedApiBaseline = undefined
                if (s.deliveredApiHashes === undefined) {
                  s.deliveredApiHashes = {}
                  contextSyncChanged = true
                }
              }
              if (request.codeModeCatalogDelta) {
                blocks.unshift({ type: "text", text: request.codeModeCatalogDelta })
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
                void bridge.persistContextSyncState(s, attemptId, {
                  allowClear: clearedLegacyRebaseline,
                })
              }
              if (sendsPreamble) {
                s.pendingPreambleSessionId = undefined
                const preamble = bridge.readPreamble(s.sessionID, s.cwd)
                if (preamble !== undefined) blocks.unshift({ type: "text", text: preamble })
              }
              s.acpSessionHasDispatchedPrompt = true
              s.hasPromptSinceLastCompact = true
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
            turn.promptSettled = false
            if (turn.streamedUsage) turn.streamedUsage.snapshot = undefined
            const pending = proc.prompt(acpSessionId, separateAdjacentTextBlocks(blocks))
            turn.promptPromise = pending
            // Track the in-flight prompt so a follow-up turn waits for a
            // cancelled prompt to settle server-side before sending a new one
            // on the same live proc. Never rejects; clears itself on settle.
            const tracked: Promise<void> = pending.then(
              () => {
                if (s.settlingPrompt === tracked) s.settlingPrompt = undefined
              },
              () => {
                if (s.settlingPrompt === tracked) s.settlingPrompt = undefined
              },
            )
            s.settlingPrompt = tracked
            pending
              .then(async (res) => {
                if (turn.promptPromise !== pending) return
                let handoffWrite: Promise<void> | undefined
                const acceptedHandoff = persistsHandoff && s.activeTurn === turn && !isTurnClosing(turn) &&
                  res?.stopReason !== "cancelled"
                if ((sendsPreamble || acceptedHandoff) && !bridge.disposed && !isStaleInstall() && !s.resetLock &&
                  s.lostAcpSessionId !== attemptId) {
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
                      await bridge.persistContextSyncState(s, attemptId)
                    }
                    if (sendsPreamble) await bridge.runPreambleDeliveredSet(sessionID, attemptId)
                  })()
                  s.promptStorageWrite = write
                  void write.then(() => {
                    if (s.promptStorageWrite === write) s.promptStorageWrite = undefined
                  })
                  if (acceptedHandoff) handoffWrite = write
                }
                const resHasUsage = hasPromptUsageMetrics(res?.usage)
                if (turn.streamedUsage && resHasUsage && res.usage) {
                  finishStreamedPrompt(turn.streamedUsage, res.usage)
                }
                if (!resHasUsage) turn.allPromptsHadUsage = false
                turn.promptResult = {
                  stopReason: res?.stopReason ?? turn.promptResult?.stopReason,
                  usage: resHasUsage
                    ? mergePromptUsage(turn.promptResult?.usage, res?.usage)
                    : turn.promptResult?.usage,
                }
                if (
                  turn.abortedOnApiError ||
                  turn.steered ||
                  turn.handingOffSteer ||
                  turn.aborted ||
                  turn.finished ||
                  bridge.disposed
                ) {
                  turn.promptSettled = true
                  bridge.notifyRelayedToolsDrained(turn)
                  return
                }

                // Bounded 1x automatic continuation on transient upstream
                // NOT_FOUND (code 404): Requested entity was not found.
                // Never retries if steered/aborted, circuit is open, trajectory
                // desynced, or already retried once on this turn.
                const canAutoContinue404 =
                  turn.sawTransientNotFound404 === true &&
                  !turn.sawTrajectoryDesyncError &&
                  (turn.notFoundRetryCount ?? 0) < 1 &&
                  !turn.pendingSteerCancel &&
                  !options.abortSignal?.aborted &&
                  !bridge.isCircuitOpenForModel(modelID) &&
                  s.activeTurn === turn &&
                  s.proc === proc &&
                  s.acpSessionId === acpSessionId &&
                  !proc.isClosed &&
                  turn.dispatchedCallIds.size === 0 &&
                  Boolean(turn.controller)

                if (canAutoContinue404) {
                  turn.notFoundRetryCount = (turn.notFoundRetryCount ?? 0) + 1
                  turn.sawTransientNotFound404 = false
                  dispatchPrompt([{ type: "text", text: "Continue." }])
                  return
                }

                turn.promptSettled = true
                bridge.notifyRelayedToolsDrained(turn)
                if (!turn.sawTrajectoryDesyncError) {
                  s.lastError = null
                }
                if (turn.flushTimer) {
                  clearTimeout(turn.flushTimer)
                  turn.flushTimer = undefined
                }
                for (const [id, call] of turn.pendingMcpCalls) {
                  if (call.emittedToOpenCode || call.userQuestion) continue
                  turn.pendingMcpCalls.delete(id)
                  try { call.abortCleanup?.() } catch {}
                  call.abortCleanup = undefined
                  if (!call.resolved) {
                    call.resolved = true
                    call.resolve({
                      content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
                      isError: true,
                    })
                  }
                }
                // Wait if any OpenCode tool call is still mid-roundtrip (shouldn't happen before HTTP reply, unless aborted)
                if (turn.dispatchedCallIds.size === 0 && turn.controller) {
                  if (handoffWrite) await handoffWrite
                  if (s.activeTurn !== turn || isTurnClosing(turn)) return
                  bridge.finalizeTurnStop(s, turn)
                }
              })
              .catch(async (err) => {
                if (turn.promptPromise !== pending) return
                turn.allPromptsHadUsage = false
                turn.promptSettled = true
                if (isTurnClosing(turn) || bridge.disposed) {
                  bridge.notifyRelayedToolsDrained(turn)
                  return
                }
                let failure = err
                if (isAcpSessionNotFound(failure)) {
                  try {
                    if (await recoverMissingSession(failure, turn, !!request && !turn.promptActivity)) {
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
                turn.promptError = error

                if (TRAJECTORY_DESYNC_ERROR_PATTERN.test(error.message)) {
                  turn.sawTrajectoryDesyncError = true
                  s.pendingDesyncReset = true
                }

                if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                  turn.abortedOnApiError = true
                  if (isGlobalBreakerError(error.message)) {
                    // Fatal/auth-level: trip the global breaker and tear the session down.
                    const rec = bridge.tripCircuitBreaker(error.message, "global")
                    s.lastError = rec.reason
                    bridge.intentionallyDisposed.add(proc)
                    bridge.activeProcs.delete(proc)
                    let tornDownSid: string | undefined
                    if (s.proc === proc) {
                      tornDownSid = s.acpSessionId
                      s.proc = undefined
                      s.acpSessionId = undefined
                      bridge.clearContextSyncState(s)
                      s.acpSessionHasDispatchedPrompt = undefined
                      void bridge.runStorageRemove(sessionID)
                    }
                    s.lastModelId = undefined
                    s.lastModeApplied = undefined
                    s.settlingPrompt = undefined
                    proc.killImmediate()
                    bridge.releaseSessionLease(tornDownSid ?? acpSessionId, !s.proc ? s : undefined)
                    bridge.finishTurnCleanStop(
                      s,
                      turn,
                      `Antigravity ACP halted immediately after upstream API error to prevent retry loops:\n${error.message}`,
                      "api_error_halted",
                      false,
                      API_ERROR_TOOL_FALLBACK,
                    )
                  } else {
                    // Model-pool quota: trip only this turn's bucket; keep the
                    // live proc, session id, and storage so a healthy pool
                    // resumes the same session seamlessly.
                    const rec = bridge.tripCircuitBreaker(
                      error.message,
                      quotaBucketForModel(s.lastModelId ?? modelID),
                    )
                    s.lastError = rec.reason
                    if (!proc.isClosed) {
                      proc.notifyCancel(acpSessionId)
                    }
                    bridge.finishTurnCleanStop(
                      s,
                      turn,
                      `Antigravity ACP halted this turn on a quota error (60s cooldown for this model pool — other pools are unaffected, switch models to continue immediately):\n${error.message}`,
                      "quota_cooldown",
                      false,
                      API_ERROR_TOOL_FALLBACK,
                    )
                  }
                  bridge.notifyChanged(sessionID)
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
          if (!options.abortSignal?.aborted) dispatchPrompt(prepared.blocks, prepared)
        })

        return { stream }
        } finally {
          if (s.startupSteers === startupSteers) s.startupSteers = undefined
          s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
        }
      },
    }
  }
}

function compactNativeUsageGroupName(raw: string): string {
  const cleaned = raw.replace(/\*\*/g, "").trim()
  if (/^gemini\s+models?$/i.test(cleaned)) return "Gemini"
  if (/^claude\s+and\s+gpt\s+models?$/i.test(cleaned)) return "Claude/GPT"
  return cleaned.replace(/\s+models?$/i, "").trim() || cleaned
}

function compactNativeUsageBucket(line: string): string | null {
  const trimmed = line.replace(/^[-*]\s*/, "").trim()
  const match = /^([^:]+):\s*([^(]+?)(?:\s*\([^)]*\))?$/.exec(trimmed)
  if (!match) return null
  const label = match[1].trim()
  const value = match[2].trim()
  if (!value) return null
  if (/five\s+hour|5h/i.test(label)) return `5h ${value}`
  if (/weekly|7d|1w/i.test(label)) return `wk ${value}`
  if (/daily|24h|1d/i.test(label)) return `1d ${value}`
  return `${label.replace(/\s+Limit\s+Remaining$/i, "").trim()} ${value}`
}

export function formatNativeUsageMarkdown(rawMarkdown: string, planTier?: string | null): string {
  const body = rawMarkdown.trim()
  const tier = planTier?.trim()
  const sections: string[] = []
  if (tier && !body.toLowerCase().includes(tier.toLowerCase())) {
    sections.push(`### Antigravity Usage (${tier})`)
  }
  sections.push(body)
  sections.push("_Live via `agy acp /usage` · `/agy-usage refresh` to refresh._")
  return sections.join("\n\n")
}

export function formatNativeUsageSummary(rawMarkdown: string, planTier?: string | null): string {
  const tier = planTier?.trim()
  const prefix = tier ? `Antigravity Usage (${tier})` : "Antigravity Usage"
  const parts: string[] = []
  const lines = rawMarkdown.split(/\r?\n/)

  let inQuota = false
  let currentGroup: { name: string; buckets: string[] } | null = null
  const groups: Array<{ name: string; buckets: string[] }> = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^#{1,6}\s+quota\b/i.test(trimmed)) {
      inQuota = true
      continue
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      inQuota = false
      continue
    }
    if (!inQuota) {
      const ctxMatch = /^[-*]\s*Context:\s*(.+)$/i.exec(trimmed)
      if (ctxMatch) {
        parts.push(`Context ${ctxMatch[1].trim()}`)
        continue
      }
      const totalMatch = /^[-*]\s*Total\s+tokens:\s*(.+)$/i.exec(trimmed)
      if (totalMatch && totalMatch[1].trim() !== "0") {
        parts.push(`Total ${totalMatch[1].trim()}`)
        continue
      }
      continue
    }

    const groupMatch = /^[-*]\s*\*\*(.+?)\*\*\s*$/.exec(trimmed)
    if (groupMatch) {
      currentGroup = { name: compactNativeUsageGroupName(groupMatch[1]), buckets: [] }
      groups.push(currentGroup)
      continue
    }
    if (currentGroup && /^\s{2,}[-*]\s*/.test(rawLine)) {
      const bucket = compactNativeUsageBucket(trimmed)
      if (bucket) currentGroup.buckets.push(bucket)
    }
  }

  for (const group of groups) {
    if (group.buckets.length > 0) {
      parts.push(`${group.name} ${group.buckets.join(", ")}`)
    } else {
      parts.push(group.name)
    }
  }

  if (parts.length === 0) {
    const fallback = lines
      .map((l) => l.replace(/^#{1,6}\s*/, "").replace(/^[-*]\s*/, "").replace(/\*\*/g, "").trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(" · ")
    return fallback ? `${prefix}: ${fallback.replace(/\s+/g, " ")}` : prefix
  }

  return `${prefix}: ${parts.join(" · ").replace(/\s+/g, " ")}`
}
