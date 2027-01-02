import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { PLUGIN_VERSION } from "./version.js"

export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(
      `Antigravity CLI ("${binary}") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN=/path/to/agy).`,
    )
    this.name = "AgyNotFoundError"
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(
      filePath,
      process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
    )
    return true
  } catch {
    return false
  }
}

export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_BIN?.trim()
  if (override) return override

  const candidates = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    for (const name of candidates) {
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate)) return candidate
    }
  }

  const home = env.HOME || env.USERPROFILE || os.homedir()
  const fallbackPaths =
    process.platform === "win32"
      ? [
          ...(env.LOCALAPPDATA
            ? [path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe")]
            : []),
          ...(home ? [path.join(home, ".local", "bin", "agy.exe")] : []),
        ]
      : [
          ...(home
            ? [path.join(home, ".local", "bin", "agy"), path.join(home, "bin", "agy")]
            : []),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "/opt/Antigravity/bin/agy",
          "/usr/bin/agy",
        ]

  for (const candidate of fallbackPaths) {
    if (isExecutableFile(candidate)) return candidate
  }

  return "agy"
}

export interface AcpAgentCapabilities {
  readonly loadSession?: boolean
  readonly promptCapabilities?: Readonly<Record<string, unknown>>
  readonly prompt_capabilities?: Readonly<Record<string, unknown>>
  readonly sessionCapabilities?: Readonly<Record<string, unknown>>
  readonly session_capabilities?: Readonly<Record<string, unknown>>
  readonly mcpCapabilities?: Readonly<Record<string, unknown>>
  readonly mcp_capabilities?: Readonly<Record<string, unknown>>
  readonly auth?: Readonly<Record<string, unknown>>
  readonly _meta?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface AcpDiscoveredModel {
  readonly id: string
  readonly name: string
  readonly family?: string
  readonly variants: readonly {
    readonly id: string
    readonly acpModelId: string
    readonly thoughtLevel?: string
  }[]
  readonly defaultAcpModelId: string
}

export interface AcpMcpServerHttp {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface AcpMcpServerStdio {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type AcpMcpServer = AcpMcpServerHttp | AcpMcpServerStdio

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name?: string
  readonly kind?: string
}

export function selectAcpAllowOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | undefined {
  return options.find((option) => option.kind === "allow_once") ??
    options.find((option) => option.kind === "allow_always") ??
    options.find((option) => !option.kind && /allow|approve/i.test(option.optionId))
}

export function isAcpSessionNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "acpCode" in error && error.acpCode === -32002
}

export function isAcpInvalidParams(error: unknown): boolean {
  return typeof error === "object" && error !== null && "acpCode" in error && error.acpCode === -32602
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string
  readonly toolCall?: {
    readonly toolCallId?: string
    readonly title?: string
    readonly name?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
    readonly content?: ReadonlyArray<unknown>
    readonly _meta?: Readonly<Record<string, unknown>>
    readonly [key: string]: unknown
  }
  readonly options?: ReadonlyArray<AcpPermissionOption>
  readonly _meta?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface AcpElicitationRequestParams {
  readonly sessionId?: string
  readonly mode?: string
  readonly message?: string
  readonly requestedSchema?: unknown
  readonly toolCallId?: string
  readonly [key: string]: unknown
}

export type AcpElicitationResponse =
  | { readonly action: "accept"; readonly content: Record<string, unknown> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" }

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" }

export interface AcpEmbeddedResourceBlob {
  readonly uri: string
  readonly mimeType?: string
  readonly blob: string
}

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource"; readonly resource: AcpEmbeddedResourceBlob }

interface AcpSessionLaunch {
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly AcpMcpServer[]
  readonly systemPromptAppend?: string
  readonly eagerMcpServers?: readonly string[]
  readonly forceAllToolsEager?: boolean
}

export interface AcpSessionUpdate {
  readonly sessionUpdate: string
  readonly messageId?: string
  readonly content?: { readonly type?: string; readonly text?: string } | ReadonlyArray<unknown>
  readonly toolCallId?: string
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly args?: unknown
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: unknown
  readonly used?: number
  readonly size?: number
  readonly currentModeId?: string
  readonly modeId?: string
  readonly mode?: string
  readonly availableCommands?: ReadonlyArray<{
    readonly name?: string
    readonly description?: string
  }>
  readonly available_commands?: ReadonlyArray<{
    readonly name?: string
    readonly description?: string
  }>
  readonly _meta?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface AcpPromptResult {
  readonly stopReason?: string
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cachedReadTokens?: number
    readonly cachedWriteTokens?: number
    readonly thoughtTokens?: number
    readonly totalTokens?: number
    readonly input_tokens?: number
    readonly output_tokens?: number
    readonly cached_read_tokens?: number
    readonly cached_write_tokens?: number
    readonly thought_tokens?: number
    readonly total_tokens?: number
  }
}

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    family: "gemini-4-neon",
    defaultAcpModelId: "gemini-4-neon-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-neon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-neon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-neon-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    family: "gemini-4-carbon",
    defaultAcpModelId: "gemini-4-carbon-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-carbon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-carbon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    family: "gemini-helium",
    defaultAcpModelId: "gemini-helium-high",
    variants: [
      { id: "low", acpModelId: "gemini-helium-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-helium-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-helium-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-helium-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    family: "gemini-4-hydrogen",
    defaultAcpModelId: "gemini-4-hydrogen-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-hydrogen-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-hydrogen-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-hydrogen-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-hydrogen-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    family: "gemini-pro-orchestrator-neon",
    defaultAcpModelId: "gemini-pro-orchestrator-neon",
    variants: [],
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    family: "gemini-pro-orchestrator",
    defaultAcpModelId: "gemini-pro-orchestrator",
    variants: [],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    family: "claude-opus-5-5",
    defaultAcpModelId: "claude-opus-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-opus-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-opus-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-opus-5-5-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    family: "claude-sonnet-5-5",
    defaultAcpModelId: "claude-sonnet-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-sonnet-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-sonnet-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-sonnet-5-5-high", thoughtLevel: "high" },
    ],
  },
]

function cleanDisplayName(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback
}

export function buildModelCatalog(sessionResult: any): readonly AcpDiscoveredModel[] {
  const availableModels: Array<{ modelId: string; name?: string }> =
    sessionResult?.models?.availableModels ?? []
  const configOptions: Array<any> = sessionResult?.configOptions ?? []
  const modelOpt = configOptions.find((c) => c?.id === "model")
  const thoughtOpt = configOptions.find((c) => c?.id === "thought_level")
  const thoughtOrder: string[] = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o: any) => String(o.value))
    : ["low", "medium", "high", "xhigh", "max"]

  const baseList: Array<{ value: string; name: string }> = Array.isArray(modelOpt?.options)
    ? modelOpt.options.map((o: any) => ({ value: String(o.value), name: String(o.name ?? o.value) }))
    : []

  if (baseList.length === 0 && availableModels.length === 0) {
    return FALLBACK_MODELS
  }

  if (baseList.length === 0) {
    return availableModels.map((m) => ({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    }))
  }

  const availIds = new Set(availableModels.map((m) => m.modelId))
  const baseIds = new Set(baseList.map((b) => b.value))
  const matchedAvailIds = new Set<string>()

  const catalog: AcpDiscoveredModel[] = baseList.map((base) => {
    const variants: Array<{ id: string; acpModelId: string; thoughtLevel?: string }> = []
    if (availIds.has(base.value)) {
      matchedAvailIds.add(base.value)
    }

    const prefix = `${base.value}-`
    const longerBasePrefixes = baseList
      .filter(({ value }) => value.startsWith(prefix))
      .map(({ value }) => `${value}-`)
    const belongsToLongerBase = (id: string) => longerBasePrefixes.some((prefix) => id.startsWith(prefix))

    for (const level of thoughtOrder) {
      const candidate = `${base.value}-${level}`
      if (availIds.has(candidate) && !baseIds.has(candidate) && !belongsToLongerBase(candidate)) {
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level })
        matchedAvailIds.add(candidate)
      }
    }

    for (const m of availableModels) {
      if (!m.modelId.startsWith(prefix) || matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) {
        continue
      }
      if (belongsToLongerBase(m.modelId)) continue
      const suffix = m.modelId.slice(prefix.length)
      if (!suffix) continue
      variants.push({ id: suffix, acpModelId: m.modelId, thoughtLevel: suffix })
      matchedAvailIds.add(m.modelId)
    }

    const current = sessionResult?.models?.currentModelId
    const selected = variants.find((v) => v.acpModelId === current) ??
      (modelOpt?.currentValue === base.value && (!current || current === base.value)
        ? variants.find((v) => v.thoughtLevel === thoughtOpt?.currentValue)
        : undefined)
    const defaultAcpModelId = selected?.acpModelId ??
      (availIds.has(base.value) ? base.value : undefined) ??
      variants.find((v) => v.id === "medium")?.acpModelId ??
      variants.find((v) => v.id === "high")?.acpModelId ??
      variants[0]?.acpModelId ??
      base.value

    return {
      id: base.value,
      name: cleanDisplayName(base.name, base.value),
      family: base.value,
      variants,
      defaultAcpModelId,
    }
  })

  for (const m of availableModels) {
    if (matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) continue
    catalog.push({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    })
  }

  return catalog
}

