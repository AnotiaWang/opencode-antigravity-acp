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

export interface ResolvedPluginConfig {
  readonly turbo: boolean
  readonly sandbox: boolean
  readonly extraDirs: readonly string[]
  readonly passthroughMcpServers: readonly string[]
  readonly mcpPassthroughMode: AcpMcpPassthroughMode
  readonly defaultMode: AcpMode
  readonly steerEnabled: boolean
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

function extractMcpServerShorthand(tokens: readonly string[]): {
  readonly mode?: AcpMcpPassthroughMode
  readonly servers: string[]
} {
  if (tokens.length === 1) {
    const normalized = tokens[0].trim().toLowerCase()
    if (normalized === "*" || normalized === "all") {
      return { mode: "all", servers: [] }
    }
    if (
      normalized === "dedup" ||
      normalized === "dedupe" ||
      normalized === "non-duplicate" ||
      normalized === "non_duplicate" ||
      normalized === "nonduplicate" ||
      normalized === "unique"
    ) {
      return { mode: "dedup", servers: [] }
    }
    if (normalized === "off" || normalized === "none") {
      return { mode: "off", servers: [] }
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
  const turbo = envTurbo ?? optTurbo ?? false

  const envSandbox = parseBoolFlag(env.ANTIGRAVITY_ACP_SANDBOX)
  const optSandbox = parseBoolFlag(options?.sandbox)
  const sandbox = envSandbox ?? optSandbox ?? false

  const envSteer = parseBoolFlag(env.ANTIGRAVITY_ACP_STEER)
  const optSteer = parseBoolFlag(options?.steer) ?? parseBoolFlag(options?.steerEnabled)
  const steerEnabled = envSteer ?? optSteer ?? true

  const extraDirs = uniqueStrings([
    ...parseStringList(options?.extraDirs),
    ...parseStringList(options?.addDirs),
    ...parseStringList(env.ANTIGRAVITY_ACP_ADD_DIRS, path.delimiter),
  ])

  const optServerTokens = uniqueStrings([
    ...parseStringList(options?.passthroughMcpServers),
    ...parseStringList(options?.mcpServers),
  ])
  const envServerTokens = parseStringList(env.ANTIGRAVITY_ACP_MCP_SERVERS, ",")
  const optShorthand = extractMcpServerShorthand(optServerTokens)
  const envShorthand = extractMcpServerShorthand(envServerTokens)

  const passthroughMcpServers = uniqueStrings([...optShorthand.servers, ...envShorthand.servers])

  const envMcpMode = parseMcpPassthroughMode(env.ANTIGRAVITY_ACP_MCP_MODE)
  const optMcpMode =
    parseMcpPassthroughMode(options?.mcpPassthroughMode) ??
    parseMcpPassthroughMode(options?.mcpMode)
  const mcpPassthroughMode: AcpMcpPassthroughMode =
    envMcpMode ?? optMcpMode ?? envShorthand.mode ?? optShorthand.mode ?? "manual"

  const optDefaultMode = parseAcpMode(options?.defaultMode)
  const defaultMode: AcpMode = turbo ? "turbo" : (optDefaultMode ?? "auto")

  return {
    turbo,
    sandbox,
    extraDirs,
    passthroughMcpServers,
    mcpPassthroughMode,
    defaultMode,
    steerEnabled,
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
    if (!url) return undefined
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
    const cmd = Array.isArray(config.command)
      ? config.command.filter((part): part is string => typeof part === "string" && part.length > 0)
      : []
    if (cmd.length === 0) return undefined
    const [command, ...args] = cmd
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
