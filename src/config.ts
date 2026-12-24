import path from "node:path"
import type { AcpMcpServer } from "./acp-client.js"
import type { AcpMcpPassthroughMode, AcpMode } from "./rpc.js"

export type { AcpMcpPassthroughMode }

export interface OpenCodeMcpServerConfig {
  readonly type: "local" | "remote"
  readonly command?: readonly string[]
  readonly cwd?: string
  readonly environment?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly disabled?: boolean
}

export const DEFAULT_CONTEXT_LIMIT = 1048576
export const DEFAULT_OUTPUT_LIMIT = 65536

export interface ResolvedPluginConfig {
  readonly turbo: boolean
  readonly sandbox: boolean
  readonly processPerSession: boolean
  readonly extraDirs: readonly string[]
  readonly passthroughMcpServers: readonly string[]
  readonly eagerMcpServers: readonly string[]
  readonly forceAllToolsEager: boolean
  readonly mcpPassthroughMode: AcpMcpPassthroughMode
  readonly defaultMode: AcpMode
  readonly steerEnabled: boolean
  readonly nativeForms: boolean
  readonly contextLimit?: number
  readonly contextLimits: Readonly<Record<string, number>>
  readonly outputLimit?: number
  readonly outputLimits: Readonly<Record<string, number>>
}

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"])

/**
 * Parses a human-friendly positive integer token limit from numbers or strings
 * such as `200000`, `"200000"`, `"200k"`, `"200K"`, `"1m"`, `"1.5m"`, or
 * `"128_000"`. Returns `undefined` for invalid, non-positive, or non-finite inputs.
 */
export function parseTokenLimit(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) return undefined
    return raw
  }
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const match = /^(\d+(?:_\d+)*(?:\.\d+)?)\s*([kKmM])?$/.exec(trimmed)
  if (!match) return undefined
  const numStr = match[1].replace(/_/g, "")
  const suffix = match[2]?.toLowerCase()
  if (!suffix && numStr.includes(".")) return undefined
  const base = Number(numStr)
  if (!Number.isFinite(base) || base <= 0) return undefined
  const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1
  const value = Math.round(base * multiplier)
  if (!Number.isSafeInteger(value) || value <= 0) return undefined
  return value
}

function parseTokenLimitObject(obj: Readonly<Record<string, unknown>>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const key = rawKey.trim()
    if (!key || UNSAFE_OBJECT_KEYS.has(key)) continue
    const parsed = parseTokenLimit(rawVal)
    if (parsed !== undefined) {
      out[key] = parsed
    }
  }
  return out
}

function parseTokenLimitMap(raw: unknown): Record<string, number> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return parseTokenLimitObject(raw as Readonly<Record<string, unknown>>)
  }
  if (typeof raw !== "string") return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parseTokenLimitObject(parsed as Readonly<Record<string, unknown>>)
      }
      return {}
    } catch {
      return {}
    }
  }
  const out: Record<string, number> = {}
  for (const segment of trimmed.split(",")) {
    const part = segment.trim()
    if (!part) continue
    const eqIdx = part.indexOf("=")
    if (eqIdx <= 0) continue
    const key = part.slice(0, eqIdx).trim()
    const valStr = part.slice(eqIdx + 1).trim()
    if (!key || UNSAFE_OBJECT_KEYS.has(key)) continue
    const parsed = parseTokenLimit(valStr)
    if (parsed !== undefined) {
      out[key] = parsed
    }
  }
  return out
}

function mergeTokenLimitMaps(
  ...maps: readonly Readonly<Record<string, number>>[]
): Record<string, number> {
  const out: Record<string, number> = {}
  const keyByLower = new Map<string, string>()
  for (const map of maps) {
    for (const [key, value] of Object.entries(map)) {
      const lower = key.toLowerCase()
      const existing = keyByLower.get(lower)
      if (existing !== undefined && existing !== key) {
        delete out[existing]
      }
      out[key] = value
      keyByLower.set(lower, key)
    }
  }
  return out
}