export interface ResolvedAcpModelTarget {
  readonly acpModelId: string
  readonly baseModelId: string
  readonly thoughtLevel?: string
  /** True when the caller explicitly selected a reasoning-effort variant. */
  readonly explicitVariant: boolean
}

export function resolveAcpModelTarget(
  models: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): ResolvedAcpModelTarget {
  const normalizedVariant = variant?.trim() || undefined
  const found = models.find((m) => m.id === baseModelId)
  if (!found) {
    return {
      baseModelId,
      acpModelId: normalizedVariant ? `${baseModelId}-${normalizedVariant}` : baseModelId,
      thoughtLevel: normalizedVariant,
      explicitVariant: Boolean(normalizedVariant),
    }
  }
  if (normalizedVariant) {
    const matched = found.variants.find((v) => v.id === normalizedVariant)
    if (matched) {
      return {
        baseModelId: found.id,
        acpModelId: matched.acpModelId,
        thoughtLevel: matched.thoughtLevel,
        explicitVariant: true,
      }
    }
  }
  return {
    baseModelId: found.id,
    acpModelId: found.defaultAcpModelId,
    thoughtLevel: found.variants.find((v) => v.acpModelId === found.defaultAcpModelId)?.thoughtLevel,
    explicitVariant: false,
  }
}

export interface AcpProcessOptions {
  readonly cwd: string
  readonly binaryPath?: string
  readonly extraDirs?: readonly string[]
  readonly dangerouslySkipPermissions?: boolean
  /** Enables `agy acp --sandbox` terminal sandbox containment. Defaults to `false`. */
  readonly sandbox?: boolean
  /** Disables telemetry on the spawned `agy acp` server. Defaults to `true`. */
  readonly disableTelemetry?: boolean
  /**
   * Passes `--process-per-session` to `agy acp`. Defaults to `false` because
   * `agy >= 1.5.26` supports HTTP MCP in single-process mode and the bridge
   * already isolates each session in its own `AcpProcess` (legacy `agy < 1.5.26`
   * falls back automatically when HTTP MCP is needed).
   */
  readonly processPerSession?: boolean
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void
  readonly onPermissionRequest?: (
    params: AcpPermissionRequestParams,
  ) => Promise<AcpPermissionOutcome>
  /** Answers form elicitations such as `ask_question`. Without it, forms are declined. */
  readonly onElicitation?: (params: AcpElicitationRequestParams) => Promise<AcpElicitationResponse>
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void
  readonly onLog?: (level: "warn" | "debug", message: string, meta?: Record<string, unknown>) => void
}

