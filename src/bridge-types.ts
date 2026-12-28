import type {
  JSONObject,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { Form } from "@opencode/schema/form"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Effect } from "effect"
import {
  needsAcpProcessPerSessionFallback,
  supportsAcpNativeSteer,
  type AcpDiscoveredModel,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type extractAcpTurnUsage,
} from "./acp-client.js"
import { acpEditDiffs } from "./acp-edit-diff.js"
import type { AcpSessionLeaseManager } from "./acp-session-lease.js"
import type { AgyMcpServerDescriptor } from "./agy-mcp-discovery.js"
import type { AgySubagentProgressWatcher } from "./agy-subagent-transcript.js"
import type {
  AgyUsageDeltaWithCursor,
  DecodedGenMetadataUsage,
  readAgyToolStep,
} from "./agy-usage-db.js"
import type { CodeModeCatalogFingerprint } from "./codemode-catalog.js"
import type { ResolvedPluginConfig } from "./config.js"
import {
  ACP_NOTICE_METADATA_SOURCE,
  ACP_PROVIDER_ID,
  advanceStreamTextState,
  createStreamTextState,
  type AcpPromptMediaCapabilities,
  type StreamTextState,
} from "./history-sanitizer.js"
import type { ApiInstructionHashes } from "./host-instructions.js"
import type { McpCallToolResult, McpToolDescriptor } from "./mcp-relay.js"
import type { PromptInput } from "./prompt-input.js"
import type { readAcpPreamble } from "./preamble.js"
import type {
  AcpContextUsage,
  AcpMcpPassthroughMode,
  AcpMcpServerSummary,
  AcpMode,
} from "./rpc.js"

/** OpenCode's built-in tool that asks the user questions. */
export const OPENCODE_QUESTION_TOOL = "question"

/** Core OpenCode / Code Mode tools that MCP prefix deduplication must never hide. */
export const PROTECTED_RELAY_TOOLS = new Set(["execute", "search", "subagent", OPENCODE_QUESTION_TOOL])

export const PLUGIN_RELOAD_TOOL_FALLBACK = {
  status: "cancelled",
  message: "Tool call interrupted by plugin reload.",
} as const

export const API_ERROR_TOOL_FALLBACK = {
  status: "cancelled",
  message: "Tool call interrupted: turn halted on upstream API/quota error.",
} as const

/** Timeout for an `agy acp` native `/compact` prompt before cancelling and falling back. */
export const NATIVE_COMPACT_TIMEOUT_MS = 90_000
/** Backoff after a failed native `/compact` attempt so repeated turns don't hammer a broken endpoint. */
export const NATIVE_COMPACT_RETRY_COOLDOWN_MS = 60_000

export interface CompactSessionOptions {
  readonly modelID?: string
  readonly variant?: string
  readonly fallbackSummary: string
  /** A summary supplied by another hook must survive speculative precomputation. */
  readonly adoptedSummary?: string
  /**
   * True when another compaction hook already populated `input.result` (even
   * with an empty summary string, e.g. a native provider replacement window).
   */
  readonly hasExistingResult?: boolean
  /**
   * True when the compaction input messages contain unseen non-ACP assistant
   * turns since the last ACP turn, meaning any existing `acpSessionId` has
   * diverged and must rotate via handoff instead of running native `/compact`.
   */
  readonly hasUnseenNonAcpHistory?: boolean
  /**
   * Messages received by OpenCode's compaction hook, before SDK lowering.
   */
  readonly inputMessages?: readonly unknown[]
}

export interface CompactSessionResult {
  readonly summary: string
  readonly compactedNative: boolean
  readonly deferred?: boolean
  /** Skip a proven speculative precompute before it can cache a local fallback. */
  readonly abortedBackground?: boolean
}

