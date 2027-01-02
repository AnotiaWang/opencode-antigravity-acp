import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isMcpHttpUrl, type OpenCodeMcpServerConfig } from "./config.js"

export type AgyMcpSource = "global" | "workspace" | "plugin"
export type AgyMcpMatchBy = "name" | "url" | "command"

export interface AgyMcpServerDescriptor {
  readonly name: string
  readonly normalizedName: string
  /** Omitted for name-only workspace disable overrides with no inherited transport. */
  readonly transport?: "stdio" | "http"
  /** Normalized remote endpoint URL (also populated for stdio `mcp-remote <url>`). */
  readonly normalizedUrl?: string
  /** Normalized stdio command + args signature (excludes env). */
  readonly normalizedCommand?: string
  readonly source: AgyMcpSource
  readonly sourcePath: string
  readonly pluginName?: string
  /** True when explicitly disabled in `agy` config (`disabled: true` or `enabled: false`). */
  readonly disabled?: boolean
}

export interface DiscoveredAgyMcpServers {
  readonly active: readonly AgyMcpServerDescriptor[]
  readonly disabled: readonly AgyMcpServerDescriptor[]
}

export interface AgyMcpDuplicateMatch {
  readonly agyName: string
  readonly matchBy: AgyMcpMatchBy
  readonly source: AgyMcpSource
  /** True when the matched server is explicitly disabled in `agy` config. */
  readonly disabledInAgy?: boolean
}

export interface DiscoverAgyMcpOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly useCache?: boolean
}

interface RawAgyMcpEntry {
  readonly command?: unknown
  readonly args?: unknown
  readonly url?: unknown
  readonly serverUrl?: unknown
  readonly disabled?: unknown
  readonly enabled?: unknown
}

interface MergedEntry {
  readonly name: string
  readonly raw: RawAgyMcpEntry
  readonly source: AgyMcpSource
  readonly sourcePath: string
  readonly pluginName?: string
}

interface CacheEntry {
  readonly watchedPaths: readonly string[]
  readonly fingerprints: readonly string[]
  readonly result: DiscoveredAgyMcpServers
}

const discoveryCache = new Map<string, CacheEntry>()

/** Clears the in-memory `mtimeMs` discovery cache (useful in tests). */
export function clearAgyMcpDiscoveryCache(): void {
  discoveryCache.clear()
}

/**
 * Workspace dot-directories scanned by `agy`, ordered from lowest to highest
 * precedence within the same directory so `.agents` overrides legacy aliases.
 */
const WORKSPACE_DOT_DIRS = ["_agent", "_agents", ".agent", ".agents"] as const

const KNOWN_LAUNCHERS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "uvx",
  "node",
  "python",
  "python3",
  "docker",
  "deno",
  "bun",
  "uv",
  "pnpm",
  "npm",
  "yarn",
  "mcp-remote",
])

const NPX_LIKE_LAUNCHERS = new Set(["npx", "pnpx", "bunx"])
const MAX_PLUGINS_JSON_DEPTH = 8

/**
 * Normalizes an MCP server name for case- and separator-insensitive matching
 * (e.g. `Figma` vs `figma`, `my_mcp.server` vs `my-mcp-server`).
 */
export function normalizeMcpServerName(name: string): string {
  const collapsed = name
    .trim()
    .toLowerCase()
    .replace(/[\s_.-]+/g, "-")
  const stripped = collapsed.replace(/^-+|-+$/g, "")
  return stripped || collapsed
}

/**
 * Normalizes a remote HTTP(S) MCP URL:
 * - lowercases scheme and hostname
 * - strips default ports (80 for http, 443 for https)
 * - strips trailing path slashes except root `/`
 * - sorts query parameters deterministically
 * - drops URL fragments and userinfo
 */
export function normalizeMcpUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  const protocol = parsed.protocol.toLowerCase()
  const hostname = parsed.hostname.toLowerCase()
  if (!hostname) return undefined
  let port = parsed.port
  if ((protocol === "http:" && port === "80") || (protocol === "https:" && port === "443")) {
    port = ""
  }
  const host = port ? `${hostname}:${port}` : hostname
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/"
  const queryEntries = [...parsed.searchParams.entries()].sort(
    ([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv),
  )
  const search = queryEntries.length > 0 ? `?${new URLSearchParams(queryEntries).toString()}` : ""
  return `${protocol}//${host}${pathname}${search}`
}

function stripWindowsExecSuffix(token: string): string {
  return token.replace(/\.(?:exe|cmd|bat)$/i, "")
}

function splitPathBasename(token: string): string {
  const parts = token.split(/[/\\]/)
  return parts[parts.length - 1] ?? token
}

function canonicalizeExecutable(rawExec: string): string {
  const trimmed = rawExec.trim()
  if (!trimmed) return ""
  const withoutSuffix = stripWindowsExecSuffix(trimmed)
  // agy 1.6.5 falls back to `node` on PATH for bare `agy-node` commands
  // (leaving explicit paths unchanged). Canonicalize bare `agy-node` only.
  if (!/[/\\:]/.test(withoutSuffix) && withoutSuffix.toLowerCase() === "agy-node") {
    return "node"
  }
  const base = splitPathBasename(withoutSuffix)
  const lowerBase = base.toLowerCase()
  if (KNOWN_LAUNCHERS.has(lowerBase)) {
    return lowerBase
  }
  return withoutSuffix
}

function stripLatestSuffix(pkgSpec: string): string {
  if (pkgSpec.length > 7 && /@latest$/i.test(pkgSpec)) {
    return pkgSpec.slice(0, -7)
  }
  return pkgSpec
}