function matchesWildcard(pattern: string, target: string): boolean {
  let p = 0
  let t = 0
  let starIdx = -1
  let matchIdx = 0
  while (t < target.length) {
    if (p < pattern.length && pattern[p] === target[t]) {
      p++
      t++
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p
      matchIdx = t
      p++
    } else if (starIdx !== -1) {
      p = starIdx + 1
      matchIdx++
      t = matchIdx
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++
  return p === pattern.length
}

function resolveLimitForModel(
  model: { readonly id: string; readonly family?: string },
  overrides: Readonly<Record<string, number>> | undefined,
  globalLimit: number | undefined,
  defaultLimit: number,
): number {
  if (overrides) {
    const id = model.id
    const idLower = id.toLowerCase()
    const familyLower = model.family?.toLowerCase()

    // 1. Exact match on model.id (exact case first, then case-insensitive fallback).
    if (!id.includes("*") && Object.prototype.hasOwnProperty.call(overrides, id)) {
      const exact = overrides[id]
      if (typeof exact === "number" && Number.isSafeInteger(exact) && exact > 0) {
        return exact
      }
    }

    let caseInsensitiveExact: number | undefined
    let bestWildcard:
      | {
          readonly value: number
          readonly literalLen: number
          readonly matchedId: boolean
          readonly wildcardCount: number
        }
      | undefined

    for (const [pattern, value] of Object.entries(overrides)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) continue
      const patternLower = pattern.toLowerCase()

      if (!pattern.includes("*")) {
        if (caseInsensitiveExact === undefined && patternLower === idLower) {
          caseInsensitiveExact = value
        }
        continue
      }

      // 2. Wildcard match against model.id, or model.family if present.
      const matchedId = matchesWildcard(patternLower, idLower)
      const matchedFamily =
        !matchedId && familyLower !== undefined && familyLower.length > 0
          ? matchesWildcard(patternLower, familyLower)
          : false
      if (!matchedId && !matchedFamily) continue

      const wildcardCount = (patternLower.match(/\*/g) ?? []).length
      const literalLen = patternLower.length - wildcardCount

      if (
        !bestWildcard ||
        literalLen > bestWildcard.literalLen ||
        (literalLen === bestWildcard.literalLen && matchedId && !bestWildcard.matchedId) ||
        (literalLen === bestWildcard.literalLen &&
          matchedId === bestWildcard.matchedId &&
          wildcardCount < bestWildcard.wildcardCount)
      ) {
        bestWildcard = { value, literalLen, matchedId, wildcardCount }
      }
    }

    if (caseInsensitiveExact !== undefined) return caseInsensitiveExact
    if (bestWildcard !== undefined) return bestWildcard.value
  }

  // 3. Global configured limit.
  if (typeof globalLimit === "number" && Number.isSafeInteger(globalLimit) && globalLimit > 0) {
    return globalLimit
  }

  // 4. Built-in default.
  return defaultLimit
}

/**
 * Resolves effective `{ context, output }` token limits for a discovered model
 * using precedence: exact `model.id` match > most-specific `*` wildcard match
 * (on `model.id` or `model.family`) > global limit > built-in default.
 */
export function resolveModelLimits(
  model: { readonly id: string; readonly family?: string },
  config: ResolvedPluginConfig,
): { context: number; output: number } {
  return {
    context: resolveLimitForModel(
      model,
      config.contextLimits,
      config.contextLimit,
      DEFAULT_CONTEXT_LIMIT,
    ),
    output: resolveLimitForModel(
      model,
      config.outputLimits,
      config.outputLimit,
      DEFAULT_OUTPUT_LIMIT,
    ),
  }
}

function parseBoolFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes") {
    return true
  }
  if (normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no") {
    return false
  }
  return undefined
}

function parseStringList(value: unknown, separator: string | RegExp = ","): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (typeof value === "string") {
    return value
      .split(separator)
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/** Parses user- or ACP-supplied mode strings into a canonical `AcpMode`. */
export function parseAcpMode(raw: unknown): AcpMode | undefined {
  if (typeof raw !== "string") return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === "turbo" || normalized === "yolo" || normalized === "always-proceed") {
    return "turbo"
  }
  if (normalized === "auto") return "auto"
  if (normalized === "accept-edits" || normalized === "accept_edits" || normalized === "acceptedits") {
    return "accept-edits"
  }
  if (normalized === "" || normalized === "default" || normalized === "ask") return "default"
  if (normalized === "plan") return "plan"
  return undefined
}

/** Parses user-supplied MCP passthrough mode strings and friendly aliases. */
export function parseMcpPassthroughMode(raw: unknown): AcpMcpPassthroughMode | undefined {
  if (typeof raw !== "string") return undefined
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === "off" ||
    normalized === "none" ||
    normalized === "disabled" ||
    normalized === "false" ||
    normalized === "0"
  ) {
    return "off"
  }
  if (
    normalized === "manual" ||
    normalized === "selected" ||
    normalized === "allowlist" ||
    normalized === "custom"
  ) {
    return "manual"
  }
  if (
    normalized === "dedup" ||
    normalized === "dedupe" ||
    normalized === "non-duplicate" ||
    normalized === "non_duplicate" ||
    normalized === "nonduplicate" ||
    normalized === "unique" ||
    normalized === "auto"
  ) {
    return "dedup"
  }
  if (normalized === "all" || normalized === "*") {
    return "all"
  }
  return undefined
}