interface PendingRpc {
  readonly resolve: (value: any) => void
  readonly reject: (reason?: any) => void
  readonly timer?: ReturnType<typeof setTimeout>
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024

const MAX_STDERR_LINES = 200

export type AcpAuthMethodId =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform"

const KNOWN_AUTH_METHODS: readonly string[] = [
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]

/**
 * Resolves which ACP auth method to use.
 * Explicit `ANTIGRAVITY_ACP_AUTH_METHOD` wins; otherwise `GEMINI_API_KEY`
 * selects `gemini-api-key`; otherwise thin consumer default `oauth-personal`.
 */
export function resolveAcpAuthMethod(env: NodeJS.ProcessEnv = process.env): AcpAuthMethodId {
  const override = env.ANTIGRAVITY_ACP_AUTH_METHOD?.trim()
  if (override && (KNOWN_AUTH_METHODS as readonly string[]).includes(override)) {
    return override as AcpAuthMethodId
  }
  if (env.GEMINI_API_KEY?.trim()) return "gemini-api-key"
  return "oauth-personal"
}

const OAUTH_COLLIDING_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const

/**
 * Builds the child-process env for spawning `agy acp`.
 * When the effective auth method is an OAuth browser flow (`oauth-personal`
 * or `oauth-business`), ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` /
 * `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide
 * with the OAuth login. Kept when `gemini-api-key` or `agent-platform` is selected.
 * On Windows the match is case-insensitive (env vars are case-insensitive
 * there); exact match everywhere else.
 */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source }
  const method = resolveAcpAuthMethod(source)
  if (method === "oauth-personal" || method === "oauth-business") {
    if (platform === "win32") {
      const doomed = new Set(OAUTH_COLLIDING_ENV_KEYS.map((k) => k.toLowerCase()))
      for (const key of Object.keys(env)) {
        if (doomed.has(key.toLowerCase())) delete env[key]
      }
    } else {
      for (const key of OAUTH_COLLIDING_ENV_KEYS) {
        delete env[key]
      }
    }
  }
  return env
}

/**
 * Builds the CLI argument vector for spawning `agy acp`.
 * Automatically passes `--disable-telemetry` unless explicitly disabled.
 * Single-process mode is used by default (`agy >= 1.5.26` supports HTTP MCP
 * natively without spawning an extra worker subprocess); pass
 * `processPerSession: true` to opt into `--process-per-session` (e.g. legacy
 * `agy < 1.5.26` fallback).
 */
export function buildAgySpawnArgs(
  options?: Pick<
    AcpProcessOptions,
    "dangerouslySkipPermissions" | "sandbox" | "extraDirs" | "disableTelemetry" | "processPerSession"
  >,
): string[] {
  const args = ["acp", "--stdio"]
  if (options?.processPerSession) {
    args.push("--process-per-session")
  }
  if (options?.disableTelemetry !== false) {
    args.push("--disable-telemetry")
  }
  if (options?.sandbox) {
    args.push("--sandbox")
  }
  if (options?.dangerouslySkipPermissions) {
    args.push("--dangerously-skip-permissions")
  }
  for (const dir of options?.extraDirs ?? []) {
    if (dir) args.push("--add-dir", dir)
  }
  return args
}

