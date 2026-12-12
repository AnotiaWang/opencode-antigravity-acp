import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { OpenCodeMcpServerConfig } from "./config.js"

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
  } else if (NPX_LIKE_LAUNCHERS.has(canon[0])) {
    for (let i = 1; i < canon.length; i++) {
      const token = canon[i]
      if (token.startsWith("-")) continue
      if (isMcpRemotePackageSpec(token)) {
        argStart = i + 1
      }
      break
    }
  } else if (canon[0] === "node" || canon[0] === "bun" || canon[0] === "deno") {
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

function statFingerprint(targetPath: string): string {
  try {
    const st = fs.statSync(targetPath)
    return `${st.isDirectory() ? "d" : "f"}:${st.mtimeMs}:${st.size}`
  } catch {
    return "missing"
  }
}

function safeReadJson(filePath: string): unknown {
  try {
    const text = fs.readFileSync(filePath, "utf8")
    return JSON.parse(text)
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
): string {
  const trimmed = rawPath.trim()
  if (trimmed === "~") return homeDir
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2))
  }
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed)
  const primary = path.resolve(baseDir, trimmed)
  if (fs.existsSync(primary)) return primary
  if (fallbackRepoRoot) {
    const fallback = path.resolve(fallbackRepoRoot, trimmed)
    if (fs.existsSync(fallback)) return fallback
  }
  return primary
}

function readPluginEnabledOverrides(
  configPath: string,
  watched: Set<string>,
): Map<string, boolean> {
  watched.add(configPath)
  const map = new Map<string, boolean>()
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

function isPluginEnabled(
  pluginDir: string,
  dirName: string,
  overrides: ReadonlyMap<string, boolean>,
  watched: Set<string>,
): boolean {
  const manifestCandidates = [
    path.join(pluginDir, "plugin.json"),
    path.join(pluginDir, ".antigravity-plugin", "plugin.json"),
    path.join(pluginDir, ".gemini-plugin", "plugin.json"),
  ]
  for (const candidate of manifestCandidates) {
    watched.add(candidate)
  }

  const override = overrides.get(dirName)
  if (typeof override === "boolean") return override

  for (const candidate of manifestCandidates) {
    const manifest = safeReadJson(candidate)
    if (manifest && typeof manifest === "object") {
      if ((manifest as Record<string, unknown>).disabled === true) return false
      if ((manifest as Record<string, unknown>).enabled === false) return false
      return true
    }
  }
  return true
}

function readMcpConfigEntries(
  filePath: string,
  source: AgyMcpSource,
  watched: Set<string>,
  merged: Map<string, MergedEntry>,
  pluginName?: string,
): void {
  watched.add(filePath)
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
            enabled: rec.enabled !== undefined ? rec.enabled : prev.raw.enabled,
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

function scanPluginsDirectory(
  pluginsDir: string,
  overrides: ReadonlyMap<string, boolean>,
  watched: Set<string>,
  merged: Map<string, MergedEntry>,
  includeOnlyGroups?: readonly (readonly string[])[],
  exclude?: readonly string[],
): void {
  watched.add(pluginsDir)
  for (const entry of safeReadDirEntries(pluginsDir)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dirName = entry.name
    if (!matchesFilter(dirName, includeOnlyGroups, exclude)) continue
    const pluginDir = path.join(pluginsDir, dirName)
    try {
      if (!fs.statSync(pluginDir).isDirectory()) continue
    } catch {
      continue
    }
    if (!isPluginEnabled(pluginDir, dirName, overrides, watched)) continue
    readMcpConfigEntries(
      path.join(pluginDir, "mcp_config.json"),
      "plugin",
      watched,
      merged,
      dirName,
    )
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
): void {
  if (depth > MAX_PLUGINS_JSON_DEPTH) return
  const resolvedJsonPath = path.resolve(pluginsJsonPath)
  watched.add(resolvedJsonPath)
  let canonicalPath = resolvedJsonPath
  try {
    canonicalPath = fs.realpathSync(resolvedJsonPath)
  } catch {}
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
        const childPath = expandConfigPath(rec.path, homeDir, baseDir, fallbackRepoRoot)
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
        )
      }
    }

    if (Array.isArray(doc.entries)) {
      for (const item of doc.entries) {
        if (!item || typeof item !== "object") continue
        const rec = item as Record<string, unknown>
        if (typeof rec.path !== "string" || !rec.path.trim()) continue
        const entryDir = expandConfigPath(rec.path, homeDir, baseDir, fallbackRepoRoot)
        scanPluginsDirectory(
          entryDir,
          overrides,
          watched,
          merged,
          combineInclude(parseStringArrayField(rec.include_only)),
          combineExclude(parseStringArrayField(rec.exclude)),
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
    const jjPath = path.join(cur, ".jj")
    watched.add(jjPath)
    try {
      if (fs.existsSync(path.join(cur, ".git")) || fs.statSync(jjPath, { throwIfNoEntry: false })?.isDirectory()) {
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
    for (const dir of chain) {
      for (const dotDir of WORKSPACE_DOT_DIRS) {
        const wsRoot = path.join(dir, dotDir)
        watched.add(wsRoot)
        // Check if workspace root exists before scanning nested paths, while still watching wsRoot
        let wsExists = false
        try {
          wsExists = fs.statSync(wsRoot).isDirectory()
        } catch {
          wsExists = false
        }
        if (!wsExists) continue

        // Merge optional workspace config.json plugin overrides over global overrides
        const wsConfigPath = path.join(wsRoot, "config.json")
        const wsOverrides = new Map(globalOverrides)
        for (const [k, v] of readPluginEnabledOverrides(wsConfigPath, watched)) {
          wsOverrides.set(k, v)
        }

        scanPluginsDirectory(path.join(wsRoot, "plugins"), wsOverrides, watched, merged)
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
        )
        readMcpConfigEntries(path.join(wsRoot, "mcp_config.json"), "workspace", watched, merged)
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

/**
 * Discovers active (non-disabled) `agy` MCP servers.
 * Backwards-compatible wrapper around {@link discoverAgyMcpServers}.
 */
export function discoverActiveAgyMcpServers(
  options?: DiscoverAgyMcpOptions,
): readonly AgyMcpServerDescriptor[] {
  return discoverAgyMcpServers(options).active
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
 * matches any `agy` MCP server (active servers always take priority over
 * explicitly disabled entries):
 * 1. Normalized server name
 * 2. Normalized remote URL (including cross-transport `mcp-remote <url>`)
 * 3. Normalized stdio command + args
 */
export function findDuplicateAgyMcp(
  serverName: string,
  config: OpenCodeMcpServerConfig,
  agyServers: readonly AgyMcpServerDescriptor[],
): AgyMcpDuplicateMatch | undefined {
  if (!serverName || !config || agyServers.length === 0) return undefined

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

  let hasActive = false
  let hasDisabled = false
  for (const srv of agyServers) {
    if (srv.disabled) hasDisabled = true
    else hasActive = true
    if (hasActive && hasDisabled) break
  }

  if (hasActive && hasDisabled) {
    const active = agyServers.filter((s) => !s.disabled)
    const disabled = agyServers.filter((s) => s.disabled)
    return (
      matchAgyMcpTiered(serverName, normalizedName, ocUrl, ocCmd, active) ??
      matchAgyMcpTiered(serverName, normalizedName, ocUrl, ocCmd, disabled)
    )
  }

  return matchAgyMcpTiered(serverName, normalizedName, ocUrl, ocCmd, agyServers)
}