export class PluginDisposedError extends Error {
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
export class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

export const NATIVE_SHADOWED_TOOLS = new Set([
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

export const CODE_MODE_ONLY_TOOLS = new Set(["execute", "search", "subagent"])

export const CODE_MODE_SUBAGENT_GUIDANCE = [
  "# Subagent Delegation",
  "When delegating general tasks to a subagent, prefer OpenCode's `subagent` tool over native `invoke_subagent` so the host UI streams live child-session progress, tool calls, and cancellation. Reserve native `invoke_subagent` for Antigravity-specific capabilities (`research`, `image-generator`, `workspace: \"branch\"`, or `send_message` coordination).",
].join("\n")

export const CODE_MODE_NATIVE_BACKGROUND_TASK_GUIDANCE = [
  "# Native Background Tasks",
  "Antigravity-managed background tasks (such as background shell commands or timers tracked via `manage_task`) run and wake this session natively inside Antigravity, separate from the host's external background-task registry. Monitor or wait on them directly through Antigravity's native lifecycle, and reserve external host status or wait tools for host-owned tasks rather than passing internal Antigravity task IDs to them.",
].join("\n")

/**
 * Passive background wait native tools (`schedule` -> `acp_schedule`,
 * `swarm_wait` -> `acp_swarm_wait`) stay `in_progress` across the entire sleep
 * or wait window. Within a single OpenCode step they remain in
 * `turn.activeNativeTools` so `finishUnconfirmedNativeTools` still emits a
 * terminal `cancelled` tool-result on steer/turn cancellation, while never
 * blocking steer deferral or relayed tool call flushing. If a
 * relayed flush closes the current OpenCode step while they are still open,
 * `settleOpenNativeToolsBeforeStepClose` closes them in that step and ignores
 * their late terminal `tool_call_update` in subsequent steps so OpenCode never
 * throws `Tool result before call`.
 */
export const PASSIVE_WAIT_NATIVE_TOOLS = new Set(["acp_schedule", "acp_swarm_wait"])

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

export interface SessionBridgeOptions {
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
  /** Poll interval (ms) for checking whether a running `bash` command has detached to background. */
  readonly backgroundCommandPollMs?: number
  /** Bounded wait (ms) for `agy` to acknowledge a pre-dispatched follow-up prompt before releasing held MCP tool responses. */
  readonly steerRelayAckTimeoutMs?: number
  /** Injectable cross-process lease manager for tests; defaults to real `AcpSessionLeaseManager`. */
  readonly sessionLease?: AcpSessionLeaseManager
  /** Injectable `agy` SQLite `gen_metadata` baseline reader for tests. */
  readonly readUsageDbBaseline?: (acpSessionId: string) => number | undefined
  /** Injectable cursor-advancing `gen_metadata` delta reader for tests. */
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
  /** Override failure retry cooldown (ms) for native `/compact` in tests. */
  readonly nativeCompactRetryCooldownMs?: number
}

export interface PendingMcpCall {
  readonly toolCallId: string
  readonly openCodeToolName: string
  readonly args: unknown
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

export interface StreamBlockState {
  openTextId?: string
  textStreamState?: StreamTextState
  openReasoningId?: string
  partSeq: number
}

export interface StreamedUsage {
  /** Cumulative within a single session/prompt; resets on a 404 continuation. */
  snapshot?: ReturnType<typeof extractAcpTurnUsage>
  /** Latest input and summed output since the previous OpenCode relay boundary. */
  pending?: AcpPromptResult["usage"]
  relayed?: boolean
}

export interface PromptUsage {
  settled?: boolean
  result?: AcpPromptResult["usage"]
  /** SQLite slices emitted after this dispatch and before the next one. */
  relayed?: NonNullable<AcpPromptResult["usage"]>[]
  streamSnapshot?: StreamedUsage["snapshot"]
}

export type PendingSwarmAction =
  | { readonly kind: "add"; readonly workers: readonly string[]; readonly unknown?: boolean }
  | { readonly kind: "kill"; readonly name: string }
  | { readonly kind: "model"; readonly name?: string }
  | { readonly kind: "post"; readonly mentions: readonly string[]; readonly hasAll: boolean }
  | { readonly kind: "noop"; readonly toolName: "acp_swarm" | "acp_post_message" }

export interface NativeSwarmState {
  readonly acpSessionId: string
  readonly workers: Set<string>
  unknownWorkersActive: boolean
}

export interface HeldRelayBatch {
  readonly ids: ReadonlySet<string>
  readonly release: () => void
}

export interface ActiveTurn extends StreamBlockState {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  readonly activeNativeTools: Map<string, string>
  /** Only commands with an agy task ID, never just a WaitMsBeforeAsync option. */
  backgroundCommands?: Set<string>
  /**
   * Real-time set of in-flight native background tool call IDs (detached `bash`
   * commands and `PASSIVE_WAIT_NATIVE_TOOLS`). Unlike `backgroundCommands`, this
   * persists across OpenCode relayed step closes and clears only on terminal
   * `tool_call_update` so mid-turn steer can dynamically switch between native
   * preservation and fast cancel.
   */
  liveBackgroundNativeTools?: Set<string>
  /** Exact per-call measurements until the matching tool-result closes the card. */
  toolContexts?: Map<string, JSONObject>
  nativeSubagentRoles?: Map<string, string>
  /** Per-turn fire-and-forget native async work (`invoke_subagent`, `send_message`, `run_workflow`, active `swarm`, `post_message`). */
  preserveNativeAsyncWork?: boolean
  /** Parsed swarm mutations awaiting non-error completion before updating `BridgeSession.nativeSwarm`. */
  pendingSwarmActions?: Map<string, PendingSwarmAction>
  /** Relayed MCP tool responses temporarily held while a trailing user prompt is pre-dispatched to `agy`. */
  heldRelayBatch?: HeldRelayBatch
  /** The host step yielded for inbox promotion; the ACP prompt stays alive across the step boundary. */
  awaitingSteer?: boolean
  /** Active model target currently applied on the live ACP session for this turn. */
  activeModelID: string
  activeVariant?: string
  /** Foreign-history baselines captured when this turn started, to detect mid-steer provider switches without false positives. */
  readonly initialUnseenNonAcpAssistants: number
  readonly initialForeignContextId?: string
  parentTranscriptOffset?: number
  subagentWatcher?: AgySubagentProgressWatcher
  subagentProgressAfter?: number
  /** Searchable title/name/input of native tool calls, to find agy's ask_question call. */
  nativeToolText?: Map<string, string>
  readonly relayedUpdateIds: Set<string>
  /** In-flight relay and `ask_question` calls awaiting terminal `tool_call_update`. */
  readonly activeRelayedTools: Set<string>
  relayDrained?: () => void
  /** Cancel hooks for in-flight permission and form prompts. */
  readonly pendingPermissionCancels: Set<() => void>
  /** ask_question approvals that arrived before their tool or form notification. */
  pendingQuestionCalls?: Set<string>
  pendingForms?: Map<string, (answer?: Form.Answer) => void>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  /** IDs handed to this host step, including HTTP callers that disconnected after dispatch. */
  dispatchedCallIds: Set<string>
  /** An already visible checkpoint cannot have flattened this batch. */
  relayCheckpointID?: string
  /** Resume after the host returns the step's results or promotes a steer. */
  resumeRelay?: (steer?: boolean) => void
  /** The latest host step selects the model for all its unsent input. */
  queuedInput?: { input: PromptInput; modelID: string; variant?: string }
  flushTimer?: ReturnType<typeof setTimeout>
  idleTextFlushTimer?: ReturnType<typeof setTimeout>
  steerBackgroundCheckTimer?: ReturnType<typeof setTimeout>
  promptSettled: boolean
  promptPromise?: Promise<AcpPromptResult>
  finished?: boolean
  /** Set when `agent_message_chunk` reports a transient upstream NOT_FOUND (404) blip. */
  sawTransientNotFound404?: boolean
  /** Number of automatic `"Continue."` retries already dispatched on this turn (bounded to 1). */
  notFoundRetryCount?: number
  /** Set when `agent_message_chunk` (or prompt error) reports a Cortex trajectory desync. */
  sawTrajectoryDesyncError?: boolean
  /** Only outstanding, distinct user inbox items may trigger deferred cancellation. */
  readonly pendingSteers: Set<string>
  /** True while Code Mode / ask_question trailing-steer handoff is draining relayed tool results before cancel. */
  handingOffSteer?: boolean
  /**
   * Mirrors OpenCode's per-step `hasVisibleOutput` (`T || c.size > 0`): true once
   * the currently attached step controller has received non-whitespace `text-delta`
   * or a `tool-input-start` / `tool-call` part. Reset whenever a controller is
   * attached or detached so multi-step relay turns track each step independently.
   */
  stepHasVisibleOutput?: boolean
  promptResult?: AcpPromptResult
  /** Ownership of the current native attempt, refreshed only on proven session loss. */
  proc: AcpProcess
  acpSessionId: string
  acpGeneration: number
  readonly interruptGeneration: number
  /** Last message/thought step in this ACP prompt, never an OpenCode message ID. */
  forkMessageId?: string
  sentHandoff?: boolean
  /** OpenCode recorded a follow-up that the native trajectory did not accept. */
  unsentSteer?: boolean
  /** An update or client-side tool/permission request makes this attempt unsafe to replay. */
  promptActivity?: boolean
  /** `MAX(idx)` in `agy`'s `gen_metadata` table captured right before this turn's first prompt. */
  usageDbBaselineMaxIdx?: number
  /** Advancing `MAX(idx)` cursor updated as intermediate relay `tool-calls` steps emit usage. */
  usageDbCursorMaxIdx?: number
  /** Dispatch order is stable even when native steer replies arrive out of order. */
  readonly promptUsages: PromptUsage[]
  sqliteRelayed?: boolean
  /** Protocol fallback when SQLite is unavailable. A relay commits the turn to one source. */
  streamedUsage?: StreamedUsage
  /** Latest positive `usage_update` observed during this turn. */
  lastUsageUpdate?: { readonly used: number; readonly size: number | null }
  /** Separate from the accounting cursor: observing a round must not bill it. */
  liveGenerationIndex?: number
  /** Number of native tool calls started in this turn. */
  nativeToolCallCount: number
  /**
   * Only after OpenCode applies a checkpoint during this turn. The old ACP
   * window would retrigger compaction until the deferred native reset runs.
   */
  suppressContextOverflowUsage?: boolean
}

export interface RevertForkBaseline {
  readonly acpSessionId: string
  readonly baselineApiHashes?: ApiInstructionHashes
  readonly baselineCodeModeCatalog?: CodeModeCatalogFingerprint
}

export interface NativeForkSource {
  readonly id: string
  readonly messageId?: string
  readonly isHeadFork?: boolean
  readonly baselineApiHashes?: ApiInstructionHashes
  readonly baselineCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly deliveredApiHashes?: ApiInstructionHashes
  readonly deliveredCodeModeCatalog?: CodeModeCatalogFingerprint
  readonly isCurrent: () => boolean
}

export interface AcpSessionOwner {
  readonly proc: AcpProcess
  readonly acpSessionId: string
  readonly generation: number
}

export interface BridgeSession {
  runInLocation?: typeof Effect.runPromise
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  lastModelId?: string
  lastOpenCodeModelId?: string
  lastError: string | null
  lastTitleSent?: string
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  /** Cross-turn native `/swarm` worker state scoped to a single live `acpSessionId`. */
  nativeSwarm?: NativeSwarmState
  /** Already promoted by the host before an inbox steer ended the previous step. */
  steeredInput?: { input: PromptInput; generation: number }
  /** Only installed while a foreground request is preparing its first ACP prompt. */
  startupSteers?: Set<string>
  /** A withdrawal can overtake the context lookup that verifies a steer. */
  checkingSteers?: Map<string, symbol>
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
   * Wait for all outstanding prompts and model changes before reusing the
   * native session after Stop. Never rejects; cleared on settle.
   */
  settlingPrompt?: Promise<void>
  /** Foreground reservations held by live doStream turns (excluded from idle LRU). */
  foregroundCount?: number
  /**
   * Primary `doStream()` invocations currently executing (including pre-`activeTurn`
   * setup and continuation/steer handling), distinct from `foregroundCount` which
   * also counts native `/compact` and `/usage`.
   */
  foregroundTurnCount?: number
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
  /** Exact loopback server registered for this ACP session, if mounted. */
  acpRelayName?: string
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
   * ACP session ID that owns a deferred `/compact`. A background resume or
   * missing-session retry can replace the owner before the command runs.
   * Cleared by native checkpoint advancement or when consumed.
   */
  pendingNativeCompact?: string | false
  /** Retired ACP owner to close on the next turn, or true for a cold
   * handoff with no known owner. A proc exit can clear acpSessionId first. */
  pendingCompactHandoff?: string | boolean
  /** In-flight native `/compact` barrier awaited by foreground turns and resets. */
  compactingPromise?: Promise<import("./bridge-compaction.js").NativeCompactOutcome>
  /**
   * False immediately after a successful compaction until a real prompt is
   * dispatched, preventing redundant back-to-back `/compact` RPCs.
   */
  hasPromptSinceLastCompact?: boolean
  compaction?: import("./bridge-compaction.js").CompactionState
  /** Last dispatch measurements only. No prompt text or attachment data. */
  lastHandoffSize?: import("./history-sanitizer.js").HandoffSize
  lastPromptBytes?: number
  /** Monotonic counter bumped by `handleInterrupt` so in-flight compaction bails out cleanly. */
  interruptGeneration?: number
  /** Timestamp of the last failed native `/compact` attempt (for backoff). */
  lastNativeCompactFailedAt?: number
}

export interface PersistedContextSyncState {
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

export interface WarmSpare {
  proc: AcpProcess
  cwd: string
  dangerouslySkipPermissions: boolean
  sandbox: boolean
  processPerSession: boolean
  extraDirsKey: string
  holder: { owner?: BridgeSession }
}

export const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
export const PREAMBLE_STORAGE_KEY_PREFIX = "antigravity-acp:preamble:"
export const FORK_STORAGE_KEY_PREFIX = "antigravity-acp:fork-ready:"
export const CONTEXT_SYNC_STORAGE_KEY_PREFIX = "antigravity-acp:context-sync:"
export const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
export const PASSTHROUGH_MCP_STORAGE_KEY_V1 = "antigravity-acp:passthrough-mcp:v1"
export const PASSTHROUGH_MCP_STORAGE_KEY = "antigravity-acp:passthrough-mcp:v2"
export const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
export const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Upper bound on idle pre-warmed sessions. Clicking across many sessions must
 * not accumulate unbounded `agy acp` children; the LRU victim is torn down via
 * resetSession (never a session with an active turn or an in-flight start).
 */
export const MAX_IDLE_WARMED_SESSIONS = 2

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

export type CooldownBucket = QuotaBucket | "global"

export const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
export const SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Bounded grace window in `advanceSteer` after sending `session/cancel`
 * (a fire-and-forget notification) so `agy` can finish settling the cancelled
 * `session/prompt` and flush its `gen_metadata` row to SQLite before we report
 * turn usage. The next steered turn would await `s.settlingPrompt` anyway, so
 * waiting here adds zero end-to-end latency while preventing 0-token reports.
 */
export const STEER_CANCEL_SETTLE_TIMEOUT_MS = 500

/**
 * When a native background tool (e.g. a long-running `run_command` or subagent)
 * keeps `session/prompt` open while the model pauses after streaming an interim
 * status message, close the open `text` block after this idle interval so
 * OpenCode persists the full text and stops showing "writing reply".
 */
export const BACKGROUND_TEXT_IDLE_FLUSH_MS = 4000

/**
 * Bounded fallback when waiting for `agy acp` to emit a terminal
 * `tool_call_update` after a relayed MCP / `ask_question` result is resolved
 * (empirically ~2ms on live `agy acp`).
 */
export const RELAYED_TOOL_DRAIN_TIMEOUT_MS = 500
/**
 * Upper bound on waiting for `agy` to settle the previous `session/prompt`
 * (confirming ingestion of the follow-up prompt) before releasing held HTTP MCP
 * tool responses. Real `agy 1.6.4` typically settles in ~20-35ms.
 */
export const STEER_RELAY_ACK_TIMEOUT_MS = 150

/**
 * How long a plugin reload waits for active turns (including in-flight tool
 * calls) to finish naturally before force-cancelling them.
 */
const PLUGIN_RELOAD_GRACE_MS_DEFAULT = 30_000

export function resolvePluginReloadGraceMs(): number {
  const raw = process.env.ANTIGRAVITY_ACP_RELOAD_GRACE_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return PLUGIN_RELOAD_GRACE_MS_DEFAULT
}

export function isTerminalToolStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "error" ||
    status === "cancelled"
  )
}

export function hasBlockingNativeTools(turn: ActiveTurn): boolean {
  for (const [id, name] of turn.activeNativeTools) {
    if (!PASSIVE_WAIT_NATIVE_TOOLS.has(name) && !turn.backgroundCommands?.has(id)) return true
  }
  return false
}

export function hasPendingInteraction(turn: ActiveTurn): boolean {
  return !!(turn.pendingPermissionCancels.size || turn.pendingQuestionCalls?.size || turn.pendingForms?.size)
}

export type TurnSteerMode = "native" | "queue" | "cancel"

export function hasActiveNativeSwarm(s: BridgeSession, turn: ActiveTurn): boolean {
  const swarm = s.nativeSwarm
  return Boolean(
    swarm &&
      swarm.acpSessionId === turn.acpSessionId &&
      (swarm.workers.size > 0 || swarm.unknownWorkersActive),
  )
}

export function hasActiveNativeAsyncWork(s: BridgeSession, turn: ActiveTurn): boolean {
  return Boolean(
    turn.preserveNativeAsyncWork ||
      (turn.liveBackgroundNativeTools?.size ?? 0) > 0 ||
      hasActiveNativeSwarm(s, turn),
  )
}

export function resolveTurnSteerMode(s: BridgeSession, turn: ActiveTurn): TurnSteerMode {
  if (supportsAcpNativeSteer(turn.proc.agentVersion)) {
    return hasActiveNativeAsyncWork(s, turn) ? "native" : "cancel"
  }
  if (turn.preserveNativeAsyncWork || hasActiveNativeSwarm(s, turn)) return "queue"
  return "cancel"
}

export function hasBlockingToolsForSteer(s: BridgeSession, turn: ActiveTurn): boolean {
  return Boolean(
    resolveTurnSteerMode(s, turn) === "queue" || hasBlockingNativeTools(turn) ||
      hasPendingInteraction(turn) ||
      Boolean(turn.heldRelayBatch) ||
      turn.activeRelayedTools.size > 0 ||
      turn.dispatchedCallIds.size > 0 ||
      turn.pendingMcpCalls.size > 0,
  )
}

const MAX_SWARM_SHARD_EXPANSION = 64

function getInputField(rawInput: unknown, key: string): unknown {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined
  const record = rawInput as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

function isReservedSwarmName(name: string): boolean {
  return !name || name === "all" || name === "coordinator" || name.startsWith("coordinator-")
}

export function parseSwarmToolAction(rawInput: unknown): {
  readonly preserveTurn: boolean
  readonly pending?: PendingSwarmAction
} {
  const rawAction = getInputField(rawInput, "action")
  const action = typeof rawAction === "string" ? rawAction.trim().toLowerCase() : ""
  const rawName = getInputField(rawInput, "name")
  const name = typeof rawName === "string" ? rawName.trim().toLowerCase() : ""

  if (!action) {
    // Empty rawInput on initial tool_call may be populated on a subsequent update.
    const isEmptyObj =
      rawInput === undefined ||
      rawInput === null ||
      (typeof rawInput === "object" && !Array.isArray(rawInput) && Object.keys(rawInput as object).length === 0)
    return {
      preserveTurn: true,
      pending: isEmptyObj ? { kind: "noop", toolName: "acp_swarm" } : undefined,
    }
  }
  if (action === "status" || action === "models" || action === "title") {
    return { preserveTurn: false, pending: { kind: "noop", toolName: "acp_swarm" } }
  }
  if (action === "kill") {
    return {
      preserveTurn: false,
      pending: name ? { kind: "kill", name } : { kind: "noop", toolName: "acp_swarm" },
    }
  }
  if (action === "model") {
    if (!name || name === "coordinator" || name.startsWith("coordinator-")) {
      return { preserveTurn: false, pending: { kind: "noop", toolName: "acp_swarm" } }
    }
    return { preserveTurn: true, pending: { kind: "model", name } }
  }
  if (action === "add") {
    const tasks = getInputField(rawInput, "tasks")
    const n = getInputField(rawInput, "n")
    if (Array.isArray(tasks) && tasks.length > 0) {
      if (tasks.length > MAX_SWARM_SHARD_EXPANSION || isReservedSwarmName(name)) {
        return { preserveTurn: true, pending: { kind: "add", workers: [], unknown: true } }
      }
      return {
        preserveTurn: true,
        pending: {
          kind: "add",
          workers: Array.from({ length: tasks.length }, (_, i) => `${name}-${i + 1}`),
        },
      }
    }
    if (typeof n === "number" && Number.isInteger(n) && n > 1) {
      if (n > MAX_SWARM_SHARD_EXPANSION || isReservedSwarmName(name)) {
        return { preserveTurn: true, pending: { kind: "add", workers: [], unknown: true } }
      }
      return {
        preserveTurn: true,
        pending: {
          kind: "add",
          workers: Array.from({ length: n }, (_, i) => `${name}-${i + 1}`),
        },
      }
    }
    if (!isReservedSwarmName(name)) {
      return { preserveTurn: true, pending: { kind: "add", workers: [name] } }
    }
    return { preserveTurn: true, pending: { kind: "add", workers: [], unknown: true } }
  }
  // Conservatively preserve the turn for unrecognized future actions.
  return { preserveTurn: true }
}

const POST_MESSAGE_MENTION_RE = /(?:^|[^a-z0-9._-])@([a-z0-9][a-z0-9_-]{0,23})(?=$|[^a-z0-9_/-])/gi

export function parsePostMessageAction(rawInput: unknown): {
  readonly preserveTurn: true
  readonly pending: PendingSwarmAction
} {
  let body = ""
  for (const key of ["text", "body", "message", "content"]) {
    const val = getInputField(rawInput, key)
    if (typeof val === "string" && val.length > 0) {
      body = val
      break
    }
  }
  if (!body && rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    body = Object.values(rawInput as Record<string, unknown>)
      .filter((v): v is string => typeof v === "string")
      .join("\n")
  }
  if (!body) {
    return { preserveTurn: true, pending: { kind: "noop", toolName: "acp_post_message" } }
  }
  const mentions = new Set<string>()
  let hasAll = false
  POST_MESSAGE_MENTION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = POST_MESSAGE_MENTION_RE.exec(body)) !== null) {
    const handle = match[1].toLowerCase()
    if (handle === "all") hasAll = true
    else if (handle !== "coordinator" && !handle.startsWith("coordinator-")) {
      mentions.add(handle)
    }
  }
  return {
    preserveTurn: true,
    pending: { kind: "post", mentions: [...mentions], hasAll },
  }
}

export function isWaitingForHost(turn?: ActiveTurn): boolean {
  return !!turn && !turn.controller && !!(turn.awaitingSteer || turn.dispatchedCallIds?.size)
}

export function isTurnClosing(turn: ActiveTurn): boolean {
  return !!(turn.finished || turn.handingOffSteer)
}

export async function awaitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  unref = false,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    promise.then(
      () => false,
      () => false,
    ),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs)
      if (unref) timer.unref?.()
    }),
  ])
  if (timer) clearTimeout(timer)
  return timedOut
}