function canonicalizeStdioParts(commandParts: readonly string[]): string[] | undefined {
  const parts = commandParts.filter((p): p is string => typeof p === "string" && p.length > 0)
  if (parts.length === 0) return undefined
  const canonExec = canonicalizeExecutable(parts[0])
  if (!canonExec) return undefined

  const rawArgs = parts.slice(1)
  if (NPX_LIKE_LAUNCHERS.has(canonExec)) {
    const out: string[] = [canonExec]
    let seenPackage = false
    for (let i = 0; i < rawArgs.length; i++) {
      const arg = rawArgs[i]
      if (!seenPackage) {
        if (arg === "-y" || arg === "--yes" || arg === "-q" || arg === "--quiet") {
          continue
        }
        if (arg === "--registry") {
          i++ // skip registry value
          continue
        }
        if (arg.startsWith("--registry=")) {
          continue
        }
        if (arg === "--") {
          continue
        }
        if (!arg.startsWith("-")) {
          seenPackage = true
          out.push(stripLatestSuffix(arg))
          continue
        }
      }
      out.push(arg)
    }
    return out
  }

  if (canonExec === "uvx") {
    const out: string[] = [canonExec]
    let seenPackage = false
    for (let i = 0; i < rawArgs.length; i++) {
      const arg = rawArgs[i]
      if (!seenPackage) {
        if (arg === "-q" || arg === "--quiet" || arg === "--refresh") {
          continue
        }
        if (arg === "--") {
          continue
        }
        if (!arg.startsWith("-")) {
          seenPackage = true
          out.push(arg)
          continue
        }
      }
      out.push(arg)
    }
    return out
  }

  return [canonExec, ...rawArgs]
}

/**
 * Produces a canonical stdio signature from `[command, ...args]`, ignoring `env`
 * and normalizing known launchers & runner-only flags while preserving all
 * positional/target arguments.
 */
export function normalizeStdioSignature(commandParts: readonly string[]): string | undefined {
  const canon = canonicalizeStdioParts(commandParts)
  if (!canon || canon.length === 0) return undefined
  return JSON.stringify(canon)
}

function isMcpRemotePackageSpec(spec: string): boolean {
  const withoutVersion = spec.startsWith("@")
    ? spec.replace(/^(@[^/]+\/[^@]+)(?:@.+)?$/, "$1")
    : spec.replace(/^([^@]+)(?:@.+)?$/, "$1")
  const base = splitPathBasename(stripWindowsExecSuffix(withoutVersion)).toLowerCase()
  return base === "mcp-remote"
}

const MCP_REMOTE_VALUE_FLAGS = new Set([
  "--header",
  "-H",
  "--http-header",
  "--transport",
  "--auth-timeout",
  "--host",
  "--port",
  "--proxy",
  "--resource",
  "--static-oauth-client-metadata",
  "--static-oauth-client-info",
])

/**
 * Extracts a normalized remote URL when a stdio command wraps a remote MCP via
 * `mcp-remote <url>` (either directly or via `npx`/`pnpx`/`bunx mcp-remote <url>`).
 */
export function extractMcpRemoteUrl(commandParts: readonly string[]): string | undefined {
  const canon = canonicalizeStdioParts(commandParts)
  if (!canon || canon.length < 2) return undefined

  let argStart = -1
  if (canon[0] === "mcp-remote") {
    argStart = 1
  } else if (
    NPX_LIKE_LAUNCHERS.has(canon[0]) ||
    canon[0] === "node" ||
    canon[0] === "bun" ||
    canon[0] === "deno"
  ) {
    for (let i = 1; i < canon.length; i++) {
      const token = canon[i]
      if (token.startsWith("-")) continue
      if (isMcpRemotePackageSpec(token)) {
        argStart = i + 1
      }
      break
    }
  }

  if (argStart < 0) return undefined

  for (let i = argStart; i < canon.length; i++) {
    const token = canon[i]
    if (MCP_REMOTE_VALUE_FLAGS.has(token)) {
      i++ // skip flag value
      continue
    }
    if (token.startsWith("-")) continue
    if (/^https?:\/\//i.test(token)) {
      return normalizeMcpUrl(token)
    }
  }
  return undefined
}

function canonicalizePath(targetPath: string): string | undefined {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(targetPath)
      : fs.realpathSync(targetPath)
  } catch {
    return undefined
  }
}

function stripWindowsExtendedPrefix(filePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(filePath)) {
    return `\\\\${filePath.slice(8)}`
  }
  if (filePath.startsWith("\\\\?\\")) {
    return filePath.slice(4)
  }
  return filePath
}

export function isPathInsideRoot(
  targetReal: string,
  rootReal: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") {
    const normRoot = stripWindowsExtendedPrefix(rootReal).toLowerCase()
    const normTarget = stripWindowsExtendedPrefix(targetReal).toLowerCase()
    const rel = path.win32.relative(normRoot, normTarget)
    if (rel === "") return true
    return (
      rel !== ".." &&
      !rel.startsWith("..\\") &&
      !rel.startsWith("../") &&
      !path.win32.isAbsolute(rel)
    )
  }
  const rel = path.posix.relative(rootReal, targetReal)
  if (rel === "") return true
  return rel !== ".." && !rel.startsWith("../") && !path.posix.isAbsolute(rel)
}

function isWithinAllowedRoot(
  targetPath: string,
  canonicalAllowedRoot: string | undefined,
): boolean {
  if (!canonicalAllowedRoot) return true
  const real = canonicalizePath(targetPath)
  if (!real) return false
  return isPathInsideRoot(real, canonicalAllowedRoot)
}

function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath)
    return true
  } catch {
    return false
  }
}

