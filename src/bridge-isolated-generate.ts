import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  AgyNotFoundError,
  extractAcpTurnUsage,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
} from "./acp-client.js"
import type { AgyUsageDeltaWithCursor } from "./agy-usage-db.js"
import {
  acpFinishReason,
  closeStreamReasoningBlock,
  closeStreamTextBlock,
  emitStreamReasoningDelta,
  emitStreamTextDelta,
  isGlobalBreakerError,
  PluginDisposedError,
  procPromptMediaCapabilities,
  quotaBucketForModel,
  type CooldownBucket,
  type StreamBlockState,
} from "./bridge-types.js"
import { buildUsage, hasPromptUsageMetrics } from "./bridge-usage.js"
import type { ResolvedPluginConfig } from "./config.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractUpstreamApiErrorChunk,
  separateAdjacentTextBlocks,
} from "./history-sanitizer.js"

export interface BridgeIsolatedGenerateHost {
  readonly ctx: Plugin.Context
  readonly defaultCwd: string
  readonly pluginConfig: ResolvedPluginConfig
  readonly getCatalog: () => readonly AcpDiscoveredModel[]
  readonly isDisposed: () => boolean
  readonly isReloadDraining: () => boolean
  readonly loadPersistedCooldown: () => Promise<void>
  readonly cooldownForModel: (modelID: string) => { readonly until: number; readonly reason: string } | undefined
  readonly tripCircuitBreaker: (
    reason: string,
    bucket?: CooldownBucket,
  ) => { readonly until: number; readonly reason: string }
  readonly getSessionCwd: (sessionID: string) => string | undefined
  readonly createProc: (options: AcpProcessOptions) => AcpProcess
  readonly trackActiveProc: (proc: AcpProcess) => void
  readonly markProcIntentionallyDisposed: (proc: AcpProcess) => void
  readonly disposeSupersededProc: (proc: AcpProcess) => Promise<void>
  readonly authenticateProc: (proc: AcpProcess) => Promise<void>
  readonly capturePlanTier: (response: unknown) => void
  readonly applyAcpModelTarget: (
    proc: AcpProcess,
    acpSessionId: string,
    target: ReturnType<typeof resolveAcpModelTarget>,
  ) => Promise<string>
  readonly readUsageDbBaseline: (acpSessionId: string) => number | undefined
  readonly readUsageDbDeltaWithCursor: (
    acpSessionId: string,
    baselineMaxIdx: number | undefined,
  ) => AgyUsageDeltaWithCursor | undefined
}