export const ACP_STREAM_META = { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } } as const

export function closeStreamTextBlock(
  state: StreamBlockState,
  emit: (part: LanguageModelV3StreamPart) => void,
  meta?: typeof ACP_STREAM_META,
): void {
  state.textStreamState = undefined
  if (state.openTextId) {
    const id = state.openTextId
    state.openTextId = undefined
    emit({ type: "text-end", id, ...meta })
  }
}

export function closeStreamReasoningBlock(
  state: StreamBlockState,
  emit: (part: LanguageModelV3StreamPart) => void,
  meta?: typeof ACP_STREAM_META,
): void {
  if (state.openReasoningId) {
    const id = state.openReasoningId
    state.openReasoningId = undefined
    emit({ type: "reasoning-end", id, ...meta })
  }
}

export function emitStreamReasoningDelta(
  state: StreamBlockState,
  emit: (part: LanguageModelV3StreamPart) => void,
  text: string,
  meta?: typeof ACP_STREAM_META,
): void {
  closeStreamTextBlock(state, emit, meta)
  if (!state.openReasoningId) {
    state.openReasoningId = `r_${++state.partSeq}`
    emit({ type: "reasoning-start", id: state.openReasoningId, ...meta })
  }
  emit({ type: "reasoning-delta", id: state.openReasoningId, delta: text })
}