function statFingerprint(targetPath: string): string {
  let lst: fs.Stats
  try {
    lst = fs.lstatSync(targetPath)
  } catch {
    return "missing"
  }
  const real = canonicalizePath(targetPath)
  if (lst.isSymbolicLink()) {
    let targetPart = "dangling"
    try {
      const st = fs.statSync(targetPath)
      targetPart = `${st.isDirectory() ? "d" : "f"}:${st.mtimeMs}:${st.size}`
    } catch {}
    return `l:${lst.mtimeMs}:${lst.size}->${real ?? "dangling"}:${targetPart}`
  }
  return `${lst.isDirectory() ? "d" : "f"}:${lst.mtimeMs}:${lst.size}:${real ?? ""}`
}

/**
 * Parses JSON or JSONC (UTF-8 BOM, `//` line comments, `/* *\/` block
 * comments, and trailing commas before `}` / `]`) without breaking string
 * literals containing URLs (`https://`) or comment-like markers. Rejects
 * unclosed block comments and malformed empty/double commas such as `[,]` or
 * `[1,,]`.
 */
export function parseJsonc(raw: string): unknown {
  const input = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const len = input.length

  // Helper to scan past whitespace and comments starting at `start`.
  // Returns the index of the next significant token (or `len` at EOF).
  // Throws on an unclosed block comment.
  const skipWsAndComments = (start: number): number => {
    let idx = start
    while (idx < len) {
      const ch = input[idx]
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        idx++
        continue
      }
      if (ch === "/" && idx + 1 < len) {
        const next = input[idx + 1]
        if (next === "/") {
          idx += 2
          while (idx < len && input[idx] !== "\n" && input[idx] !== "\r") idx++
          continue
        }
        if (next === "*") {
          const end = input.indexOf("*/", idx + 2)
          if (end === -1) throw new SyntaxError("Unterminated block comment in JSONC")
          idx = end + 2
          continue
        }
      }
      break
    }
    return idx
  }

  let out = ""
  let inString = false
  let escaped = false
  let lastNonWs = ""

  for (let i = 0; i < len; ) {
    const ch = input[i]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
        lastNonWs = '"'
      }
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === "/" && i + 1 < len) {
      const next = input[i + 1]
      if (next === "/") {
        i += 2
        while (i < len && input[i] !== "\n" && input[i] !== "\r") i++
        out += " "
        continue
      }
      if (next === "*") {
        const end = input.indexOf("*/", i + 2)
        if (end === -1) throw new SyntaxError("Unterminated block comment in JSONC")
        // Preserve line structure loosely with a separating space so tokens never glue together.
        out += " "
        i = end + 2
        continue
      }
    }

    if (ch === ",") {
      const canStripTrailing =
        lastNonWs !== "" && lastNonWs !== "[" && lastNonWs !== "{" && lastNonWs !== ","
      if (canStripTrailing) {
        const lookahead = skipWsAndComments(i + 1)
        if (lookahead < len && (input[lookahead] === "}" || input[lookahead] === "]")) {
          // Drop single trailing comma; do not update lastNonWs so any preceding
          // comma (e.g. `[1,,]`) stays visible and fails JSON.parse().
          out += " "
          i++
          continue
        }
      }
      out += ch
      lastNonWs = ","
      i++
      continue
    }

    out += ch
    if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") {
      lastNonWs = ch
    }
    i++
  }

  return JSON.parse(out)
}

function safeReadJson(filePath: string): unknown {
  try {
    const text = fs.readFileSync(filePath, "utf8")
    return parseJsonc(text)
  } catch {
    return undefined
  }
}

function safeReadDirEntries(dirPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

function matchesPattern(name: string, pattern: string): boolean {
  if (!pattern) return false
  if (name === pattern) return true
  try {
    return new RegExp(`^(?:${pattern})$`).test(name)
  } catch {
    return false
  }
}

function matchesFilter(
  name: string,
  includeOnlyGroups?: readonly (readonly string[])[],
  exclude?: readonly string[],
): boolean {
  if (includeOnlyGroups && includeOnlyGroups.length > 0) {
    if (!includeOnlyGroups.every((group) => group.some((pat) => matchesPattern(name, pat)))) {
      return false
    }
  }
  if (exclude && exclude.length > 0) {
    if (exclude.some((pat) => matchesPattern(name, pat))) return false
  }
  return true
}

function expandConfigPath(
  rawPath: string,
  homeDir: string,
  baseDir: string,
  fallbackRepoRoot?: string,
  watched?: Set<string>,
): string {
  const trimmed = rawPath.trim()
  if (trimmed === "~") return homeDir
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2))
  }
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed)
  const primary = path.resolve(baseDir, trimmed)
  if (fallbackRepoRoot) {
    const fallback = path.resolve(fallbackRepoRoot, trimmed)
    if (fallback !== primary) {
      watched?.add(primary)
      watched?.add(fallback)
    }
    if (fs.existsSync(primary)) return primary
    if (fs.existsSync(fallback)) return fallback
  }
  return primary
}

function readPluginEnabledOverrides(
  configPath: string,
  watched: Set<string>,
  canonicalAllowedRoot?: string,
): Map<string, boolean> {
  watched.add(configPath)
  const map = new Map<string, boolean>()
  if (!isWithinAllowedRoot(configPath, canonicalAllowedRoot)) return map
  const parsed = safeReadJson(configPath)
  if (!parsed || typeof parsed !== "object") return map
  const plugins = (parsed as Record<string, unknown>).plugins
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return map
  for (const [dirName, entry] of Object.entries(plugins as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && typeof (entry as any).enabled === "boolean") {
      map.set(dirName, (entry as any).enabled)
    }
  }
  return map
}

