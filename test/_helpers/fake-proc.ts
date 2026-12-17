import {
  MIN_AGY_FAMILY_DEFAULT_EFFORT_VERSION,
  MIN_AGY_NATIVE_COMPACT_VERSION,
  MIN_AGY_NATIVE_USAGE_VERSION,
  isAgyVersionAtLeast,
  supportsAcpAudioPrompt,
  supportsAcpMultimodalResourcePrompt,
  supportsAcpSystemPromptAppend,
  type AcpAgentCapabilities,
  type AcpContentBlock,
  type AcpElicitationRequestParams,
  type AcpPermissionRequestParams,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../../src/acp-client.js"
import { deferred, type Deferred } from "./async.js"

export type AcpSessionLaunchParams = Parameters<AcpProcess["newSession"]>[0]
export type AcpResumeSessionParams = Parameters<AcpProcess["resumeSession"]>[0]
export type AcpForkSessionParams = Parameters<AcpProcess["forkSession"]>[0]
export type AcpPromptOptions = Parameters<AcpProcess["prompt"]>[2]

type PublicAcpProcess = {
  [K in keyof AcpProcess]: AcpProcess[K]
}

export interface FakeProcPromptCall {
  readonly sid: string
  readonly sessionId: string
  readonly blocks: readonly AcpContentBlock[]
  readonly options?: AcpPromptOptions
}

export interface FakeProcExtras {
  isClosed: boolean
  disposed: boolean
  planTier: string | null
  agentCapabilities: AcpAgentCapabilities | undefined
  agentVersion: string | undefined
  readonly newSessionCalls: AcpSessionLaunchParams[]
  readonly resumeSessionCalls: AcpResumeSessionParams[]
  readonly forkSessionCalls: AcpForkSessionParams[]
  readonly setModelCalls: Array<{ readonly sid: string; readonly modelId: string }>
  readonly setModeCalls: Array<{ readonly sid: string; readonly mode: string }>
  readonly setConfigOptionCalls: Array<{
    readonly sid: string
    readonly configId: string
    readonly value: string
  }>
  readonly promptCalls: FakeProcPromptCall[]
  readonly cancelCalls: string[]
  readonly notifyCancelCalls: string[]
  readonly closeSessionCalls: string[]
  readonly notifyCalls: Array<{ readonly method: string; readonly params: unknown }>
  readonly requestCalls: Array<{
    readonly method: string
    readonly params: unknown
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }>
}

export type FakeProc = AcpProcess & FakeProcExtras

export interface FakeProcOverrides {
  readonly opts?: AcpProcessOptions
  readonly sessionId?: string
  readonly sessionIdPrefix?: string
  readonly planTier?: string | null
  readonly agentVersion?: string
  readonly agentCapabilities?: AcpAgentCapabilities
  readonly supportsAppend?: boolean
  readonly failResume?: boolean | string
  readonly availableCommands?: ReadonlyArray<{ readonly name: string; readonly description?: string }>
  // Capability method overrides
  readonly supportsSystemPromptAppend?: () => boolean
  readonly supportsSessionFork?: () => boolean
  readonly supportsNativeCompactVersion?: () => boolean
  readonly supportsFamilyDefaultEffort?: () => boolean
  readonly supportsNativeUsageVersion?: () => boolean
  readonly supportsAudioPrompt?: () => boolean
  readonly supportsMultimodalResourcePrompt?: () => boolean
  // Direct RPC method overrides
  readonly request?: <T = any>(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<T>
  readonly notify?: (method: string, params: unknown) => void
  readonly initialize?: () => Promise<any>
  readonly authenticate?: () => Promise<any | undefined>
  readonly newSession?: (params: AcpSessionLaunchParams) => Promise<any>
  readonly resumeSession?: (params: AcpResumeSessionParams) => Promise<any>
  readonly forkSession?: (params: AcpForkSessionParams) => Promise<any>
  readonly setModel?: (sessionId: string, modelId: string) => Promise<any>
  readonly setMode?: (sessionId: string, modeId: string) => Promise<any>
  readonly setConfigOption?: (sessionId: string, configId: string, value: string) => Promise<any>
  readonly prompt?: (
    sessionId: string,
    blocks: readonly AcpContentBlock[],
    options?: AcpPromptOptions,
  ) => Promise<AcpPromptResult>
  readonly notifyCancel?: (sessionId: string) => void
  readonly cancel?: (sessionId: string) => Promise<boolean>
  readonly killImmediate?: () => void
  readonly closeSession?: (sessionId: string) => Promise<any>
  readonly dispose?: () => Promise<void>
  // Hook callbacks (keep automatic call tracking)
  readonly onInitialize?: () => Promise<any> | any
  readonly onAuthenticate?: () => Promise<any> | any
  readonly onNewSession?: (params: AcpSessionLaunchParams) => Promise<any> | any
  readonly onResumeSession?: (params: AcpResumeSessionParams) => Promise<any> | any
  readonly onForkSession?: (params: AcpForkSessionParams) => Promise<any> | any
  readonly onSetModel?: (sessionId: string, modelId: string) => Promise<any> | any
  readonly onSetMode?: (sessionId: string, modeId: string) => Promise<any> | any
  readonly onSetConfigOption?: (sessionId: string, configId: string, value: string) => Promise<any> | any
  readonly onPrompt?: (
    sessionId: string,
    blocks: readonly AcpContentBlock[],
    options?: AcpPromptOptions,
  ) => Promise<AcpPromptResult> | AcpPromptResult
  readonly onCancel?: (sessionId: string) => Promise<boolean | void> | boolean | void
  readonly onNotifyCancel?: (sessionId: string) => void
  readonly onCloseSession?: (sessionId: string) => Promise<any> | any
  readonly onDispose?: () => Promise<void> | void
}

/**
 * Creates a fake `AcpProcess` implementing all live public `AcpProcess` methods
 * and getters by default, with automatic call tracking and flexible overrides.
 */
export function createFakeProc(overrides: FakeProcOverrides = {}): FakeProc {
  const newSessionCalls: AcpSessionLaunchParams[] = []
  const resumeSessionCalls: AcpResumeSessionParams[] = []
  const forkSessionCalls: AcpForkSessionParams[] = []
  const setModelCalls: FakeProcExtras["setModelCalls"] = []
  const setModeCalls: FakeProcExtras["setModeCalls"] = []
  const setConfigOptionCalls: FakeProcExtras["setConfigOptionCalls"] = []
  const promptCalls: FakeProcPromptCall[] = []
  const cancelCalls: string[] = []
  const notifyCancelCalls: string[] = []
  const closeSessionCalls: string[] = []
  const notifyCalls: FakeProcExtras["notifyCalls"] = []
  const requestCalls: FakeProcExtras["requestCalls"] = []

  let seq = 0
  const prefix = overrides.sessionIdPrefix ?? "acp-sess-"

  const initialCaps: AcpAgentCapabilities | undefined =
    overrides.agentCapabilities !== undefined
      ? overrides.agentCapabilities
      : overrides.supportsAppend === true
        ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
        : overrides.supportsAppend === false
          ? {}
          : undefined

  const emitInitialCommands = (sid: string) => {
    if (overrides.availableCommands !== undefined) {
      overrides.opts?.onUpdate?.(sid, {
        sessionUpdate: "available_commands_update",
        availableCommands: overrides.availableCommands,
      })
    }
  }

  const impl: PublicAcpProcess & FakeProcExtras = {
    isClosed: false,
    disposed: false,
    planTier: overrides.planTier ?? null,
    agentCapabilities: initialCaps,
    agentVersion: overrides.agentVersion,
    newSessionCalls,
    resumeSessionCalls,
    forkSessionCalls,
    setModelCalls,
    setModeCalls,
    setConfigOptionCalls,
    promptCalls,
    cancelCalls,
    notifyCancelCalls,
    closeSessionCalls,
    notifyCalls,
    requestCalls,

    supportsSystemPromptAppend(): boolean {
      if (overrides.supportsSystemPromptAppend) return overrides.supportsSystemPromptAppend()
      if (overrides.supportsAppend !== undefined) return overrides.supportsAppend
      return supportsAcpSystemPromptAppend(impl.agentCapabilities)
    },

    supportsSessionFork(): boolean {
      if (overrides.supportsSessionFork) return overrides.supportsSessionFork()
      const capabilities = impl.agentCapabilities
      return [
        capabilities?.sessionCapabilities?.fork,
        capabilities?.session_capabilities?.fork,
      ].some((fork) => fork !== null && typeof fork === "object" && !Array.isArray(fork))
    },

    supportsNativeCompactVersion(): boolean {
      if (overrides.supportsNativeCompactVersion) return overrides.supportsNativeCompactVersion()
      return isAgyVersionAtLeast(impl.agentVersion, MIN_AGY_NATIVE_COMPACT_VERSION)
    },

    supportsFamilyDefaultEffort(): boolean {
      if (overrides.supportsFamilyDefaultEffort) return overrides.supportsFamilyDefaultEffort()
      return isAgyVersionAtLeast(impl.agentVersion, MIN_AGY_FAMILY_DEFAULT_EFFORT_VERSION)
    },

    supportsNativeUsageVersion(): boolean {
      if (overrides.supportsNativeUsageVersion) return overrides.supportsNativeUsageVersion()
      return isAgyVersionAtLeast(impl.agentVersion, MIN_AGY_NATIVE_USAGE_VERSION)
    },

    supportsAudioPrompt(): boolean {
      if (overrides.supportsAudioPrompt) return overrides.supportsAudioPrompt()
      return supportsAcpAudioPrompt(impl.agentCapabilities)
    },

    supportsMultimodalResourcePrompt(): boolean {
      if (overrides.supportsMultimodalResourcePrompt) {
        return overrides.supportsMultimodalResourcePrompt()
      }
      return supportsAcpMultimodalResourcePrompt(impl.agentCapabilities, impl.agentVersion)
    },

    async request<T = any>(
      method: string,
      params: unknown,
      timeoutMs?: number,
      signal?: AbortSignal,
    ): Promise<T> {
      if (overrides.request) return overrides.request<T>(method, params, timeoutMs, signal)
      requestCalls.push({ method, params, timeoutMs, signal })
      return {} as T
    },

    notify(method: string, params: unknown): void {
      if (overrides.notify) {
        overrides.notify(method, params)
        return
      }
      notifyCalls.push({ method, params })
    },

    async initialize(): Promise<any> {
      if (overrides.initialize) return overrides.initialize()
      if (overrides.onInitialize) return overrides.onInitialize()
      return {
        protocolVersion: 1,
        ...(impl.agentVersion ? { agentInfo: { version: impl.agentVersion } } : {}),
        ...(impl.agentCapabilities !== undefined ? { agentCapabilities: impl.agentCapabilities } : {}),
      }
    },

    async authenticate(): Promise<any | undefined> {
      if (overrides.authenticate) return overrides.authenticate()
      if (overrides.onAuthenticate) return overrides.onAuthenticate()
      return {}
    },

    async newSession(params: AcpSessionLaunchParams): Promise<any> {
      if (overrides.newSession) return overrides.newSession(params)
      newSessionCalls.push(params)
      const custom = overrides.onNewSession ? await overrides.onNewSession(params) : undefined
      const sid =
        (custom && typeof custom === "object" && typeof custom.sessionId === "string"
          ? custom.sessionId
          : undefined) ??
        overrides.sessionId ??
        `${prefix}${++seq}`
      emitInitialCommands(sid)
      if (custom !== undefined) return custom
      return {
        sessionId: sid,
        ...(impl.planTier ? { _meta: { antigravity: { tier: { name: impl.planTier } } } } : {}),
      }
    },

    async resumeSession(params: AcpResumeSessionParams): Promise<any> {
      if (overrides.resumeSession) return overrides.resumeSession(params)
      resumeSessionCalls.push(params)
      if (overrides.onResumeSession) {
        const res = await overrides.onResumeSession(params)
        if (res !== undefined) return res
      }
      if (overrides.failResume) {
        throw new Error(
          typeof overrides.failResume === "string"
            ? overrides.failResume
            : "Session not found (-32002)",
        )
      }
      emitInitialCommands(params.sessionId)
      return { sessionId: params.sessionId }
    },

    async forkSession(params: AcpForkSessionParams): Promise<any> {
      if (overrides.forkSession) return overrides.forkSession(params)
      forkSessionCalls.push(params)
      if (overrides.onForkSession) {
        const res = await overrides.onForkSession(params)
        if (res !== undefined) return res
      }
      return { sessionId: `${prefix}fork-${++seq}` }
    },

    async setModel(sessionId: string, modelId: string): Promise<any> {
      if (overrides.setModel) return overrides.setModel(sessionId, modelId)
      setModelCalls.push({ sid: sessionId, modelId })
      if (overrides.onSetModel) return overrides.onSetModel(sessionId, modelId)
      return {}
    },

    async setMode(sessionId: string, modeId: string): Promise<any> {
      if (overrides.setMode) return overrides.setMode(sessionId, modeId)
      setModeCalls.push({ sid: sessionId, mode: modeId })
      if (overrides.onSetMode) return overrides.onSetMode(sessionId, modeId)
      return {}
    },

    async setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
      if (overrides.setConfigOption) return overrides.setConfigOption(sessionId, configId, value)
      setConfigOptionCalls.push({ sid: sessionId, configId, value })
      if (overrides.onSetConfigOption) {
        return overrides.onSetConfigOption(sessionId, configId, value)
      }
      return {}
    },

    async prompt(
      sessionId: string,
      blocks: readonly AcpContentBlock[],
      options?: AcpPromptOptions,
    ): Promise<AcpPromptResult> {
      if (overrides.prompt) return overrides.prompt(sessionId, blocks, options)
      promptCalls.push({ sid: sessionId, sessionId, blocks, options })
      if (overrides.onPrompt) return overrides.onPrompt(sessionId, blocks, options)
      return { stopReason: "end_turn" }
    },

    notifyCancel(sessionId: string): void {
      if (overrides.notifyCancel) {
        overrides.notifyCancel(sessionId)
        return
      }
      notifyCancelCalls.push(sessionId)
      overrides.onNotifyCancel?.(sessionId)
    },

    async cancel(sessionId: string): Promise<boolean> {
      if (overrides.cancel) return overrides.cancel(sessionId)
      cancelCalls.push(sessionId)
      if (overrides.onCancel) {
        const res = await overrides.onCancel(sessionId)
        if (typeof res === "boolean") return res
      }
      return true
    },

    killImmediate(): void {
      if (overrides.killImmediate) {
        overrides.killImmediate()
        return
      }
      impl.isClosed = true
    },

    async closeSession(sessionId: string): Promise<any> {
      if (overrides.closeSession) return overrides.closeSession(sessionId)
      closeSessionCalls.push(sessionId)
      if (overrides.onCloseSession) return overrides.onCloseSession(sessionId)
      return {}
    },

    async dispose(): Promise<void> {
      if (overrides.dispose) return overrides.dispose()
      impl.disposed = true
      impl.isClosed = true
      await overrides.onDispose?.()
    },
  }

  return impl as unknown as FakeProc
}

export interface DeferredProcPromptCall {
  readonly sid: string
  readonly blocks: readonly AcpContentBlock[]
  readonly settle: Deferred<AcpPromptResult>
}

export interface DeferredProcHandle {
  readonly proc: FakeProc
  readonly opts: AcpProcessOptions
  readonly promptCalls: DeferredProcPromptCall[]
  readonly cancelCalls: string[]
  readonly notifyCancelCalls: string[]
  readonly closeSessionCalls: string[]
  readonly newSessionCalls: AcpSessionLaunchParams[]
  readonly newSessionIds: string[]
  readonly emitUpdate: (sidOrUpdate: string | AcpSessionUpdate, update?: AcpSessionUpdate) => void
  readonly requestPermission: (params: AcpPermissionRequestParams) => Promise<any>
  readonly requestElicitation: (params: AcpElicitationRequestParams) => Promise<any>
}

export interface DeferredProcFactoryOptions {
  readonly sessionIdPrefix?: string
  readonly autoSettleOnCancel?: boolean
  readonly autoSettleOnNotifyCancel?: boolean
  readonly notifyCancelCountsAsCancel?: boolean
  readonly initializeCapabilities?: AcpAgentCapabilities
  readonly onAuthenticate?: () => Promise<void> | void
  readonly onCancel?: (handle: DeferredProcHandle, sid: string) => void
  readonly onPrompt?: (
    handle: DeferredProcHandle,
    callIndex: number,
    sid: string,
    blocks: readonly AcpContentBlock[],
    settle: Deferred<AcpPromptResult>,
  ) => void
}

/**
 * Factory for tests that drive turn prompts via `Deferred` handles (e.g. steer,
 * cancellation, and error-recovery tests).
 */
export function createDeferredProcFactory(options: DeferredProcFactoryOptions = {}) {
  const handles: DeferredProcHandle[] = []
  let seq = 0
  const prefix = options.sessionIdPrefix ?? "acp-sess-"

  const createProc = (opts: AcpProcessOptions): AcpProcess => {
    const promptCalls: DeferredProcPromptCall[] = []
    const cancelCalls: string[] = []
    const notifyCancelCalls: string[] = []
    const closeSessionCalls: string[] = []
    const newSessionCalls: AcpSessionLaunchParams[] = []
    const newSessionIds: string[] = []

    const proc = createFakeProc({
      opts,
      initialize: async () => {
        const caps = options.initializeCapabilities ?? {}
        proc.agentCapabilities = caps
        return { protocolVersion: 1, agentCapabilities: caps }
      },
      onAuthenticate: async () => {
        await options.onAuthenticate?.()
        return {}
      },
      newSession: async (params) => {
        newSessionCalls.push(params)
        const sid = `${prefix}${++seq}`
        newSessionIds.push(sid)
        return { sessionId: sid, models: { availableModels: [] } }
      },
      resumeSession: async (params) => ({
        sessionId: typeof params === "string" ? params : params.sessionId,
        models: { availableModels: [] },
      }),
      prompt: (sid, blocks) => {
        const settle = deferred<AcpPromptResult>()
        const callIndex = promptCalls.length
        promptCalls.push({ sid, blocks, settle })
        options.onPrompt?.(handle, callIndex, sid, blocks, settle)
        return settle.promise
      },
      notifyCancel: (sid) => {
        notifyCancelCalls.push(sid)
        if (options.notifyCancelCountsAsCancel) cancelCalls.push(sid)
        if (options.autoSettleOnNotifyCancel) {
          promptCalls.at(-1)?.settle.resolve({ stopReason: "cancelled" })
        }
      },
      cancel: async (sid) => {
        cancelCalls.push(sid)
        options.onCancel?.(handle, sid)
        if (options.autoSettleOnCancel) {
          promptCalls.at(-1)?.settle.resolve({ stopReason: "cancelled" })
        }
        return true
      },
      closeSession: async (sid) => {
        closeSessionCalls.push(sid)
        return {}
      },
      killImmediate: () => {
        proc.isClosed = true
        proc.disposed = true
      },
    })

    const handle: DeferredProcHandle = {
      proc,
      opts,
      promptCalls,
      cancelCalls,
      notifyCancelCalls,
      closeSessionCalls,
      newSessionCalls,
      newSessionIds,
      emitUpdate: (sidOrUpdate, update) => {
        if (typeof sidOrUpdate === "string") {
          opts.onUpdate?.(sidOrUpdate, update!)
        } else {
          const sid = promptCalls.at(-1)?.sid ?? `${prefix}${seq}`
          opts.onUpdate?.(sid, sidOrUpdate)
        }
      },
      requestPermission: (params) => opts.onPermissionRequest!(params),
      requestElicitation: (params) => opts.onElicitation!(params),
    }

    handles.push(handle)
    return proc
  }

  return { createProc, handles }
}