export function createImmediateTextStream(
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

export function createDisposedStream(): ReadableStream<LanguageModelV3StreamPart> {
  return createImmediateTextStream(
    "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
    "plugin_disposed",
  )
}

export function createCooldownStream(cooldown: {
  readonly until: number
  readonly reason: string
}): ReadableStream<LanguageModelV3StreamPart> {
  const secs = Math.ceil((cooldown.until - Date.now()) / 1000)
  return createImmediateTextStream(
    `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${cooldown.reason}) to protect your account from retry loops.`,
    "circuit_open",
  )
}

/**
 * Executes a transient `kind: "generate"` or sessionless request in a
 * dedicated, short-lived `agy acp` session without touching or mutating any
 * main session's `acpSessionId`, `activeTurn`, `contextSnapshot`, or storage.
 */
export async function runIsolatedGenerateStream(
  host: BridgeIsolatedGenerateHost,
  input: {
    readonly modelID: string
    readonly variant?: string
    readonly parentSessionID?: string
    readonly options: LanguageModelV3CallOptions
  },
): Promise<{ readonly stream: ReadableStream<LanguageModelV3StreamPart> }> {
  const { modelID, variant, parentSessionID, options } = input
  options.abortSignal?.throwIfAborted()
  if (host.isDisposed() || host.isReloadDraining()) {
    return { stream: createDisposedStream() }
  }

  await host.loadPersistedCooldown()
  const activeCooldown = host.cooldownForModel(modelID)
  if (activeCooldown) {
    return { stream: createCooldownStream(activeCooldown) }
  }

  let cwd = parentSessionID ? host.getSessionCwd(parentSessionID) : undefined
  if (!cwd && parentSessionID) {
    try {
      const info = (await Effect.runPromise(
        host.ctx.session.get({ sessionID: parentSessionID as Parameters<typeof host.ctx.session.get>[0]["sessionID"] }),
      )) as { readonly location?: { readonly directory?: unknown }; readonly directory?: unknown } | undefined
      const dir = info?.location?.directory ?? info?.directory
      if (typeof dir === "string" && dir.trim().length > 0) {
        cwd = dir.trim()
      }
    } catch {}
  }
  cwd = cwd || host.defaultCwd

  const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length

  let streamController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
  const blockState: StreamBlockState = { partSeq: 0 }
  let finished = false
  let acpSessionId: string | undefined
  let streamedUsage: AcpPromptResult["usage"]

  const emitIsolated = (part: LanguageModelV3StreamPart) => {
    try {
      streamController?.enqueue(part)
    } catch {}
  }
  const closeOpen = () => {
    if (!streamController) return
    closeStreamReasoningBlock(blockState, emitIsolated)
    closeStreamTextBlock(blockState, emitIsolated)
  }

  const proc = host.createProc({
    cwd,
    dangerouslySkipPermissions: false,
    sandbox: host.pluginConfig.sandbox,
    ...(host.pluginConfig.processPerSession ? { processPerSession: true } : {}),
    onUpdate: (sid, update) => {
      if (finished || !streamController) return
      if (update.sessionUpdate === "usage_update") {
        if (sid === acpSessionId) {
          const next = extractAcpTurnUsage(update)
          if (next && next.totalTokens > (streamedUsage?.totalTokens ?? 0)) streamedUsage = next
        }
        return
      }
      const content = update.content
      const text =
        content && !Array.isArray(content) && typeof (content as { readonly text?: unknown }).text === "string"
          ? (content as { readonly text: string }).text
          : ""
      if (!text) return
      if (update.sessionUpdate === "agent_thought_chunk") {
        emitStreamReasoningDelta(blockState, emitIsolated, text)
        return
      }
      if (update.sessionUpdate === "agent_message_chunk") {
        const apiErrorText = extractUpstreamApiErrorChunk(text, blockState.textStreamState)
        if (apiErrorText) {
          finished = true
          const bucket = isGlobalBreakerError(apiErrorText) ? "global" : quotaBucketForModel(modelID)
          const rec = host.tripCircuitBreaker(apiErrorText, bucket)
          if (acpSessionId && !proc.isClosed) {
            try {
              proc.cancel(acpSessionId)
            } catch {}
          }
          closeOpen()
          emitIsolated({
            type: "error",
            error: new Error(
              `Antigravity ACP halted generate immediately after upstream error (${rec.reason}).`,
            ),
          })
          try {
            streamController.close()
          } catch {}
          streamController = undefined
          if (!proc.isClosed && typeof proc.killImmediate === "function") {
            try {
              proc.killImmediate()
            } catch {}
          }
          void runCleanup()
          return
        }
        emitStreamTextDelta(blockState, emitIsolated, text)
      }
    },
    onPermissionRequest: async () => ({ outcome: "cancelled" }),
    onElicitation: async () => ({ action: "cancel" }),
  })
  host.trackActiveProc(proc)

  const cleanupProc = async () => {
    host.markProcIntentionallyDisposed(proc)
    const sidToClose = acpSessionId
    acpSessionId = undefined
    if (sidToClose && !proc.isClosed) {
      try {
        await proc.closeSession(sidToClose)
      } catch {}
    }
    await host.disposeSupersededProc(proc)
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
        proc.cancel(acpSessionId)
      } catch {}
    }
    void runCleanup()
  }
  options.abortSignal?.addEventListener("abort", onStartupAbort, { once: true })

  let promptBlocks: AcpContentBlock[]
  try {
    await proc.initialize()
    if (host.isDisposed()) throw new PluginDisposedError()
    options.abortSignal?.throwIfAborted()
    const mediaCapabilities = procPromptMediaCapabilities(proc)
    promptBlocks =
      nonSystemTurnCount > 1
        ? buildTextOnlyHandoffPromptBlocks(options.prompt, {
            maxChars: 16_000,
            mediaCapabilities,
          })
        : buildThinAcpPromptBlocks(options.prompt, { mediaCapabilities })
    await host.authenticateProc(proc)
    if (host.isDisposed()) throw new PluginDisposedError()
    options.abortSignal?.throwIfAborted()

    const res = await proc.newSession({ cwd, mcpServers: [] })
    host.capturePlanTier(res)
    if (!res?.sessionId) {
      throw new Error("empty sessionId from isolated ACP generate session")
    }
    acpSessionId = String(res.sessionId)

    const target = resolveAcpModelTarget(host.getCatalog(), modelID, variant)
    await host.applyAcpModelTarget(proc, acpSessionId, target)
    if (host.isDisposed()) throw new PluginDisposedError()
    options.abortSignal?.throwIfAborted()
  } catch (err) {
    await runCleanup()
    if (startupAborted || options.abortSignal?.aborted) {
      throw options.abortSignal?.reason ?? (err instanceof Error ? err : new Error("Aborted"))
    }
    if (err instanceof PluginDisposedError || host.isDisposed()) {
      return { stream: createDisposedStream() }
    }
    if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        stream: createImmediateTextStream(msg, "agy_unavailable"),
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
          try {
            proc.cancel(acpSessionId)
          } catch {}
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
        isolatedUsageBaseline = host.readUsageDbBaseline(activeSid)
      } catch {
        isolatedUsageBaseline = undefined
      }
      proc
        .prompt(activeSid, separateAdjacentTextBlocks(promptBlocks))
        .then((promptRes) => {
          if (finished) return
          finished = true
          closeOpen()
          let resolvedRawUsage = hasPromptUsageMetrics(promptRes?.usage)
            ? promptRes?.usage
            : undefined
          if (!resolvedRawUsage && isolatedUsageBaseline !== undefined) {
            try {
              const dbDelta = host.readUsageDbDeltaWithCursor(activeSid, isolatedUsageBaseline)?.usage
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
            host.tripCircuitBreaker(error.message, bucket)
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
          try {
            proc.cancel(acpSessionId)
          } catch {}
        }
      }
      streamController = undefined
      return runCleanup()
    },
  })

  return { stream }
}