type AgentPluginsSchemaClassification =
  | { readonly kind: "none" }
  | { readonly kind: "other" }
  | {
      readonly kind: "supported"
      readonly version: "1.0.0" | "1.1.0"
      readonly docType: "plugin" | "mcp"
    }
  | { readonly kind: "unsupported" }

const AGENT_PLUGINS_SCHEMA_PATH_RE = /^\/schemas\/(1\.0\.0|1\.1\.0)\/(plugin|mcp)\.schema\.json$/

function classifyAgentPluginsSchema(rawSchema: unknown): AgentPluginsSchemaClassification {
  if (typeof rawSchema !== "string") return { kind: "none" }
  const trimmed = rawSchema.trim()
  if (!trimmed) return { kind: "none" }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { kind: "other" }
  }
  if (parsed.hostname.toLowerCase() !== "agent-plugins.org") {
    return { kind: "other" }
  }
  if (parsed.protocol !== "https:") {
    return { kind: "unsupported" }
  }
  const match = AGENT_PLUGINS_SCHEMA_PATH_RE.exec(parsed.pathname)
  if (!match) return { kind: "unsupported" }
  return {
    kind: "supported",
    version: match[1] as "1.0.0" | "1.1.0",
    docType: match[2] as "plugin" | "mcp",
  }
}

interface InspectedPluginManifest {
  readonly loadable: boolean
  readonly enabled: boolean
  readonly agentPluginVersion?: "1.0.0" | "1.1.0"
}

function inspectPluginManifest(
  pluginDir: string,
  dirName: string,
  overrides: ReadonlyMap<string, boolean>,
  watched: Set<string>,
  canonicalAllowedRoot?: string,
): InspectedPluginManifest {
  // `.antigravity-plugin/plugin.json` takes precedence over root `plugin.json` per Antigravity docs.
  const manifestCandidates = [
    path.join(pluginDir, ".antigravity-plugin", "plugin.json"),
    path.join(pluginDir, "plugin.json"),
    path.join(pluginDir, ".gemini-plugin", "plugin.json"),
  ]
  let manifest: Record<string, unknown> | undefined
  for (const candidate of manifestCandidates) {
    // Check the metadata directory itself before following it to plugin.json.
    const dir = path.dirname(candidate)
    if (dir !== pluginDir && canonicalAllowedRoot) {
      watched.add(dir)
      if (pathExistsOrSymlink(dir) && !isWithinAllowedRoot(dir, canonicalAllowedRoot)) {
        return { loadable: false, enabled: false }
      }
    }
    watched.add(candidate)
    if (!pathExistsOrSymlink(candidate)) continue
    if (!isWithinAllowedRoot(candidate, canonicalAllowedRoot)) {
      return { loadable: false, enabled: false }
    }
    const parsed = safeReadJson(candidate)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      // Do not fall through past a corrupt higher-precedence manifest.
      return { loadable: false, enabled: false }
    }
    manifest = parsed as Record<string, unknown>
    break
  }

  let agentPluginVersion: "1.0.0" | "1.1.0" | undefined
  if (manifest) {
    const schemaInfo = classifyAgentPluginsSchema(manifest.$schema)
    if (schemaInfo.kind === "unsupported") {
      return { loadable: false, enabled: false }
    }
    if (schemaInfo.kind === "supported") {
      if (schemaInfo.docType !== "plugin") {
        return { loadable: false, enabled: false }
      }
      agentPluginVersion = schemaInfo.version
    }
  }

  const override = overrides.get(dirName)
  if (typeof override === "boolean") {
    return { loadable: true, enabled: override, agentPluginVersion }
  }

  if (manifest) {
    if (manifest.disabled === true || manifest.enabled === false) {
      return { loadable: true, enabled: false, agentPluginVersion }
    }
  }
  return { loadable: true, enabled: true, agentPluginVersion }
}

function readMcpConfigEntries(
  filePath: string,
  source: AgyMcpSource,
  watched: Set<string>,
  merged: Map<string, MergedEntry>,
  pluginName?: string,
  canonicalAllowedRoot?: string,
): void {
  watched.add(filePath)
  if (!isWithinAllowedRoot(filePath, canonicalAllowedRoot)) return
  const parsed = safeReadJson(filePath)
  if (!parsed || typeof parsed !== "object") return
  const rawServers = (parsed as Record<string, unknown>).mcpServers
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) return

  for (const [name, value] of Object.entries(rawServers as Record<string, unknown>)) {
    if (!name || !value || typeof value !== "object" || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    const hasOwnTransport =
      (typeof rec.command === "string" && rec.command.trim().length > 0) ||
      (typeof rec.url === "string" && rec.url.trim().length > 0) ||
      (typeof rec.serverUrl === "string" && rec.serverUrl.trim().length > 0)
    const prev = merged.get(name)
    // Extract ONLY non-secret fields; never retain `env`, `headers`, or `env_http_headers`.
    const sanitized: RawAgyMcpEntry =
      !hasOwnTransport && prev
        ? {
            command: prev.raw.command,
            args: prev.raw.args,
            url: prev.raw.url,
            serverUrl: prev.raw.serverUrl,
            disabled: rec.disabled !== undefined
              ? rec.disabled
              : rec.enabled === true ? false : prev.raw.disabled,
            enabled: rec.enabled !== undefined
              ? rec.enabled
              : rec.disabled === false ? true : prev.raw.enabled,
          }
        : {
            command: rec.command,
            args: rec.args,
            url: rec.url,
            serverUrl: rec.serverUrl,
            disabled: rec.disabled,
            enabled: rec.enabled,
          }
    merged.set(name, {
      name,
      raw: sanitized,
      source,
      sourcePath: filePath,
      ...(pluginName ? { pluginName } : {}),
    })
  }
}