export function buildAgySpawnCommand(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; env: NodeJS.ProcessEnv; windowsVerbatimArguments: boolean } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(binary)) {
    return { command: binary, args, env, windowsVerbatimArguments: false }
  }

  // cmd expands environment variables even inside quotes. Insert literal
  // percent signs through one expansion rather than parsing them from paths.
  const percentVar = "AGY_ACP_LITERAL_PERCENT"
  const batchEnv = { ...env }
  for (const key of Object.keys(batchEnv)) {
    if (key.toUpperCase() === percentVar) delete batchEnv[key]
  }
  batchEnv[percentVar] = "%"
  const quoted = [binary, ...args].map((arg) => {
    if (/["\0\r\n]/.test(arg)) throw new Error("Invalid character in agy batch command argument")
    // Preserve trailing backslashes when the shim forwards the quoted arguments to agy.
    const escaped = arg.replace(/\\+$/, (tail) => tail + tail).replaceAll("%", `%${percentVar}%`)
    return `"${escaped}"`
  })
  return {
    command: env.ComSpec || env.COMSPEC || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${quoted.join(" ")}"`],
    env: batchEnv,
    windowsVerbatimArguments: true,
  }
}

/**
 * Extracts Antigravity plan tier name (e.g. "Google AI Ultra") from
 * `authenticate`, `session/new`, or `session/resume` JSON-RPC results.
 */
export function extractAcpPlanTier(response: unknown): string | null {
  if (!response || typeof response !== "object") return null
  const meta = (response as { readonly _meta?: unknown })._meta
  if (!meta || typeof meta !== "object") return null
  const agy = (meta as { readonly antigravity?: unknown }).antigravity
  if (!agy || typeof agy !== "object") return null
  const tier = (agy as { readonly tier?: unknown }).tier
  if (!tier || typeof tier !== "object") return null
  const name = (tier as { readonly name?: unknown }).name
  if (typeof name !== "string") return null
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Returns true when `agentCapabilities` advertises first-class Antigravity
 * `_meta.antigravity.systemPrompt.append: true` support on `session/new` and
 * `session/resume`.
 */
export function supportsAcpSystemPromptAppend(
  capabilities: AcpAgentCapabilities | undefined,
): boolean {
  const meta = capabilities?._meta
  if (!meta || typeof meta !== "object") return false
  const agy = (meta as { readonly antigravity?: unknown }).antigravity
  if (!agy || typeof agy !== "object") return false
  const systemPrompt = (agy as { readonly systemPrompt?: unknown }).systemPrompt
  if (!systemPrompt || typeof systemPrompt !== "object") return false
  return (systemPrompt as { readonly append?: unknown }).append === true
}

/**
 * Returns true when `agentCapabilities` advertises ACP
 * `sessionCapabilities.additionalDirectories` (or snake_case
 * `session_capabilities.additional_directories`) support on
 * `session/new`, `session/resume`, and `session/fork`.
 */
export function supportsAcpAdditionalDirectories(
  capabilities: AcpAgentCapabilities | undefined,
): boolean {
  return [capabilities?.sessionCapabilities, capabilities?.session_capabilities].some((caps) => {
    if (!caps || typeof caps !== "object" || Array.isArray(caps)) return false
    const record = caps as Record<string, unknown>
    const ad = record.additionalDirectories ?? record.additional_directories
    return ad === true || (ad !== null && typeof ad === "object" && !Array.isArray(ad))
  })
}

export interface AcpAutoReviewMetadata {
  /** Whether `agy` escalated this tool call (`true`) or auto-approved it (`false`). */
  readonly escalated?: boolean
  /** Decision/outcome string reported by `agy`, if any (e.g. "auto_approved", "escalated"). */
  readonly decision?: string
  /** Escalation trigger category/source, if any (e.g. "sensitive_path", "ask_rule", "force_ask"). */
  readonly trigger?: string
  /** Human-readable escalation reason/detail, if any. */
  readonly reason?: string
  /** Original raw `autoReview` metadata payload from ACP. */
  readonly raw: Readonly<Record<string, unknown>>
}

function asPlainRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, unknown>>
}

/** agy 1.5.30 sends cumulative counters for one session/prompt, not the current window. */
export function extractAcpTurnUsage(update: AcpSessionUpdate) {
  const agy = asPlainRecord(update._meta?.antigravity)
  const raw = asPlainRecord(agy?.turnUsage)
  if (!raw) return
  const counter = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
  const { inputTokens, outputTokens, cachedReadTokens = 0, cachedWriteTokens = 0, thoughtTokens = 0, totalTokens } = raw
  if (!counter(inputTokens) || !counter(outputTokens) || !counter(cachedReadTokens) ||
    !counter(cachedWriteTokens) || !counter(thoughtTokens) || !counter(totalTokens) ||
    thoughtTokens > outputTokens || totalTokens === 0 ||
    totalTokens !== inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens) return
  return { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens }
}

function firstNonEmptyString(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === "string") {
      const trimmed = val.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

/**
 * Extracts normalized `autoReview` metadata from an ACP `tool_call` /
 * `tool_call_update` notification or `session/request_permission` payload.
 * Preserves the original payload in `raw` while normalizing common fields.
 */
export function extractAcpAutoReview(source: unknown): AcpAutoReviewMetadata | undefined {
  const root = asPlainRecord(source)
  if (!root) return undefined

  const rootMeta = asPlainRecord(root._meta)
  const rootAgy = asPlainRecord(rootMeta?.antigravity)
  const toolCall = asPlainRecord(root.toolCall)
  const toolCallMeta = asPlainRecord(toolCall?._meta)
  const toolCallAgy = asPlainRecord(toolCallMeta?.antigravity)

  const raw =
    asPlainRecord(rootAgy?.autoReview) ??
    asPlainRecord(toolCallAgy?.autoReview) ??
    asPlainRecord(rootMeta?.autoReview) ??
    asPlainRecord(toolCallMeta?.autoReview) ??
    asPlainRecord(root.autoReview) ??
    asPlainRecord(toolCall?.autoReview)

  if (!raw) return undefined

  const decision = firstNonEmptyString(raw, ["decision", "outcome", "status", "action", "disposition"])
  const trigger = firstNonEmptyString(raw, [
    "trigger",
    "escalationTrigger",
    "escalation_trigger",
    "rule",
    "source",
    "kind",
    "category",
  ])
  const reason = firstNonEmptyString(raw, ["reason", "message", "explanation", "detail", "description"])

  let escalated: boolean | undefined
  if (typeof raw.escalated === "boolean") {
    escalated = raw.escalated
  } else if (typeof raw.autoApproved === "boolean") {
    escalated = !raw.autoApproved
  } else if (typeof raw.auto_approved === "boolean") {
    escalated = !raw.auto_approved
  } else if (decision) {
    if (/escalat|ask|prompt|review|manual|require/i.test(decision)) {
      escalated = true
    } else if (/auto.?approv|allow|bypass|proceed/i.test(decision)) {
      escalated = false
    }
  } else if (trigger) {
    escalated = true
  }

  return {
    ...(typeof escalated === "boolean" ? { escalated } : {}),
    ...(decision ? { decision } : {}),
    ...(trigger ? { trigger } : {}),
    ...(reason ? { reason } : {}),
    raw,
  }
}

const ANSI_ESCAPE_RE =
  /\x1b(?:\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|[P^_X][^\x1b\x9c]*(?:\x1b\\|\x9c)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]/g

/**
 * Sanitizes untrusted display-only strings shown in approval cards (titles,
 * tool labels, and `autoReview` notes/reasons) without touching
 * permission-matching `resources`, `action`, or `rawInput` (TOCTOU-safe).
 *
 * Mirrors `agy 1.6.7` approval header/reason hygiene in linear O(N) time:
 * strips 7-bit/8-bit ANSI/OSC/CSI/DCS escape sequences, folds line breaks,
 * tabs, and CR into single spaces, and removes C0/C1 control characters and
 * invisible Unicode format characters (such as BiDi overrides and zero-width
 * spaces, keeping `\u200d` emoji ZWJ joiners unless isolated).
 */
export function sanitizeApprovalDisplayText(raw: string): string {
  if (!raw) return ""
  const withoutAnsi = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
  let out = ""
  for (const ch of withoutAnsi) {
    if (ch === "\u200d") {
      out += ch
      continue
    }
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(ch)) continue
    out += ch
  }
  const collapsed = out.replace(/ {2,}/g, " ").trim()
  return /^[\u200d\s]+$/.test(collapsed) ? "" : collapsed
}

export interface SanitizedAcpAutoReviewDisplay {
  readonly trigger?: string
  readonly reason?: string
  readonly decision?: string
  readonly note?: string
}

/**
 * Sanitizes `autoReview` display fields and formats a concise human-readable
 * escalation note in a single pass.
 */
export function sanitizeAcpAutoReviewDisplay(
  autoReview: AcpAutoReviewMetadata,
): SanitizedAcpAutoReviewDisplay {
  const trigger = autoReview.trigger ? sanitizeApprovalDisplayText(autoReview.trigger) : ""
  const reason = autoReview.reason ? sanitizeApprovalDisplayText(autoReview.reason) : ""
  const decision = autoReview.decision ? sanitizeApprovalDisplayText(autoReview.decision) : ""
  const parts: string[] = []
  if (trigger) parts.push(trigger)
  if (reason && reason !== trigger) {
    parts.push(reason)
  }
  if (parts.length === 0 && decision) {
    parts.push(decision)
  }
  return {
    ...(trigger ? { trigger } : {}),
    ...(reason ? { reason } : {}),
    ...(decision ? { decision } : {}),
    ...(parts.length > 0 ? { note: `Auto-review escalation (${parts.join(": ")})` } : {}),
  }
}

/**
 * Formats a concise human-readable note describing why `agy` escalated an
 * `autoReview` permission request for display in approval cards.
 */
export function formatAcpAutoReviewNote(autoReview: AcpAutoReviewMetadata): string | undefined {
  return sanitizeAcpAutoReviewDisplay(autoReview).note
}

export const MIN_AGY_NATIVE_COMPACT_VERSION = "1.3.5"
// agy CLI 1.5.0 documents steering a running turn with a second session/prompt.
export const MIN_AGY_NATIVE_STEER_VERSION = "1.5.0"

/**
 * Returns true when the connected `agy acp` version supports native mid-turn
 * steering by sending a second `session/prompt` without `session/cancel`.
 */
export function supportsAcpNativeSteer(agentVersion: string | undefined): boolean {
  return isAgyVersionAtLeast(agentVersion, MIN_AGY_NATIVE_STEER_VERSION)
}
export const MIN_AGY_SINGLE_PROCESS_HTTP_MCP_VERSION = "1.5.26"
export const MIN_AGY_MULTIMODAL_MEDIA_VERSION = "1.5.27"
export const MIN_AGY_FORK_POINT_VERSION = "1.5.28"
export const MIN_AGY_FAMILY_DEFAULT_EFFORT_VERSION = "1.5.31"
export const MIN_AGY_NATIVE_USAGE_VERSION = "1.5.31"
export const MIN_AGY_RESUME_CWD_VERSION = "1.6.1"

/**
 * Returns true when `agentCapabilities` advertises `mcpCapabilities.http: true`
 * (or snake_case `mcp_capabilities.http: true`).
 */
export function supportsAcpHttpMcp(
  capabilities: AcpAgentCapabilities | undefined,
): boolean {
  const mcp = asPlainRecord(capabilities?.mcpCapabilities) ?? asPlainRecord(capabilities?.mcp_capabilities)
  return mcp?.http === true
}

/**
 * Returns true when a single-process `agy acp` instance explicitly indicates it
 * cannot serve HTTP MCP servers (either `mcpCapabilities.http === false` or an
 * advertised `agentVersion < 1.5.26` without `mcpCapabilities.http: true`), so
 * the bridge should fall back to `--process-per-session`.
 */
export function needsAcpProcessPerSessionFallback(
  capabilities: AcpAgentCapabilities | undefined,
  agentVersion: string | undefined,
): boolean {
  if (supportsAcpHttpMcp(capabilities)) return false
  const mcp = asPlainRecord(capabilities?.mcpCapabilities) ?? asPlainRecord(capabilities?.mcp_capabilities)
  if (mcp?.http === false) return true
  if (typeof agentVersion === "string" && /^v?\d+\.\d+\.\d+/i.test(agentVersion.trim())) {
    return !isAgyVersionAtLeast(agentVersion, MIN_AGY_SINGLE_PROCESS_HTTP_MCP_VERSION)
  }
  return false
}

/**
 * Returns true when `agentCapabilities` advertises `promptCapabilities.audio: true`
 * (`agy >= 1.5.27`).
 */
export function supportsAcpAudioPrompt(
  capabilities: AcpAgentCapabilities | undefined,
): boolean {
  const promptCaps =
    asPlainRecord(capabilities?.promptCapabilities) ?? asPlainRecord(capabilities?.prompt_capabilities)
  return promptCaps?.audio === true
}

/**
 * Returns true when `agentCapabilities` advertises `promptCapabilities.embeddedContext: true`.
 */
export function supportsAcpEmbeddedContextPrompt(
  capabilities: AcpAgentCapabilities | undefined,
): boolean {
  const promptCaps =
    asPlainRecord(capabilities?.promptCapabilities) ?? asPlainRecord(capabilities?.prompt_capabilities)
  return promptCaps?.embeddedContext === true || promptCaps?.embedded_context === true
}

/**
 * Returns true when the ACP server accepts embedded `video/*` and
 * `application/pdf` resource blobs in `session/prompt` (`agy >= 1.5.27`).
 * Older `agy` versions may advertise `embeddedContext: true` for text files
 * only, so require `promptCapabilities.audio: true` or `agentVersion >= 1.5.27`
 * alongside `embeddedContext: true`.
 */
export function supportsAcpMultimodalResourcePrompt(
  capabilities: AcpAgentCapabilities | undefined,
  agentVersion?: string,
): boolean {
  if (!supportsAcpEmbeddedContextPrompt(capabilities)) return false
  return (
    supportsAcpAudioPrompt(capabilities) ||
    isAgyVersionAtLeast(agentVersion, MIN_AGY_MULTIMODAL_MEDIA_VERSION)
  )
}

/**
 * Parses a leading `major.minor.patch` tuple (ignoring optional `v` prefix and
 * `-prerelease` / `+build` suffixes) and returns true when `version >= minVersion`.
 */
export function isAgyVersionAtLeast(
  version: string | undefined,
  minVersion: string,
): boolean {
  if (typeof version !== "string") return false
  const parse = (raw: string): readonly [number, number, number] | undefined => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim())
    if (!match) return undefined
    return [Number(match[1]), Number(match[2]), Number(match[3])]
  }
  const actual = parse(version)
  const minimum = parse(minVersion)
  if (!actual || !minimum) return false
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) return actual[i] > minimum[i]
  }
  return true
}

