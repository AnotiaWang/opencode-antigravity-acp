import { randomUUID } from "node:crypto"
import type {
  JSONObject,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import {
  extractAcpTurnUsage,
  type AcpDiscoveredModel,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import type {
  AgyUsageDeltaWithCursor,
  DecodedGenMetadataUsage,
  readAgyToolStep,
} from "./agy-usage-db.js"
import {
  acpFinishReason,
  steeredFinishReason,
  type ActiveTurn,
  type BridgeSession,
  type PromptUsage,
  type StreamedUsage,
} from "./bridge-types.js"
import {
  DEFAULT_CONTEXT_LIMIT,
  resolveModelLimits,
  type ResolvedPluginConfig,
} from "./config.js"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"

export interface BridgeUsageHost {
  readonly getCatalog: () => readonly AcpDiscoveredModel[]
  readonly pluginConfig: ResolvedPluginConfig
  readonly readUsageDbDeltaWithCursor: (
    acpSessionId: string,
    baselineMaxIdx: number | undefined,
  ) => AgyUsageDeltaWithCursor | undefined
  readonly readLatestContextUsage?: (
    acpSessionId: string,
  ) => { readonly idx: number; readonly usage: DecodedGenMetadataUsage } | undefined
  readonly readToolStep: typeof readAgyToolStep
  readonly didNativeCheckpointAdvance?: (s: BridgeSession, acpSessionId: string) => boolean
  readonly notifyChanged: (sessionID: string) => void
}

export interface FinalizeTurnStopHost extends BridgeUsageHost {
  readonly drainTurnPendingResources: (turn: ActiveTurn, message: string) => void
  readonly closeOpenBlocks: (turn: ActiveTurn) => void
  readonly finishUnconfirmedNativeTools: (turn: ActiveTurn) => void
  readonly emitPart: (turn: ActiveTurn, part: LanguageModelV3StreamPart) => void
  readonly detachController: (
    turn: ActiveTurn,
  ) => ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
  readonly flushDeferredNativeCompact: (s: BridgeSession) => void
}

/**
 * Merges two ACP `session/prompt` usage payloads using OpenCode / ClaudeAISDK
 * context-window semantics:
 * - `inputTokens` / `cachedReadTokens` / `cachedWriteTokens`: taken from the
 *   **latest** step (`next` when it carries positive input, else `prev`) so
 *   retries/continuations never multiply context occupancy.
 * - `outputTokens` / `thoughtTokens`: **summed** across steps.
 */
export function mergePromptUsage(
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

export function hasPromptUsageMetrics(raw?: AcpPromptResult["usage"]): boolean {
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

/** Each session/prompt starts its own cumulative counters, even within one host turn. */
export function beginPromptUsage(turn: ActiveTurn, previous?: PromptUsage): PromptUsage {
  if (previous) previous.streamSnapshot = turn.streamedUsage?.snapshot
  if (turn.streamedUsage) turn.streamedUsage.snapshot = undefined
  turn.lastUsageUpdate = undefined
  const current: PromptUsage = {}
  turn.promptUsages.push(current)
  return current
}

export function recordPromptResultUsage(
  turn: ActiveTurn,
  prompt: PromptUsage,
  usage: NonNullable<AcpPromptResult["usage"]>,
  older: boolean,
): void {
  prompt.result = usage
  turn.promptResult = {
    stopReason: turn.promptResult?.stopReason,
    usage: older ? mergePromptUsage(usage, turn.promptResult?.usage) : mergePromptUsage(turn.promptResult?.usage, usage),
  }
}

/** An earlier response may omit its counters. A large SQLite total alone
 * cannot prove overlap: require matching generation counters at the end. */
function matchesGenerationSuffix(rows: NonNullable<PromptUsage["relayed"]>, usage: NonNullable<PromptUsage["result"]>): boolean {
  const expected = buildUsage(usage)
  let sum: AcpPromptResult["usage"]
  for (let i = rows.length - 1; i >= 0; i--) {
    sum = sumPromptUsage(sum, rows[i])
    const actual = buildUsage(sum)
    if (actual.inputTokens.noCache === expected.inputTokens.noCache &&
        (actual.inputTokens.cacheRead ?? 0) === (expected.inputTokens.cacheRead ?? 0) &&
        actual.outputTokens.total === expected.outputTokens.total &&
        (actual.outputTokens.reasoning ?? 0) === (expected.outputTokens.reasoning ?? 0)) return true
  }
  return false
}

function unreportedUsage(
  turn: ActiveTurn,
  latest: NonNullable<AcpPromptResult["usage"]>,
): NonNullable<AcpPromptResult["usage"]> {
  // SQLite can lag several RPCs. Deduct each slice from all preceding replies
  // in dispatch order, never from a prompt that had not started at that step.
  let tail: NonNullable<AcpPromptResult["usage"]> = {}
  let missingReply = false
  for (const prompt of turn.promptUsages) {
    const earlier = tail
    if (prompt.result) tail = sumPromptUsage(tail, prompt.result)!
    else missingReply = true
    if (!prompt.relayed) continue
    const reported = prompt.relayed.reduce((sum, row) => sumPromptUsage(sum, row)!)
    // A missing predecessor may have committed only after this RPC started.
    // Keep the new reply intact unless the rows actually account for it.
    tail = missingReply && prompt.result && !matchesGenerationSuffix(prompt.relayed, prompt.result)
      ? sumPromptUsage(subtractPromptUsage(earlier, reported), prompt.result)!
      : subtractPromptUsage(tail, reported)
    missingReply = false
  }
  // A delayed row may belong to any earlier prompt. Only the latest unreported
  // window contributes input occupancy; output and reasoning remain additive.
  const window = buildUsage(latest).inputTokens
  const inputTokens = Math.min(tail.inputTokens ?? 0, window.noCache ?? 0)
  const cachedReadTokens = Math.min(tail.cachedReadTokens ?? 0, window.cacheRead ?? 0)
  const cachedWriteTokens = Math.min(tail.cachedWriteTokens ?? 0, window.cacheWrite ?? 0)
  return { ...tail, inputTokens, cachedReadTokens, cachedWriteTokens,
    totalTokens: inputTokens + cachedReadTokens + cachedWriteTokens + (tail.outputTokens ?? 0) }
}

export function recordStreamedUsage(turn: ActiveTurn, update: AcpSessionUpdate): void {
  // Once SQLite billed a relay, its cursor owns the remaining rows.
  if (turn.sqliteRelayed) return
  // session/update carries no prompt ID. During native overlap only the RPC
  // replies can safely attribute cumulative counters to the right snapshot.
  if (turn.promptUsages.filter(p => !p.settled).length > 1) return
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

export function finishStreamedPrompt(
  stream: StreamedUsage,
  usage: NonNullable<AcpPromptResult["usage"]>,
  snapshot: StreamedUsage["snapshot"],
  older: boolean,
): void {
  // The reply normally repeats the last snapshot. If an update was lost, only
  // add the unreported tail. The previous call's window cannot bound this one.
  const tail = snapshot ? subtractPromptUsage(usage, snapshot) : usage
  if (hasPromptUsageMetrics(tail)) stream.pending = older ? mergePromptUsage(tail, stream.pending) : mergePromptUsage(stream.pending, tail)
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

function suppressInputOccupancy(usage: LanguageModelV3Usage): LanguageModelV3Usage {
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

function resolveContextWindowLimit(
  host: Pick<BridgeUsageHost, "getCatalog" | "pluginConfig">,
  s: BridgeSession,
): number {
  const modelId = s.lastOpenCodeModelId ?? s.lastModelId
  const catalog = host.getCatalog()
  const matched = modelId
    ? catalog.find(
        (m) =>
          m.id === modelId ||
          m.defaultAcpModelId === modelId ||
          m.variants.some((v) => v.acpModelId === modelId),
      )
    : undefined
  return modelId
    ? resolveModelLimits(matched ?? { id: modelId }, host.pluginConfig).context
    : host.pluginConfig.contextLimit ?? DEFAULT_CONTEXT_LIMIT
}

export function handleUsageUpdate(
  host: BridgeUsageHost,
  s: BridgeSession,
  update: AcpSessionUpdate,
): void {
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

  const size = rawSize ?? s.contextUsage?.size ?? resolveContextWindowLimit(host, s)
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
  host.notifyChanged(s.sessionID)
}

function updateSessionContextFromGenMetadata(
  host: BridgeUsageHost,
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

  const size = s.contextUsage?.size ?? resolveContextWindowLimit(host, s)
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
    host.notifyChanged(s.sessionID)
  }
}

export function observeToolStep(
  host: BridgeUsageHost,
  s: BridgeSession,
  turn: ActiveTurn,
  callId: string,
): JSONObject | undefined {
  const acpSid = turn.acpSessionId ?? s.acpSessionId
  if (!acpSid) return
  try {
    const step = host.readToolStep(acpSid, callId)
    // A row may not have committed yet. The latest measurement can update
    // live state, but only a verified call→generation link belongs on a tool.
    const round = step?.generation ?? host.readLatestContextUsage?.(acpSid)
    if (step?.background && (!step.generation || step.generation.idx > (turn.usageDbBaselineMaxIdx ?? -1))) {
      ;(turn.backgroundCommands ??= new Set()).add(callId)
    }
    if (!round || round.idx <= (turn.usageDbBaselineMaxIdx ?? -1)) return
    const { idx, usage } = round
    const used = usage.inputTokens + usage.cachedReadTokens
    if (used <= 0) return
    if (idx > (turn.liveGenerationIndex ?? -1)) {
      turn.liveGenerationIndex = idx
      updateSessionContextFromGenMetadata(host, s, usage, true, idx)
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
function maybeClearOverflowSuppressionOnCheckpoint(
  host: BridgeUsageHost,
  s: BridgeSession,
  turn: ActiveTurn,
  acpSid: string | undefined,
): void {
  if (!turn.suppressContextOverflowUsage || !acpSid || s.acpSessionId !== acpSid ||
    (turn.acpGeneration !== undefined && s.startGeneration !== turn.acpGeneration)) return
  if (host.didNativeCheckpointAdvance?.(s, acpSid)) {
    turn.suppressContextOverflowUsage = false
    s.pendingNativeCompact = false
    if (!s.compaction?.foreign) s.pendingCompactHandoff = false
  }
}

export function consumeIntermediateStepUsage(
  host: BridgeUsageHost,
  s: BridgeSession,
  turn: ActiveTurn,
): LanguageModelV3Usage {
  const acpSid = turn.acpSessionId ?? s.acpSessionId
  maybeClearOverflowSuppressionOnCheckpoint(host, s, turn, acpSid)
  const cursor = turn.usageDbCursorMaxIdx ?? turn.usageDbBaselineMaxIdx
  const stream = turn.streamedUsage
  let delta: AgyUsageDeltaWithCursor | undefined
  if (!stream?.relayed && acpSid && cursor !== undefined) {
    try {
      delta = host.readUsageDbDeltaWithCursor(acpSid, cursor)
    } catch {}
  }
  if (!delta || !hasPromptUsageMetrics(delta.usage)) {
    if (!stream?.pending) return buildUsage()
    // A late SQLite commit can contain the very same calls. Never replay it.
    stream.relayed = true
    const usage = buildUsage(stream.pending)
    stream.pending = undefined
    return turn.suppressContextOverflowUsage ? suppressInputOccupancy(usage) : usage
  }
  turn.streamedUsage = undefined
  turn.usageDbCursorMaxIdx = delta.maxIdx
  if (delta.maxIdx >= (turn.liveGenerationIndex ?? -1)) {
    turn.liveGenerationIndex = delta.maxIdx
    updateSessionContextFromGenMetadata(host, s, delta.usage, true, delta.maxIdx)
  }
  turn.sqliteRelayed = true
  const prompt = turn.promptUsages.at(-1)!
  const rows = prompt.relayed ??= []
  if (delta.generations?.length) {
    for (const row of delta.generations) rows.push(row)
  } else rows.push(delta.sumUsage ?? delta.usage)
  // The host owns the window, buffer and background lead. Even a large
  // measurement is useful until the host actually replaces its history.
  const built = buildUsage(delta.usage)
  return turn.suppressContextOverflowUsage ? suppressInputOccupancy(built) : built
}

export function resolveTurnUsage(
  host: BridgeUsageHost,
  s: BridgeSession,
  turn: ActiveTurn,
): LanguageModelV3Usage {
  const acpSid = turn.acpSessionId ?? s.acpSessionId
  maybeClearOverflowSuppressionOnCheckpoint(host, s, turn, acpSid)
  const finishUsage = (raw?: AcpPromptResult["usage"]): LanguageModelV3Usage => {
    const built = buildUsage(raw)
    return turn.suppressContextOverflowUsage ? suppressInputOccupancy(built) : built
  }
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
      dbDelta = host.readUsageDbDeltaWithCursor(acpSid, cursor)?.usage
    } catch {
      dbDelta = undefined
    }
    if (hasPromptUsageMetrics(dbDelta)) {
      updateSessionContextFromGenMetadata(host, s, dbDelta, false)
      return finishUsage(dbDelta)
    }
  }

  if (turn.streamedUsage?.pending) return finishUsage(turn.streamedUsage.pending)
  const rpcUsage = turn.promptResult?.usage
  if (rpcUsage && hasPromptUsageMetrics(rpcUsage) && (!turn.sqliteRelayed || turn.promptSettled)) {
    let raw = turn.sqliteRelayed ? unreportedUsage(turn, rpcUsage) : rpcUsage
    if (turn.nativeToolCallCount > 0 && turn.lastUsageUpdate && turn.lastUsageUpdate.used > 0) {
      raw = capInputUsageToContextOccupancy(raw, turn.lastUsageUpdate.used)
    }
    return finishUsage(raw)
  }
  return buildUsage()
}

export function finalizeTurnStop(
  host: FinalizeTurnStopHost,
  s: BridgeSession,
  turn: ActiveTurn,
): void {
  const pendingSteer = Boolean(turn.pendingSteers?.size)
  const hasUnsentQueuedInput = Boolean(turn.queuedInput)
  turn.finished = true
  turn.pendingSteers?.clear()
  host.drainTurnPendingResources(turn, "Turn ended before OpenCode tool dispatch.")

  host.closeOpenBlocks(turn)
  host.finishUnconfirmedNativeTools(turn)

  // If a deferred steer was armed and the prompt settled before this step
  // emitted any visible text or tool calls, close with `tool-calls/steered`
  // so OpenCode does not misclassify the step as `EmptyResponse` and stall inbox promotion.
  // If queuedInput was preserved for the next turn without being sent to agy,
  // also close as steered and skip forkCheckpoint/forkPoint so native fork or
  // revert never points past an unsent user message.
  const steeredEmpty = pendingSteer && !turn.stepHasVisibleOutput
  const steeredUnsent = pendingSteer && hasUnsentQueuedInput
  const stopReason = turn.promptResult?.stopReason
  let checkpoint: string | undefined
  if (!steeredEmpty && !hasUnsentQueuedInput && !turn.unsentSteer && stopReason === "end_turn" && !turn.sentHandoff && !turn.sawTrajectoryDesyncError &&
    !s.pendingDesyncReset && !s.lostAcpSessionId && s.proc &&
    turn.acpSessionId && s.acpSessionId === turn.acpSessionId &&
    turn.acpGeneration === s.startGeneration && s.activeTurn === turn) {
    checkpoint = randomUUID()
    s.completedAcpTurn = { proc: s.proc, acpSessionId: turn.acpSessionId, generation: s.startGeneration, checkpoint }
  }
  const forkPoint = checkpoint && turn.forkMessageId && turn.acpSessionId
    ? { sessionId: turn.acpSessionId, messageId: turn.forkMessageId } : undefined

  host.emitPart(turn, {
    type: "finish",
    finishReason: steeredEmpty || steeredUnsent
      ? steeredFinishReason(Boolean(turn.stepHasVisibleOutput))
      : acpFinishReason(stopReason),
    usage: resolveTurnUsage(host, s, turn),
    // OpenCode stores finish provider metadata in the assistant's native data.
    providerMetadata: {
      [ACP_PROVIDER_ID]: { acp: true, ...(checkpoint ? { forkCheckpoint: checkpoint } : {}), ...(forkPoint ? { forkPoint } : {}) },
    },
  })

  const ctrl = host.detachController(turn)
  try {
    ctrl?.close()
  } catch {}
  if (s.activeTurn === turn) {
    s.activeTurn = undefined
  }
  if (s.pendingNativeCompact) {
    host.flushDeferredNativeCompact(s)
  }
  host.notifyChanged(s.sessionID)
}