function expandPluginRootToken(value: string, canonicalPluginDir: string): string {
  return value.includes("${PLUGIN_ROOT}")
    ? value.replaceAll("${PLUGIN_ROOT}", () => canonicalPluginDir)
    : value
}

function isRelativePathCommand(command: string): boolean {
  if (path.isAbsolute(command)) return false
  return command.includes("/") || command.includes("\\")
}

function readPortablePluginMcpEntries(
  pluginDir: string,
  canonicalPluginDir: string,
  dirName: string,
  expectedAgentPluginVersion: "1.0.0" | "1.1.0" | undefined,
  watched: Set<string>,
  merged: Map<string, MergedEntry>,
  canonicalAllowedRoot?: string,
): void {
  const mcpJsonPath = path.join(pluginDir, "mcp.json")
  const overlayPath = path.join(pluginDir, "com.google.antigravity", "mcp_config.json")
  watched.add(mcpJsonPath)
  watched.add(overlayPath)

  if (!pathExistsOrSymlink(mcpJsonPath)) return
  if (!isWithinAllowedRoot(mcpJsonPath, canonicalAllowedRoot)) return

  const parsed = safeReadJson(mcpJsonPath)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
  const doc = parsed as Record<string, unknown>

  const schemaInfo = classifyAgentPluginsSchema(doc.$schema)
  if (schemaInfo.kind === "unsupported") return
  if (schemaInfo.kind === "supported") {
    if (schemaInfo.docType !== "mcp") return
    if (expectedAgentPluginVersion && schemaInfo.version !== expectedAgentPluginVersion) return
  } else if (expectedAgentPluginVersion) {
    // Agent Plugins spec requires mcp.json to declare the matching release schema version.
    return
  }

  const rawServers = doc.mcpServers
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) return

  // Parse into a plugin-local map first so the Antigravity overlay can NEVER
  // mutate or disable servers declared by other plugins or global configs.
  const pluginLocal = new Map<string, MergedEntry>()
  for (const [name, value] of Object.entries(rawServers as Record<string, unknown>)) {
    if (!name || !value || typeof value !== "object" || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    const transportType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : ""

    if (transportType === "stdio") {
      if (typeof rec.command !== "string" || !rec.command.trim()) continue
      const rawCmd = rec.command.trim()
      const usesPluginRoot = rawCmd.includes("${PLUGIN_ROOT}")
      let expandedCmd = expandPluginRootToken(rawCmd, canonicalPluginDir)
      if (usesPluginRoot || isRelativePathCommand(rawCmd)) {
        const resolvedCmd = path.resolve(canonicalPluginDir, expandedCmd)
        watched.add(resolvedCmd)
        if (canonicalAllowedRoot) {
          const canonicalCmd = canonicalizePath(resolvedCmd)
          if (canonicalCmd) {
            if (!isPathInsideRoot(canonicalCmd, canonicalAllowedRoot)) continue
            expandedCmd = canonicalCmd
          } else if (!isPathInsideRoot(resolvedCmd, canonicalAllowedRoot)) {
            continue
          } else {
            expandedCmd = resolvedCmd
          }
        } else {
          expandedCmd = resolvedCmd
        }
      }
      const expandedArgs = Array.isArray(rec.args)
        ? rec.args
            .filter((a): a is string => typeof a === "string")
            .map((a) => expandPluginRootToken(a, canonicalPluginDir))
        : undefined
      pluginLocal.set(name, {
        name,
        raw: {
          command: expandedCmd,
          ...(expandedArgs ? { args: expandedArgs } : {}),
        },
        source: "plugin",
        sourcePath: mcpJsonPath,
        pluginName: dirName,
      })
    } else if (transportType === "streamable-http" || transportType === "sse") {
      if (typeof rec.url !== "string" || !rec.url.trim()) continue
      pluginLocal.set(name, {
        name,
        raw: { url: rec.url.trim() },
        source: "plugin",
        sourcePath: mcpJsonPath,
        pluginName: dirName,
      })
    }
  }

  if (pluginLocal.size === 0) return

  // Apply Antigravity-only overlay (`com.google.antigravity/mcp_config.json`) strictly
  // to servers declared in this plugin's `mcp.json`, without overriding transport fields.
  if (pathExistsOrSymlink(overlayPath) && isWithinAllowedRoot(overlayPath, canonicalAllowedRoot)) {
    const overlayParsed = safeReadJson(overlayPath)
    const overlayServers =
      overlayParsed && typeof overlayParsed === "object" && !Array.isArray(overlayParsed)
        ? (overlayParsed as Record<string, unknown>).mcpServers
        : undefined
    if (overlayServers && typeof overlayServers === "object" && !Array.isArray(overlayServers)) {
      for (const [name, value] of Object.entries(overlayServers as Record<string, unknown>)) {
        const existing = pluginLocal.get(name)
        if (!existing || !value || typeof value !== "object" || Array.isArray(value)) continue
        const rec = value as Record<string, unknown>
        if (rec.disabled !== undefined || rec.enabled !== undefined) {
          pluginLocal.set(name, {
            ...existing,
            raw: {
              ...existing.raw,
              ...(rec.disabled !== undefined ? { disabled: rec.disabled } : {}),
              ...(rec.enabled !== undefined ? { enabled: rec.enabled } : {}),
            },
          })
        }
      }
    }
  }

  for (const [name, entry] of pluginLocal) {
    merged.set(name, entry)
  }
}