const NON_SHORTHAND_MCP_TOKENS = new Set(["disabled", "false", "0", "auto"])

function extractMcpServerShorthand(tokens: readonly string[]): {
  readonly mode?: AcpMcpPassthroughMode
  readonly servers: string[]
} {
  if (tokens.length === 1) {
    const normalized = tokens[0].trim().toLowerCase()
    if (!NON_SHORTHAND_MCP_TOKENS.has(normalized)) {
      const mode = parseMcpPassthroughMode(normalized)
      if (mode && mode !== "manual") {
        return { mode, servers: [] }
      }
    }
  }
  return { servers: [...tokens] }
}

/**
 * Resolves plugin launch and behavior configuration from OpenCode `ctx.options`
 * and process environment variables. Environment variables take precedence when
 * explicitly set; `turbo` and `sandbox` default to `false` (opt-in), while
 * `steerEnabled` defaults to `true` (opt-out).
 */
export function resolvePluginConfig(
  options?: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedPluginConfig {
  const envTurbo =
    parseBoolFlag(env.ANTIGRAVITY_ACP_TURBO) ??
    parseBoolFlag(env.ANTIGRAVITY_ACP_DANGEROUSLY_SKIP_PERMISSIONS)
  const optTurbo =
    parseBoolFlag(options?.turbo) ?? parseBoolFlag(options?.dangerouslySkipPermissions)
  const turboFlag = envTurbo ?? optTurbo
  const turbo = turboFlag ?? false

  const envSandbox = parseBoolFlag(env.ANTIGRAVITY_ACP_SANDBOX)
  const optSandbox = parseBoolFlag(options?.sandbox)
  const sandbox = envSandbox ?? optSandbox ?? false

  const envProcessPerSession = parseBoolFlag(env.ANTIGRAVITY_ACP_PROCESS_PER_SESSION)
  const optProcessPerSession = parseBoolFlag(options?.processPerSession)
  const processPerSession = envProcessPerSession ?? optProcessPerSession ?? false

  const envSteer = parseBoolFlag(env.ANTIGRAVITY_ACP_STEER)
  const optSteer = parseBoolFlag(options?.steer) ?? parseBoolFlag(options?.steerEnabled)
  const steerEnabled = envSteer ?? optSteer ?? true
  const nativeForms = parseBoolFlag(env.ANTIGRAVITY_ACP_NATIVE_FORMS) ?? parseBoolFlag(options?.nativeForms) ?? true

  const extraDirs = uniqueStrings([
    ...parseStringList(options?.extraDirs),
    ...parseStringList(options?.addDirs),
    ...parseStringList(env.ANTIGRAVITY_ACP_ADD_DIRS, path.delimiter),
  ])

  const eagerMcpServers = uniqueStrings([
    ...parseStringList(options?.eagerMcpServers),
    ...parseStringList(env.ANTIGRAVITY_ACP_EAGER_MCP_SERVERS, ","),
  ])

  const envForceAllToolsEager = parseBoolFlag(env.ANTIGRAVITY_ACP_FORCE_ALL_TOOLS_EAGER)
  const optForceAllToolsEager = parseBoolFlag(options?.forceAllToolsEager)
  const forceAllToolsEager = envForceAllToolsEager ?? optForceAllToolsEager ?? false

  const optServerTokens = uniqueStrings([
    ...parseStringList(options?.passthroughMcpServers),
    ...parseStringList(options?.mcpServers),
  ])
  const envServerTokens = parseStringList(env.ANTIGRAVITY_ACP_MCP_SERVERS, ",")
  const optShorthand = extractMcpServerShorthand(optServerTokens)
  const envShorthand = extractMcpServerShorthand(envServerTokens)

  const passthroughMcpServers = uniqueStrings([...optShorthand.servers, ...envShorthand.servers])

  const envMcpMode = parseMcpPassthroughMode(env.ANTIGRAVITY_ACP_MCP_MODE)
  const rawMcpMode = options?.mcpPassthroughMode
  const rawMcpModeAlias = options?.mcpMode
  const optMcpMode =
    parseMcpPassthroughMode(rawMcpMode === false ? "off" : rawMcpMode) ??
    parseMcpPassthroughMode(rawMcpModeAlias === false ? "off" : rawMcpModeAlias)
  const mcpPassthroughMode: AcpMcpPassthroughMode =
    envMcpMode ?? envShorthand.mode ?? optMcpMode ?? optShorthand.mode ?? "manual"

  const rawDefaultMode = options?.defaultMode
  const optDefaultMode =
    typeof rawDefaultMode === "string" ? parseAcpMode(rawDefaultMode.trim() || undefined) : undefined
  let defaultMode: AcpMode = optDefaultMode ?? "auto"
  if (turbo) defaultMode = "turbo"
  else if (turboFlag === false && defaultMode === "turbo") defaultMode = "auto"

  const envContextLimit = parseTokenLimit(env.ANTIGRAVITY_ACP_CONTEXT_LIMIT)
  const optContextLimit =
    parseTokenLimit(options?.contextLimit) ?? parseTokenLimit(options?.modelContextLimit)
  const contextLimit = envContextLimit ?? optContextLimit

  const contextLimits = mergeTokenLimitMaps(
    parseTokenLimitMap(options?.modelContextLimits),
    parseTokenLimitMap(options?.contextLimits),
    parseTokenLimitMap(env.ANTIGRAVITY_ACP_CONTEXT_LIMITS),
  )

  const envOutputLimit = parseTokenLimit(env.ANTIGRAVITY_ACP_OUTPUT_LIMIT)
  const optOutputLimit =
    parseTokenLimit(options?.outputLimit) ?? parseTokenLimit(options?.modelOutputLimit)
  const outputLimit = envOutputLimit ?? optOutputLimit

  const outputLimits = mergeTokenLimitMaps(
    parseTokenLimitMap(options?.modelOutputLimits),
    parseTokenLimitMap(options?.outputLimits),
    parseTokenLimitMap(env.ANTIGRAVITY_ACP_OUTPUT_LIMITS),
  )

  return {
    turbo,
    sandbox,
    processPerSession,
    extraDirs,
    passthroughMcpServers,
    eagerMcpServers,
    forceAllToolsEager,
    mcpPassthroughMode,
    defaultMode,
    steerEnabled,
    nativeForms,
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    contextLimits,
    ...(outputLimit !== undefined ? { outputLimit } : {}),
    outputLimits,
  }
}

/**
 * Deduplicates and normalizes additional workspace directories for `--add-dir`,
 * excluding the primary `cwd`.
 */
export function normalizeExtraDirs(dirs: readonly string[], cwd?: string): string[] {
  const normalizedCwd = cwd ? path.resolve(cwd) : undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of dirs) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const resolved = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : normalizedCwd
        ? path.resolve(normalizedCwd, trimmed)
        : path.resolve(trimmed)
    if (normalizedCwd && resolved === normalizedCwd) continue
    if (seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

/** Check the original authority before URL silently drops an empty port,
 * encodes a Unicode host, or repairs missing slashes. Paths may be Unicode. */
export function isMcpHttpUrl(url: string): boolean {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1]
  if (!authority || /[^\x21-\x7e]|[@%]|:$/.test(authority) || /[\\\x00-\x1f\x7f]/.test(url)) return false
  return URL.canParse(url)
}

/**
 * Converts an OpenCode `Mcp.ServerConfig` into an ACP `session/new` `mcpServers`
 * entry. Disabled or incomplete configs return `undefined`.
 */
export function toAcpMcpServer(
  name: string,
  config: OpenCodeMcpServerConfig | undefined,
): AcpMcpServer | undefined {
  if (!name || !config || config.disabled === true) return undefined

  if (config.type === "remote") {
    const url = config.url?.trim()
    if (!url || !isMcpHttpUrl(url)) return undefined
    const headers = config.headers
      ? Object.entries(config.headers).map(([k, v]) => ({ name: k, value: String(v) }))
      : undefined
    return {
      type: "http",
      name,
      url,
      ...(headers && headers.length > 0 ? { headers } : {}),
    }
  }

  if (config.type === "local") {
    const [command, ...parts] = Array.isArray(config.command) ? config.command : []
    if (typeof command !== "string" || command.length === 0) return undefined
    const args = parts.filter((part): part is string => typeof part === "string")
    const env = config.environment
      ? Object.entries(config.environment).map(([k, v]) => ({ name: k, value: String(v) }))
      : []
    return {
      name,
      command,
      args,
      env,
    }
  }

  return undefined
}