/**
 * Extracts `agentInfo.version` from an ACP `initialize` response.
 */
export function extractAcpAgentVersion(response: unknown): string | undefined {
  if (!response || typeof response !== "object") return undefined
  const info =
    (response as { readonly agentInfo?: unknown; readonly agent_info?: unknown }).agentInfo ??
    (response as { readonly agent_info?: unknown }).agent_info
  if (!info || typeof info !== "object") return undefined
  const version = (info as { readonly version?: unknown }).version
  if (typeof version !== "string") return undefined
  const trimmed = version.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractAcpErrorDataDetail(data: unknown): string | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined
  const rec = data as Record<string, unknown>
  for (const key of ["details", "detail", "message", "reason"]) {
    const val = rec[key]
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

export class AcpProcess {
  private proc: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private buffer = ""
  private decoder = new StringDecoder("utf8")
  private stderrDecoder = new StringDecoder("utf8")
  private stderrLines: string[] = []
  private closed = false
  private disposePromise?: Promise<void>
  private exitNotified = false
  private binary: string
  private readonly windowsBatch: boolean
  private _planTier: string | null = null
  private _agentCapabilities?: AcpAgentCapabilities
  private _agentVersion?: string
  private unifiedGoogleLogin = false

  constructor(private readonly options: AcpProcessOptions) {
    const binary = options.binaryPath ?? resolveAgyBinary()
    this.binary = binary
    const launch = buildAgySpawnCommand(binary, buildAgySpawnArgs(options), buildAgySpawnEnv())
    this.windowsBatch = launch.windowsVerbatimArguments
    this.proc = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: launch.env,
      detached: process.platform !== "win32",
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    })

    this.proc.stdin.on("error", (err) => {
      this.closed = true
      this.failAllPending(err)
      void this.dispose()
    })

    this.proc.stdout.on("error", () => {})

    this.proc.stderr.on("error", () => {})

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer += this.decoder.write(chunk)
      if (this.buffer.length > MAX_STDOUT_BUFFER_BYTES) {
        this.buffer = ""
        this.failAllPending(
          new Error(
            `ACP stdout buffer overflow: exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes; agy output too large, killing process`,
          ),
        )
        this.killImmediate()
        return
      }
      let nl: number
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (line.length > 0) this.handleLine(line)
      }
    })

    this.proc.stderr.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk)
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        this.stderrLines.push(line)
        if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
      }
    })

    this.proc.on("error", (err) => {
      this.closed = true
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.failAllPending(new AgyNotFoundError(binary))
        return
      }
      this.failAllPending(err)
    })

    const onTerminate = (code: number | null, signal: NodeJS.Signals | null) => {
      this.closed = true
      const tail = this.stderrLines.join("\n")
      this.failAllPending(
        new Error(
          `agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`,
        ),
      )
      this.notifyExit(code, signal, tail)
    }

    this.proc.on("exit", onTerminate)
    this.proc.on("close", onTerminate)
  }

  get isClosed(): boolean {
    return this.closed
  }

  get planTier(): string | null {
    return this._planTier
  }

  get agentCapabilities(): AcpAgentCapabilities | undefined {
    return this._agentCapabilities
  }

  get agentVersion(): string | undefined {
    return this._agentVersion
  }

  supportsSystemPromptAppend(): boolean {
    return supportsAcpSystemPromptAppend(this._agentCapabilities)
  }

  supportsSessionFork(): boolean {
    const capabilities = this._agentCapabilities
    return [capabilities?.sessionCapabilities?.fork, capabilities?.session_capabilities?.fork]
      .some((fork) => fork !== null && typeof fork === "object" && !Array.isArray(fork))
  }

  supportsAdditionalDirectories(): boolean {
    return supportsAcpAdditionalDirectories(this._agentCapabilities)
  }

  supportsNativeCompactVersion(): boolean {
    return isAgyVersionAtLeast(this._agentVersion, MIN_AGY_NATIVE_COMPACT_VERSION)
  }

  supportsFamilyDefaultEffort(): boolean {
    return isAgyVersionAtLeast(this._agentVersion, MIN_AGY_FAMILY_DEFAULT_EFFORT_VERSION)
  }

  supportsNativeUsageVersion(): boolean {
    return isAgyVersionAtLeast(this._agentVersion, MIN_AGY_NATIVE_USAGE_VERSION)
  }

  supportsResumeCwdChange(): boolean {
    return isAgyVersionAtLeast(this._agentVersion, MIN_AGY_RESUME_CWD_VERSION)
  }

  supportsAudioPrompt(): boolean {
    return supportsAcpAudioPrompt(this._agentCapabilities)
  }

  supportsMultimodalResourcePrompt(): boolean {
    return supportsAcpMultimodalResourcePrompt(this._agentCapabilities, this._agentVersion)
  }

  private capturePlanTier(response: unknown): void {
    const tier = extractAcpPlanTier(response)
    if (tier) this._planTier = tier
  }

  private notifyExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
  ): void {
    if (this.exitNotified) return
    this.exitNotified = true
    this.options.onExit?.(code, signal, tail)
  }

  private hasExited(): boolean {
    return this.proc.exitCode !== null || this.proc.signalCode !== null
  }

  private signalProcess(sig: NodeJS.Signals): void {
    const pid = this.proc.pid
    if (pid === undefined) return
    if (process.platform === "win32") {
      // Killing cmd.exe alone can leave the agy started by the shim running.
      if (this.windowsBatch || sig === "SIGKILL") {
        try {
          execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
            if (err && this.windowsBatch && sig === "SIGKILL" && !this.hasExited()) {
              try {
                this.proc.kill(sig)
              } catch {}
            }
          })
          return
        } catch {
          if (this.windowsBatch && sig === "SIGTERM") return
        }
      }
      try {
        this.proc.kill(sig)
      } catch {}
      return
    }
    try {
      process.kill(-pid, sig)
    } catch {
      try {
        this.proc.kill(sig)
      } catch {}
    }
  }

  private destroyStreams(): void {
    try {
      this.proc.stdin.end?.()
    } catch {}
    for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) {
      try {
        ;(stream as unknown as { destroy?: () => void }).destroy?.()
      } catch {}
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      this.pending.delete(id)
      entry.reject(err)
    }
  }

  private handleLine(line: string): void {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      this.options.onLog?.("warn", "Ignoring malformed ACP JSON line", {
        line: line.slice(0, 500),
      })
      return
    }

    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return

    // Response to an outbound request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(Number(msg.id))
      if (!entry) {
        this.options.onLog?.("debug", "Ignoring late ACP response for removed request", {
          id: msg.id,
        })
        return
      }
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      this.pending.delete(Number(msg.id))
      if (msg.error) {
        const detail = extractAcpErrorDataDetail(msg.error.data)
        let formatted: string
        if (typeof msg.error.message === "string") {
          const base = msg.error.message
          const withDetail =
            detail && !base.toLowerCase().includes(detail.toLowerCase())
              ? `${base}: ${detail}`
              : base
          formatted = `${withDetail}${msg.error.code !== undefined ? ` (ACP code ${msg.error.code})` : ""}`
        } else {
          formatted = JSON.stringify(msg.error)
        }
        const err = new Error(formatted)
        ;(err as any).acpCode = msg.error.code
        ;(err as any).acpData = msg.error.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Server -> Client request (e.g. session/request_permission)
    if (msg.id !== undefined && typeof msg.method === "string") {
      void this.handleServerRequest(msg.id, msg.method, msg.params)
      return
    }

    // Notification
    if (msg.method === "session/update" && msg.params?.update) {
      const sid = String(msg.params.sessionId ?? "")
      this.options.onUpdate?.(sid, msg.params.update as AcpSessionUpdate)
    }
  }

  private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
    if (method === "session/request_permission") {
      try {
        const outcome: AcpPermissionOutcome = this.options.onPermissionRequest
          ? await this.options.onPermissionRequest(params as AcpPermissionRequestParams)
          : await this.fallbackAutoSelect(params)
        this.write({ jsonrpc: "2.0", id, result: { outcome } })
      } catch (err) {
        this.options.onLog?.("warn", "onPermissionRequest failed; auto-cancelling", {
          error: err instanceof Error ? err.message : String(err),
        })
        this.write({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "cancelled" } },
        })
      }
      return
    }

    if (method === "elicitation/create") {
      let result: AcpElicitationResponse
      try {
        result = this.options.onElicitation
          ? await this.options.onElicitation((params ?? {}) as AcpElicitationRequestParams)
          : { action: "decline" }
      } catch (err) {
        this.options.onLog?.("warn", "onElicitation failed; cancelling", {
          error: err instanceof Error ? err.message : String(err),
        })
        result = { action: "cancel" }
      }
      this.write({ jsonrpc: "2.0", id, result })
      return
    }

    this.write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    })
  }

  private async fallbackAutoSelect(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    const allow = selectAcpAllowOption(params?.options ?? [])
    if (allow) return { outcome: "selected", optionId: allow.optionId }
    return { outcome: "cancelled" }
  }

  private write(payload: unknown): boolean {
    if (
      this.closed ||
      this.proc.exitCode !== null ||
      this.proc.signalCode !== null ||
      !this.proc.stdin.writable ||
      (this.proc.stdin as unknown as { destroyed?: boolean }).destroyed
    ) {
      return false
    }
    try {
      let ok = true
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) ok = false
      })
      return ok
    } catch {
      return false
    }
  }

  request<T = any>(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`))
    }
    if (signal?.aborted) {
      return Promise.reject(
        (signal.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`),
      )
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        if (this.pending.has(id)) {
          if (timer) clearTimeout(timer)
          this.pending.delete(id)
          try {
            signal?.removeEventListener("abort", onAbort)
          } catch {}
          reject(
            (signal?.reason as Error | undefined) ??
              new Error(`ACP request ${method} aborted`),
          )
        }
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (signal && onAbort) {
          try {
            signal.removeEventListener("abort", onAbort)
          } catch {}
        }
      }
      timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              try {
                signal?.removeEventListener("abort", onAbort)
              } catch {}
              const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)
              ;(err as any).acpTimeout = true
              reject(err)
            }, timeoutMs)
          : undefined
      this.pending.set(id, { resolve, reject, timer, signal, onAbort })
      if (signal) {
        try {
          signal.addEventListener("abort", onAbort, { once: true })
        } catch {}
      }
      const ok = this.write({ jsonrpc: "2.0", id, method, params })
      if (!ok) {
        cleanup()
        this.pending.delete(id)
        if (this.proc.pid === undefined) {
          reject(new AgyNotFoundError(this.binary))
        } else {
          reject(new Error(`Cannot write ${method}: agy acp pipe is closed`))
        }
      }
    })
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params })
  }

  async initialize(): Promise<any> {
    const res = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        // Form elicitation makes agy send `ask_question` as `elicitation/create`,
        // which supports multiple questions, multi-select and typed answers.
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "acp-bridge", version: PLUGIN_VERSION },
      },
      15_000,
    )
    if (
      res &&
      typeof res === "object" &&
      res.agentCapabilities &&
      typeof res.agentCapabilities === "object"
    ) {
      this._agentCapabilities = res.agentCapabilities as AcpAgentCapabilities
    }
    const agentVersion = extractAcpAgentVersion(res)
    if (agentVersion) {
      this._agentVersion = agentVersion
    }
    // agy 1.5.29 folded Enterprise into "Continue with Google". Leave
    // explicit selections alone if the server did not report its methods.
    const methods = res?.authMethods ?? res?.auth_methods
    this.unifiedGoogleLogin = Array.isArray(methods) &&
      methods.some((method) => method?.id === "oauth-personal") &&
      !methods.some((method) => method?.id === "oauth-business")
    return res
  }

  private launchSession(
    method: "session/new" | "session/resume" | "session/fork",
    params: AcpSessionLaunch & { readonly sessionId?: string; readonly messageId?: string },
    timeoutMs: number,
  ): Promise<any> {
    const append = params.systemPromptAppend?.trim()
    const eagerServers = (params.eagerMcpServers ?? [])
      .map((name) => name.trim())
      .filter((name, idx, arr) => name.length > 0 && arr.indexOf(name) === idx)
    const antigravityMeta: Record<string, unknown> = {}
    if (append && this.supportsSystemPromptAppend()) {
      antigravityMeta.systemPrompt = { append }
    }
    if (eagerServers.length > 0) {
      antigravityMeta.eagerMcpServers = eagerServers
    }
    if (params.forceAllToolsEager === true) {
      antigravityMeta.forceAllToolsEager = true
    }
    const meta: Record<string, unknown> = {}
    if (Object.keys(antigravityMeta).length > 0) meta.antigravity = antigravityMeta
    if (method === "session/fork" && params.messageId !== undefined) {
      // Older servers silently ignore this extension and copy the *whole*
      // conversation. Never send an unscoped fork for a historical boundary.
      if (!params.messageId.trim() || !isAgyVersionAtLeast(this.agentVersion, MIN_AGY_FORK_POINT_VERSION)) {
        return Promise.reject(new Error("ACP fork point unavailable"))
      }
      meta.jetbrains = { air: { fork: { messageId: params.messageId } } }
    }
    const additionalDirectories = this.supportsAdditionalDirectories()
      ? (params.additionalDirectories ?? [])
          .map((dir) => dir.trim())
          .filter((dir, idx, arr) => dir.length > 0 && arr.indexOf(dir) === idx)
      : []
    const payload = {
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      cwd: params.cwd,
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      mcpServers: params.mcpServers ? [...params.mcpServers] : [],
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    }
    return this.request(method, payload, timeoutMs).then((res) => {
      this.capturePlanTier(res)
      return res
    })
  }

  newSession(params: AcpSessionLaunch): Promise<any> {
    return this.launchSession("session/new", params, 30_000)
  }

  resumeSession(params: AcpSessionLaunch & { readonly sessionId: string }): Promise<any> {
    return this.launchSession("session/resume", params, 20_000)
  }

  forkSession(params: AcpSessionLaunch & { readonly sessionId: string; readonly messageId?: string }): Promise<any> {
    return this.launchSession("session/fork", params, 30_000)
  }

  setModel(sessionId: string, modelId: string): Promise<any> {
    return this.request("session/set_model", { sessionId, modelId }, 10_000)
  }

  setMode(sessionId: string, modeId: string): Promise<any> {
    return this.request("session/set_mode", { sessionId, modeId }, 10_000)
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    return this.request("session/set_config_option", { sessionId, configId, value }, 10_000)
  }

  /**
   * Explicit ACP authentication against the local `agy acp` server.
   * Uses the official `authenticate` method with `{ methodId }`:
   * explicit `ANTIGRAVITY_ACP_AUTH_METHOD` wins, else `GEMINI_API_KEY`
   * selects `gemini-api-key`, else thin consumer default `oauth-personal`.
   * Benign already-authenticated errors resolve `undefined` so cached/env
   * auth keeps working seamlessly. Unknown servers resolve `undefined`.
   */
  async authenticate(): Promise<any | undefined> {
    const methodId = resolveAcpAuthMethod()
    if (methodId === "gemini-api-key" && !process.env.GEMINI_API_KEY?.trim()) {
      throw new Error(
        'ACP auth method "gemini-api-key" requires GEMINI_API_KEY to be set. Set GEMINI_API_KEY or choose another method via ANTIGRAVITY_ACP_AUTH_METHOD (oauth-personal | oauth-business | gemini-api-key | agent-platform).',
      )
    }
    const payload = {
      methodId: methodId === "oauth-business" && this.unifiedGoogleLogin ? "oauth-personal" : methodId,
    }
    try {
      // agy also boots its backend and refreshes post-login settings during authentication.
      const res = await this.request("authenticate", payload, 60_000)
      this.capturePlanTier(res)
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/Method not found|Unsupported client method|-32601/.test(msg)) return undefined
      if (/already (authenticated|logged in|signed in)/i.test(msg)) return undefined
      throw err
    }
  }

  prompt(
    sessionId: string,
    prompt: readonly AcpContentBlock[],
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<AcpPromptResult> {
    return this.request("session/prompt", { sessionId, prompt }, options?.timeoutMs ?? 0, options?.signal)
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId })
  }

  killImmediate(): void {
    void this.stop("AcpProcess halted immediately", 500, false)
  }

  closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId }, 5_000).catch(() => undefined)
  }

  dispose(): Promise<void> {
    return this.stop("AcpProcess disposed", 1_500, true)
  }

  private stop(message: string, graceMs: number, endStdin: boolean): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.closed = true
    this.failAllPending(new Error(message))
    if (this.hasExited() || this.proc.pid === undefined) {
      this.destroyStreams()
      return Promise.resolve()
    }

    this.disposePromise = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.proc.off("exit", done)
        this.proc.off("close", done)
        this.destroyStreams()
        resolve()
      }
      const timer = setTimeout(() => {
        if (!this.hasExited()) this.signalProcess("SIGKILL")
      }, graceMs)
      timer.unref?.()
      this.proc.once("exit", done)
      this.proc.once("close", done)
    })
    if (endStdin) {
      try {
        this.proc.stdin.end()
      } catch {}
    }
    this.signalProcess("SIGTERM")
    return this.disposePromise
  }
}

let testModelDiscovererOverride:
  | ((cwd: string) => Promise<readonly AcpDiscoveredModel[]>)
  | undefined

/**
 * Test-only hook allowing integration tests to supply a deterministic model
 * discoverer (e.g. for `/agy-reload`) without spawning live `agy`.
 */
export function setModelDiscovererForTests(
  discoverer: ((cwd: string) => Promise<readonly AcpDiscoveredModel[]>) | undefined,
): void {
  testModelDiscovererOverride = discoverer
}

export async function discoverAcpModels(
  cwd: string,
  options?: { readonly binaryPath?: string },
): Promise<readonly AcpDiscoveredModel[]> {
  if (testModelDiscovererOverride && !options?.binaryPath) {
    return testModelDiscovererOverride(cwd)
  }
  const proc = new AcpProcess({ cwd, binaryPath: options?.binaryPath })
  try {
    await proc.initialize()
    const sess = await proc.newSession({ cwd, mcpServers: [] })
    const catalog = buildModelCatalog(sess)
    if (sess?.sessionId) {
      await proc.closeSession(String(sess.sessionId))
    }
    return catalog
  } finally {
    await proc.dispose()
  }
}