function scanPluginsDirectory(
  pluginsDir: string,
  overrides: ReadonlyMap<string, boolean>,
  watched: Set<string>,
  merged: Map<string, MergedEntry>,
  includeOnlyGroups?: readonly (readonly string[])[],
  exclude?: readonly string[],
  canonicalAllowedRoot?: string,
): void {
  watched.add(pluginsDir)
  if (!isWithinAllowedRoot(pluginsDir, canonicalAllowedRoot)) return
  for (const entry of safeReadDirEntries(pluginsDir)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dirName = entry.name
    if (!matchesFilter(dirName, includeOnlyGroups, exclude)) continue
    const pluginDir = path.join(pluginsDir, dirName)
    watched.add(pluginDir)
    const canonicalPluginDir = canonicalizePath(pluginDir)
    if (!canonicalPluginDir) continue
    if (canonicalAllowedRoot && !isPathInsideRoot(canonicalPluginDir, canonicalAllowedRoot)) {
      continue
    }
    try {
      if (!fs.statSync(canonicalPluginDir).isDirectory()) continue
    } catch {
      continue
    }
    // A plugin may itself be a trusted link. Confined metadata belongs to
    // the resolved plugin, even when its sibling is in the same repository.
    const confineManifest = canonicalAllowedRoot || [pluginDir, canonicalPluginDir].some(
      dir => dir.split(path.sep).includes("plugin_data"),
    )
    const inspected = inspectPluginManifest(
      pluginDir,
      dirName,
      overrides,
      watched,
      confineManifest ? canonicalPluginDir : undefined,
    )
    if (!inspected.loadable || !inspected.enabled) continue

    const nativeMcpConfigPath = path.join(pluginDir, "mcp_config.json")
    const portableMcpPath = path.join(pluginDir, "mcp.json")
    const overlayPath = path.join(pluginDir, "com.google.antigravity", "mcp_config.json")
    watched.add(nativeMcpConfigPath)
    watched.add(portableMcpPath)
    watched.add(overlayPath)

    if (inspected.agentPluginVersion) {
      readPortablePluginMcpEntries(
        pluginDir,
        canonicalPluginDir,
        dirName,
        inspected.agentPluginVersion,
        watched,
        merged,
        canonicalAllowedRoot,
      )
    } else if (pathExistsOrSymlink(nativeMcpConfigPath)) {
      readMcpConfigEntries(
        nativeMcpConfigPath,
        "plugin",
        watched,
        merged,
        dirName,
        canonicalAllowedRoot,
      )
    } else if (pathExistsOrSymlink(portableMcpPath)) {
      readPortablePluginMcpEntries(
        pluginDir,
        canonicalPluginDir,
        dirName,
        undefined,
        watched,
        merged,
        canonicalAllowedRoot,
      )
    }
  }
}

function parseStringArrayField(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.filter((v): v is string => typeof v === "string" && v.length > 0)
  return out.length > 0 ? out : undefined
}

function scanPluginsJson(
  pluginsJsonPath: string,
  homeDir: string,
  baseDir: string,
  fallbackRepoRoot: string | undefined,
  overrides: ReadonlyMap<string, boolean>,
  watched: Set<string>,
  merged: Map<string, MergedEntry>,
  activePaths: Set<string>,
  depth: number,
  inheritedIncludeGroups?: readonly (readonly string[])[],
  inheritedExclude?: readonly string[],
  canonicalAllowedRoot?: string,
): void {
  if (depth > MAX_PLUGINS_JSON_DEPTH) return
  const resolvedJsonPath = path.resolve(pluginsJsonPath)
  watched.add(resolvedJsonPath)
  const canonicalPath = canonicalizePath(resolvedJsonPath)
  if (!canonicalPath) return
  if (canonicalAllowedRoot && !isPathInsideRoot(canonicalPath, canonicalAllowedRoot)) return
  if (activePaths.has(canonicalPath)) return

  const parsed = safeReadJson(resolvedJsonPath)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
  const doc = parsed as Record<string, unknown>

  const combineInclude = (
    local?: readonly string[],
  ): readonly (readonly string[])[] | undefined => {
    if (!local) return inheritedIncludeGroups
    return [...(inheritedIncludeGroups ?? []), local]
  }
  const combineExclude = (local?: readonly string[]): readonly string[] | undefined => {
    const out = [...(inheritedExclude ?? []), ...(local ?? [])]
    return out.length > 0 ? out : undefined
  }

  activePaths.add(canonicalPath)
  try {
    if (Array.isArray(doc.inherits)) {
      for (const item of doc.inherits) {
        if (!item || typeof item !== "object") continue
        const rec = item as Record<string, unknown>
        if (typeof rec.path !== "string" || !rec.path.trim()) continue
        const childPath = expandConfigPath(rec.path, homeDir, baseDir, fallbackRepoRoot, watched)
        scanPluginsJson(
          childPath,
          homeDir,
          path.dirname(childPath),
          fallbackRepoRoot,
          overrides,
          watched,
          merged,
          activePaths,
          depth + 1,
          combineInclude(parseStringArrayField(rec.include_only)),
          combineExclude(parseStringArrayField(rec.exclude)),
          canonicalAllowedRoot,
        )
      }
    }

    if (Array.isArray(doc.entries)) {
      for (const item of doc.entries) {
        if (!item || typeof item !== "object") continue
        const rec = item as Record<string, unknown>
        if (typeof rec.path !== "string" || !rec.path.trim()) continue
        const entryDir = expandConfigPath(rec.path, homeDir, baseDir, fallbackRepoRoot, watched)
        scanPluginsDirectory(
          entryDir,
          overrides,
          watched,
          merged,
          combineInclude(parseStringArrayField(rec.include_only)),
          combineExclude(parseStringArrayField(rec.exclude)),
          canonicalAllowedRoot,
        )
      }
    }
  } finally {
    activePaths.delete(canonicalPath)
  }
}