export function emitStreamTextDelta(
  state: StreamBlockState,
  emit: (part: LanguageModelV3StreamPart) => void,
  text: string,
  meta?: typeof ACP_STREAM_META,
): void {
  closeStreamReasoningBlock(state, emit, meta)
  if (!state.openTextId) {
    state.openTextId = `t_${++state.partSeq}`
    state.textStreamState = createStreamTextState()
    emit({ type: "text-start", id: state.openTextId, ...meta })
  }
  state.textStreamState ??= createStreamTextState()
  advanceStreamTextState(state.textStreamState, text)
  emit({ type: "text-delta", id: state.openTextId, delta: text })
}

export function acpFinishReason(raw = "end_turn"): LanguageModelV3FinishReason {
  return { unified: raw === "max_tokens" ? "length" : raw === "refusal" ? "content-filter" : "stop", raw }
}

/**
 * Matches OpenCode's `SessionStep` `hasVisibleOutput` check (`T || c.size > 0`):
 * only non-whitespace `text-delta` or `tool-input-start` / `tool-call` count as
 * visible output; `reasoning-*` and whitespace-only text do not.
 */
export function isVisibleStepStreamPart(part: LanguageModelV3StreamPart): boolean {
  if (part.type === "text-delta") {
    return part.delta.trim().length > 0
  }
  return part.type === "tool-input-start" || part.type === "tool-call"
}