function findWorkspaceChain(cwd: string, watched: Set<string>): { readonly repoRoot?: string; readonly chain: readonly string[] } {
  const resolved = path.resolve(cwd)
  const ancestors: string[] = []
  let cur = resolved
  for (;;) {
    ancestors.push(cur)
    // A Git worktree may have a .git file. Non-colocated Jujutsu and
    // secondary workspaces have a .jj directory and no top-level .git.
    const gitPath = path.join(cur, ".git")
    const jjPath = path.join(cur, ".jj")
    watched.add(gitPath)
    watched.add(jjPath)
    try {
      if (fs.existsSync(gitPath) || fs.statSync(jjPath, { throwIfNoEntry: false })?.isDirectory()) {
        return { repoRoot: cur, chain: ancestors.reverse() }
      }
    } catch {}
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  // No repository ancestor found: scan only `cwd`.
  return { repoRoot: undefined, chain: [resolved] }
}

function toDescriptor(entry: MergedEntry): AgyMcpServerDescriptor | undefined {
  const { raw } = entry
  const isDisabled = raw.disabled === true || raw.enabled === false

  const rawUrl =
    typeof raw.url === "string" && raw.url.trim().length > 0
      ? raw.url
      : typeof raw.serverUrl === "string" && raw.serverUrl.trim().length > 0
        ? raw.serverUrl
        : undefined

  if (rawUrl) {
    // agy 1.6.4 rejects invalid HTTP servers. They must not shadow a
    // working host tool by name either. Keep explicit disable overrides.
    const url = rawUrl.trim()
    if (!isDisabled && !/^unix:\/\//i.test(url) && !isMcpHttpUrl(url)) return undefined
    return {
      name: entry.name,
      normalizedName: normalizeMcpServerName(entry.name),
      transport: "http",
      normalizedUrl: normalizeMcpUrl(rawUrl),
      source: entry.source,
      sourcePath: entry.sourcePath,
      ...(entry.pluginName ? { pluginName: entry.pluginName } : {}),
      ...(isDisabled ? { disabled: true } : {}),
    }
  }

  if (typeof raw.command === "string" && raw.command.trim().length > 0) {
    const args = Array.isArray(raw.args)
      ? raw.args.filter((a): a is string => typeof a === "string")
      : []
    const cmdParts = [raw.command, ...args]
    const normalizedCommand = normalizeStdioSignature(cmdParts)
    const remoteViaStdio = extractMcpRemoteUrl(cmdParts)
    return {
      name: entry.name,
      normalizedName: normalizeMcpServerName(entry.name),
      transport: "stdio",
      ...(remoteViaStdio ? { normalizedUrl: remoteViaStdio } : {}),
      ...(normalizedCommand ? { normalizedCommand } : {}),
      source: entry.source,
      sourcePath: entry.sourcePath,
      ...(entry.pluginName ? { pluginName: entry.pluginName } : {}),
      ...(isDisabled ? { disabled: true } : {}),
    }
  }

  if (isDisabled) {
    return {
      name: entry.name,
      normalizedName: normalizeMcpServerName(entry.name),
      source: entry.source,
      sourcePath: entry.sourcePath,
      ...(entry.pluginName ? { pluginName: entry.pluginName } : {}),
      disabled: true,
    }
  }

  return undefined
}

/**
 * Discovers `agy` MCP servers (both `active` and explicitly `disabled`) in
 * precedence order:
 * 1. Global enabled plugins (`~/.gemini/config/plugins/` & `plugins.json`)
 * 2. Global `~/.gemini/config/mcp_config.json`
 * 3. Ancestor-to-cwd workspace (walking up to `.git` or `.jj`, or just `cwd` if none):
 *    enabled plugins & `.agents/`, `.agent/`, `_agents/`, `_agent/` `mcp_config.json`
 *
 * Higher precedence overrides lower (including workspace `disabled: true`
 * overriding a globally enabled server, or workspace `enabled: true` re-enabling
 * a globally disabled server). Fails open to empty lists on missing or malformed
 * files, caches results using `mtimeMs`/size fingerprints, and never reads stale
 * `~/.gemini/antigravity*\/mcp/` tool-schema caches.
 */
export function discoverAgyMcpServers(
  options?: DiscoverAgyMcpOptions,
): DiscoveredAgyMcpServers {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir())
  const cwd = options?.cwd ? path.resolve(options.cwd) : undefined
  const useCache = options?.useCache !== false
  const cacheKey = `${homeDir}\0${cwd ?? ""}`

  if (useCache) {
    const cached = discoveryCache.get(cacheKey)
    if (cached) {
      let fresh = true
      for (let i = 0; i < cached.watchedPaths.length; i++) {
        if (statFingerprint(cached.watchedPaths[i]) !== cached.fingerprints[i]) {
          fresh = false
          break
        }
      }
      if (fresh) return cached.result
    }
  }

  const watched = new Set<string>()
  const merged = new Map<string, MergedEntry>()

  const globalRoot = path.join(homeDir, ".gemini", "config")
  const globalOverrides = readPluginEnabledOverrides(path.join(globalRoot, "config.json"), watched)

  // 1. Global enabled plugins
  scanPluginsDirectory(path.join(globalRoot, "plugins"), globalOverrides, watched, merged)
  scanPluginsJson(
    path.join(globalRoot, "plugins.json"),
    homeDir,
    globalRoot,
    undefined,
    globalOverrides,
    watched,
    merged,
    new Set(),
    0,
  )

  // 2. Global mcp_config.json
  readMcpConfigEntries(path.join(globalRoot, "mcp_config.json"), "global", watched, merged)

  // 3. Ancestor-to-cwd workspace plugins & mcp_config.json
  if (cwd) {
    const { repoRoot, chain } = findWorkspaceChain(cwd, watched)
    const workspaceRoot = repoRoot ?? cwd
    watched.add(workspaceRoot)
    const canonicalAllowedRoot = canonicalizePath(workspaceRoot)
    if (canonicalAllowedRoot) {
      for (const dir of chain) {
        for (const dotDir of WORKSPACE_DOT_DIRS) {
          const wsRoot = path.join(dir, dotDir)
          watched.add(wsRoot)
          // Check if workspace root exists and stays confined within the canonical
          // workspace root before scanning nested paths, while still watching wsRoot.
          let wsExists = false
          try {
            wsExists =
              fs.statSync(wsRoot).isDirectory() &&
              isWithinAllowedRoot(wsRoot, canonicalAllowedRoot)
          } catch {
            wsExists = false
          }
          if (!wsExists) continue

          // Merge optional workspace config.json plugin overrides over global overrides
          const wsConfigPath = path.join(wsRoot, "config.json")
          const wsOverrides = new Map(globalOverrides)
          for (const [k, v] of readPluginEnabledOverrides(
            wsConfigPath,
            watched,
            canonicalAllowedRoot,
          )) {
            wsOverrides.set(k, v)
          }

          scanPluginsDirectory(
            path.join(wsRoot, "plugins"),
            wsOverrides,
            watched,
            merged,
            undefined,
            undefined,
            canonicalAllowedRoot,
          )
          scanPluginsJson(
            path.join(wsRoot, "plugins.json"),
            homeDir,
            dir,
            repoRoot,
            wsOverrides,
            watched,
            merged,
            new Set(),
            0,
            undefined,
            undefined,
            canonicalAllowedRoot,
          )
          readMcpConfigEntries(
            path.join(wsRoot, "mcp_config.json"),
            "workspace",
            watched,
            merged,
            undefined,
            canonicalAllowedRoot,
          )
        }
      }
    }
  }

  const active: AgyMcpServerDescriptor[] = []
  const disabled: AgyMcpServerDescriptor[] = []
  for (const entry of merged.values()) {
    const desc = toDescriptor(entry)
    if (!desc) continue
    if (desc.disabled) disabled.push(desc)
    else active.push(desc)
  }
  active.sort((a, b) => a.name.localeCompare(b.name))
  disabled.sort((a, b) => a.name.localeCompare(b.name))

  const result: DiscoveredAgyMcpServers = { active, disabled }

  if (useCache) {
    const watchedPaths = [...watched]
    const fingerprints = watchedPaths.map((p) => statFingerprint(p))
    discoveryCache.set(cacheKey, { watchedPaths, fingerprints, result })
  }

  return result
}

function matchAgyMcpTiered(
  serverName: string,
  normalizedName: string,
  ocUrl: string | undefined,
  ocCmd: string | undefined,
  candidates: readonly AgyMcpServerDescriptor[],
): AgyMcpDuplicateMatch | undefined {
  if (candidates.length === 0) return undefined

  // Tier 1: Normalized server name
  for (const srv of candidates) {
    if (srv.name === serverName || (normalizedName.length > 0 && srv.normalizedName === normalizedName)) {
      return {
        agyName: srv.name,
        matchBy: "name",
        source: srv.source,
        ...(srv.disabled ? { disabledInAgy: true } : {}),
      }
    }
  }

  // Tier 2: Normalized remote URL (including cross-transport stdio `mcp-remote <url>`)
  if (ocUrl) {
    for (const srv of candidates) {
      if (srv.normalizedUrl && srv.normalizedUrl === ocUrl) {
        return {
          agyName: srv.name,
          matchBy: "url",
          source: srv.source,
          ...(srv.disabled ? { disabledInAgy: true } : {}),
        }
      }
    }
  }

  // Tier 3: Normalized stdio command + args
  if (ocCmd) {
    for (const srv of candidates) {
      if (srv.normalizedCommand && srv.normalizedCommand === ocCmd) {
        return {
          agyName: srv.name,
          matchBy: "command",
          source: srv.source,
          ...(srv.disabled ? { disabledInAgy: true } : {}),
        }
      }
    }
  }

  return undefined
}

/**
 * Tiered deduplication matcher checking whether an OpenCode MCP server
 * matches any `agy` MCP server (when `disabledAgyServers` is provided, active
 * servers always take priority over explicitly disabled entries without
 * normalizing the candidate twice):
 * 1. Normalized server name
 * 2. Normalized remote URL (including cross-transport `mcp-remote <url>`)
 * 3. Normalized stdio command + args
 */
export function findDuplicateAgyMcp(
  serverName: string,
  config: OpenCodeMcpServerConfig,
  agyServers: readonly AgyMcpServerDescriptor[],
  disabledAgyServers?: readonly AgyMcpServerDescriptor[],
): AgyMcpDuplicateMatch | undefined {
  if (!serverName || !config || (agyServers.length === 0 && !disabledAgyServers?.length)) {
    return undefined
  }

  const normalizedName = normalizeMcpServerName(serverName)
  const ocUrl =
    config.type === "remote"
      ? normalizeMcpUrl(config.url)
      : config.type === "local" && Array.isArray(config.command)
        ? extractMcpRemoteUrl(config.command)
        : undefined
  const ocCmd =
    config.type === "local" && Array.isArray(config.command)
      ? normalizeStdioSignature(config.command)
      : undefined

  return (
    (agyServers.length > 0
      ? matchAgyMcpTiered(serverName, normalizedName, ocUrl, ocCmd, agyServers)
      : undefined) ??
    (disabledAgyServers && disabledAgyServers.length > 0
      ? matchAgyMcpTiered(serverName, normalizedName, ocUrl, ocCmd, disabledAgyServers)
      : undefined)
  )
}