/**
 * Selects the AI SDK V3 `finishReason` for a steered turn close.
 * When the current OpenCode step has not emitted visible output yet, OpenCode's
 * `SessionStep.attempt` treats `finish === "stop" && !hasVisibleOutput` as
 * `EmptyResponse` and retries inside `runStep` without promoting `session_inbox`.
 * Emitting `unified: "tool-calls"` (with 0 unexecuted tool calls) bypasses
 * `EmptyResponse` while keeping `needsContinuation === false` so OpenCode exits
 * `runStep` and immediately promotes pending steer messages without UI or
 * history pollution.
 */
export function steeredFinishReason(stepHasVisibleOutput: boolean): LanguageModelV3FinishReason {
  return { unified: stepHasVisibleOutput ? "stop" : "tool-calls", raw: "steered" }
}

export function isEffectiveForkMessage(message: SessionMessage.Info): boolean {
  return message.metadata?.source !== ACP_NOTICE_METADATA_SOURCE &&
    !(message.type === "idle" && message.outcome === "succeeded")
}

// OpenCode regenerates IDs on copy and inserts its own fork notice just
// before the first new user message. Keep it in the prompt, but do not
// mistake it for a change to the inherited history.
export function isForkNotice(message: SessionMessage.Info, childID: string): boolean {
  return message.type === "synthetic" && message.id === `msg_fork_notice_${childID}`
}

/**
 * Reads the `forkCheckpoint` stored by OpenCode on an assistant message.
 * Real OpenCode unwraps `providerMetadata[providerID]` into `message.native`
 * directly (`{ acp: true, forkCheckpoint }`); keep the provider-scoped shape
 * as a fallback for callers/hosts that preserve nesting.
 */
export function readForkCheckpoint(message: SessionMessage.Info | undefined) {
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
export function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

export function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every((item) => {
    if (!item || typeof item !== "object") return false
    const rec = item as Record<string, unknown>
    return (
      typeof rec.id === "string" &&
      typeof rec.name === "string" &&
      typeof rec.defaultAcpModelId === "string" &&
      Array.isArray(rec.variants)
    )
  })
}

export function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

export function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

export function extractToolContentText(update: AcpSessionUpdate, displayName: string): unknown {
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
    for (const block of update.content as ReadonlyArray<Record<string, unknown>>) {
      if (block?.type === "text" && typeof block.text === "string") {
        texts.push(block.text)
      } else if (
        block?.content &&
        typeof block.content === "object" &&
        (block.content as Record<string, unknown>).type === "text" &&
        typeof (block.content as Record<string, unknown>).text === "string"
      ) {
        texts.push((block.content as { readonly text: string }).text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
}

export function procSupportsSystemPromptAppend(proc: AcpProcess | undefined): boolean {
  return Boolean(proc?.supportsSystemPromptAppend())
}

export function procNeedsProcessPerSessionFallback(proc: AcpProcess | undefined): boolean {
  if (!proc) return false
  return needsAcpProcessPerSessionFallback(proc.agentCapabilities, proc.agentVersion)
}

export function procPromptMediaCapabilities(proc: AcpProcess | undefined): AcpPromptMediaCapabilities {
  if (!proc) return {}
  const audio = proc.supportsAudioPrompt()
  const multimodalResource = proc.supportsMultimodalResourcePrompt()
  return {
    audio,
    video: multimodalResource,
    pdf: multimodalResource,
  }
}
