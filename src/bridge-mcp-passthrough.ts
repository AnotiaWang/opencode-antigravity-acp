import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { AcpMcpServer, AcpProcess } from "./acp-client.js"
import {
  discoverAgyMcpServers,
  findDuplicateAgyMcp,
  type AgyMcpDuplicateMatch,
  type AgyMcpServerDescriptor,
  type DiscoveredAgyMcpServers,
} from "./agy-mcp-discovery.js"
import { computeEffectiveCodeModeCatalog } from "./bridge-context-sync.js"
import {
  CODE_MODE_ONLY_TOOLS,
  NATIVE_SHADOWED_TOOLS,
  PASSTHROUGH_MCP_STORAGE_KEY,
  PASSTHROUGH_MCP_STORAGE_KEY_V1,
  PROTECTED_RELAY_TOOLS,
  type BridgeSession,
  type SessionContextSnapshot,
} from "./bridge-types.js"
import { summarizeCodeModeNamespaces } from "./codemode-catalog.js"
import {
  parseMcpPassthroughMode,
  toAcpMcpServer,
  type OpenCodeMcpServerConfig,
} from "./config.js"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"
import { apiInstructionsSignature } from "./host-instructions.js"
import { validUpstreamHeader, type McpRelayServer, type McpToolDescriptor } from "./mcp-relay.js"
import type { AcpMcpPassthroughMode } from "./rpc.js"

export interface ResolvedPassthroughMcpEntry {
  readonly name: string
  readonly config: OpenCodeMcpServerConfig
  readonly disabled: boolean
  readonly duplicateOf?: AgyMcpDuplicateMatch
  readonly skippedByDedup: boolean
  readonly effectiveEnabled: boolean
  readonly manualSelected: boolean
  readonly acpServer?: AcpMcpServer
}

export interface ResolvedPassthroughMcps {
  readonly mode: AcpMcpPassthroughMode
  readonly agyServers: readonly AgyMcpServerDescriptor[]
  readonly entries: readonly ResolvedPassthroughMcpEntry[]
  readonly activeAcpServers: readonly AcpMcpServer[]
  readonly effectiveNames: readonly string[]
  readonly duplicateServerNames: ReadonlySet<string>
}

export interface BridgeMcpPassthroughHost {
  readonly ctx: Plugin.Context
  readonly defaultCwd: string
  readonly mcpRelay: McpRelayServer
  readonly sessions: ReadonlyMap<string, BridgeSession>
  readonly getAvailableMcpConfigs: () => ReadonlyMap<string, OpenCodeMcpServerConfig>
  readonly discoverAgyMcpsOverride?: (cwd: string) => readonly AgyMcpServerDescriptor[]
  readonly getMcpPassthroughMode: () => AcpMcpPassthroughMode
  readonly setMcpPassthroughModeValue: (mode: AcpMcpPassthroughMode) => void
  readonly getPassthroughMcpNames: () => ReadonlySet<string>
  readonly replacePassthroughMcpNames: (names: Set<string>) => void
  readonly getPassthroughLoadPromise: () => Promise<void> | null | undefined
  readonly setPassthroughLoadPromise: (p: Promise<void> | null | undefined) => void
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

function isExcludedByMcpPrefix(
  toolName: string,
  excludedPrefixes?: ReadonlySet<string>,
): boolean {
  if (!excludedPrefixes || excludedPrefixes.size === 0) return false
  if (PROTECTED_RELAY_TOOLS.has(toolName)) return false
  for (const prefix of excludedPrefixes) {
    if (toolName.startsWith(prefix)) return true
  }
  return false
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
  excludedMcpPrefixes?: ReadonlySet<string>,
  excludeCodeModeOnly = false,
  codeModeFallbackSummary?: string,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const used = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (NATIVE_SHADOWED_TOOLS.has(toolName)) continue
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
 * (the local relay URL changes on launch so agy fetches a fresh `tools/list`).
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

export function shouldMountOcRelay(s: BridgeSession): boolean {
  if (s.codeModeEnabled) return true
  return (s.contextSnapshot?.mcpDescriptors.length ?? 0) > 0
}

/**
 * Both eager and lazy calls must match the installed relay and a registered
 * tool. This also controls permission routing: never guess an agy alias from
 * its shape. Treating a relay as native makes dispatch wait on itself.
 */
export function isOcRelayToolCall(
  s: BridgeSession,
  toolName: string,
  rawInput?: unknown,
): boolean {
  const relay = s.acpRelayName
  const tools = s.contextSnapshot?.mcpSafeToOriginal
  if (!relay || !tools) return false
  const prefix = `mcp_${relay}_`
  if (toolName.startsWith(prefix)) return tools.has(toolName.slice(prefix.length))
  if (toolName.trim().toLowerCase() !== "call_mcp_tool") return false
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return false
  }
  const input = rawInput as Record<string, unknown>
  const serverName = input.ServerName ?? input.serverName ?? input.server_name
  const targetTool = input.ToolName ?? input.toolName ?? input.tool_name
  return (
    typeof serverName === "string" &&
    serverName.trim() === relay &&
    typeof targetTool === "string" &&
    tools.has(targetTool.trim())
  )
}

export function hasActiveHttpPassthrough(resolved: ResolvedPassthroughMcps): boolean {
  return resolved.activeAcpServers.some((srv) => "type" in srv && srv.type === "http")
}

function safeDiscoverAgyMcps(
  discoverAgyMcpsOverride: ((cwd: string) => readonly AgyMcpServerDescriptor[]) | undefined,
  cwd: string,
): DiscoveredAgyMcpServers {
  try {
    if (discoverAgyMcpsOverride) {
      const discovered = discoverAgyMcpsOverride(cwd)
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

function buildExcludedMcpPrefixes(
  host: Pick<BridgeMcpPassthroughHost, "getAvailableMcpConfigs" | "mcpRelay">,
  codeModeEnabled: boolean,
  resolved: ResolvedPassthroughMcps,
): {
  readonly serverNames: ReadonlySet<string>
  readonly prefixes: Set<string>
  readonly signature: string
} {
  const serverNames = new Set<string>()
  if (!codeModeEnabled) {
    // Pure ACP: never relay OpenCode MCP tools through `oc`; direct MCP
    // passthrough stays strictly governed by `mcpPassthroughMode` -> `mcpServers`.
    for (const name of host.getAvailableMcpConfigs().keys()) {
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
      if (!host.mcpRelay.isHttpProxyAuthRequired(name)) {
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

export function resolveEffectivePassthroughMcps(
  host: Pick<
    BridgeMcpPassthroughHost,
    | "getAvailableMcpConfigs"
    | "discoverAgyMcpsOverride"
    | "getMcpPassthroughMode"
    | "getPassthroughMcpNames"
  >,
  cwd: string,
): ResolvedPassthroughMcps {
  const mode = host.getMcpPassthroughMode()
  const discoveredAgy = safeDiscoverAgyMcps(host.discoverAgyMcpsOverride, cwd)
  const agyServers = discoveredAgy.active
  const agyDisabledServers = discoveredAgy.disabled
  const entries: ResolvedPassthroughMcpEntry[] = []
  const activeAcpServers: AcpMcpServer[] = []
  const effectiveNames: string[] = []
  const duplicateServerNames = new Set<string>()
  const passthroughMcpNames = host.getPassthroughMcpNames()

  for (const [name, config] of [...host.getAvailableMcpConfigs().entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const disabled = config.disabled === true
    const duplicateOf = findDuplicateAgyMcp(name, config, agyServers, agyDisabledServers)
    // Only exclude servers actively running in `agy` from Code Mode / `oc`
    // relay; servers explicitly disabled in `agy` are skipped from direct
    // passthrough in `dedup` mode (preventing backflow/budget blowup) while
    // staying reachable on demand inside Code Mode `execute`.
    if (!disabled && duplicateOf && !duplicateOf.disabledInAgy) {
      duplicateServerNames.add(name)
    }
    const manualSelected = passthroughMcpNames.has(name)
    const skippedByDedup = !disabled && mode === "dedup" && duplicateOf !== undefined
    const selected =
      !disabled &&
      (mode === "all"
        ? true
        : mode === "dedup"
          ? duplicateOf === undefined
          : mode === "manual"
            ? manualSelected
            : false)
    const acpServer = selected ? toAcpMcpServer(name, config) : undefined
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
      effectiveEnabled: !!acpServer,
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

export function syncHttpProxyTargets(
  host: BridgeMcpPassthroughHost,
  preResolvedCwd?: string,
  preResolved?: ResolvedPassthroughMcps,
): void {
  const activeNames = new Set<string>()
  const cwds = new Set<string>()
  if (preResolvedCwd) cwds.add(preResolvedCwd)
  for (const s of host.sessions.values()) {
    cwds.add(s.cwd)
  }
  if (cwds.size === 0) {
    cwds.add(host.defaultCwd)
  }

  const relayStarted = host.mcpRelay.isStarted()
  for (const cwd of cwds) {
    const resolved =
      preResolved && preResolvedCwd === cwd
        ? preResolved
        : resolveEffectivePassthroughMcps(host, cwd)
    for (const srv of resolved.activeAcpServers) {
      if ("type" in srv && srv.type === "http") {
        activeNames.add(srv.name)
        if (relayStarted) {
          host.mcpRelay.registerHttpProxy(srv.name, {
            url: srv.url,
            headers: srv.headers,
          })
        }
      }
    }
  }
  host.mcpRelay.syncHttpProxies(activeNames)
}

export function ensureFreshDescriptors(
  host: BridgeMcpPassthroughHost,
  s: BridgeSession,
  preResolved?: ResolvedPassthroughMcps,
): void {
  const snap = s.contextSnapshot
  if (!snap) return
  const resolved = preResolved ?? resolveEffectivePassthroughMcps(host, s.cwd)
  const { serverNames, prefixes, signature } = buildExcludedMcpPrefixes(
    host,
    s.codeModeEnabled,
    resolved,
  )
  const useFallbackSummary = s.systemPromptAppendSupported === false
  const filterKey = `${s.codeModeEnabled ? "code" : "pure"}:${signature}:${useFallbackSummary ? "fb" : "sp"}`
  if (snap.dedupFilterSignature === filterKey) return
  const effectiveCodeModeCatalog = computeEffectiveCodeModeCatalog(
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

export async function loadPersistedPassthroughMcps(host: BridgeMcpPassthroughHost): Promise<void> {
  if (host.getPassthroughLoadPromise() === null) return
  if (!host.getPassthroughLoadPromise()) {
    const p = (async () => {
      try {
        const rawV2 = await Effect.runPromise(host.ctx.storage.get(PASSTHROUGH_MCP_STORAGE_KEY))
        if (rawV2 && typeof rawV2 === "object" && !Array.isArray(rawV2)) {
          const rec = rawV2 as { readonly mode?: unknown; readonly servers?: unknown }
          const parsedMode = parseMcpPassthroughMode(rec.mode)
          if (parsedMode) {
            host.setMcpPassthroughModeValue(parsedMode)
          }
          if (Array.isArray(rec.servers)) {
            host.replacePassthroughMcpNames(
              new Set(
                rec.servers.filter(
                  (item): item is string => typeof item === "string" && item.trim().length > 0,
                ),
              ),
            )
          }
        } else {
          // Seamless read migration from legacy v1 `string[]` storage.
          const rawV1 = await Effect.runPromise(
            host.ctx.storage.get(PASSTHROUGH_MCP_STORAGE_KEY_V1),
          )
          if (Array.isArray(rawV1)) {
            host.replacePassthroughMcpNames(
              new Set(
                rawV1.filter(
                  (item): item is string => typeof item === "string" && item.trim().length > 0,
                ),
              ),
            )
          }
        }
      } catch {}
      host.setPassthroughLoadPromise(null)
    })()
    host.setPassthroughLoadPromise(p)
  }
  await host.getPassthroughLoadPromise()
}

export async function persistPassthroughMcps(host: BridgeMcpPassthroughHost): Promise<void> {
  try {
    await Effect.runPromise(
      host.ctx.storage.set(PASSTHROUGH_MCP_STORAGE_KEY, {
        mode: host.getMcpPassthroughMode(),
        servers: [...host.getPassthroughMcpNames()].sort(),
      }),
    )
  } catch {}
}

// agy keeps MCP registrations across session/close. A new URL refreshes
// tools/list, but reusing the name makes agy silently append a hash. Choose
// both ends of the binding ourselves, including on zero-turn warm refreshes.
const reservedRelayNames = new WeakMap<AcpProcess, Set<string>>()

export function buildMcpServersForSession(
  host: BridgeMcpPassthroughHost,
  cwd: string,
  proc: AcpProcess,
  relayUrl: string,
  resolved: ResolvedPassthroughMcps,
): { mcpServers: AcpMcpServer[]; relayName?: string } {
  const servers: AcpMcpServer[] = []
  const taken = reservedRelayNames.get(proc) ?? new Set<string>()
  reservedRelayNames.set(proc, taken)
  for (const server of [...resolved.agyServers, ...resolved.activeAcpServers]) {
    // Eager names flatten server and tool with an underscore.
    const prefix = /^(oc\d*)(?:_|$)/i.exec(server.name)?.[1]
    if (prefix) taken.add(prefix.toLowerCase())
  }
  let relayName: string | undefined
  if (relayUrl) {
    relayName = "oc"
    for (let n = 2; taken.has(relayName); n++) relayName = `oc${n}`
    taken.add(relayName)
    servers.push({
      type: "http",
      name: relayName,
      url: relayUrl,
      headers: host.mcpRelay.authHeaders(),
    })
  }
  const relayStarted = host.mcpRelay.isStarted()
  for (const srv of resolved.activeAcpServers) {
    if ("type" in srv && srv.type === "http" && relayStarted) {
      const proxyUrl = host.mcpRelay.registerHttpProxy(srv.name, {
        url: srv.url,
        headers: srv.headers,
      })
      servers.push({
        type: "http",
        name: srv.name,
        url: proxyUrl,
        headers: host.mcpRelay.authHeaders(),
      })
    } else if ("type" in srv && srv.type === "http" && srv.headers) {
      // A refresh may continue without the proxy if its listener could not start.
      servers.push({ ...srv, headers: srv.headers.filter(validUpstreamHeader) })
    } else {
      servers.push(srv)
    }
  }
  syncHttpProxyTargets(host, cwd, resolved)
  return { mcpServers: servers, relayName }
}

export function acpToolsSignatureForSession(
  host: BridgeMcpPassthroughHost,
  s: BridgeSession,
): string {
  const resolved = resolveEffectivePassthroughMcps(host, s.cwd)
  ensureFreshDescriptors(host, s, resolved)
  const base = acpToolsSignatureFor(s)
  const excludedSig = s.codeModeEnabled
    ? buildExcludedMcpPrefixes(host, true, resolved).signature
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
export function liveCodeModeCatalogForSession(
  host: BridgeMcpPassthroughHost,
  s: BridgeSession,
  preResolved?: ResolvedPassthroughMcps,
): string | undefined {
  if (!s.codeModeEnabled) return undefined
  const raw = s.contextSnapshot?.rawCodeModeCatalog
  if (!raw) return undefined
  const resolved = preResolved ?? resolveEffectivePassthroughMcps(host, s.cwd)
  const excluded = new Set<string>(resolved.duplicateServerNames)
  const configs = host.getAvailableMcpConfigs()
  for (const name of s.acpAttachedServerNames ?? []) {
    // A live session remembers its launch names after a config change has
    // removed an invalid HTTP target. Re-advertise the host namespace.
    if (configs.get(name)?.type === "remote" && host.mcpRelay.isStarted() && !host.mcpRelay.getHttpProxyTarget(name)) continue
    if (!host.mcpRelay.isHttpProxyAuthRequired(name)) excluded.add(name)
  }
  return computeEffectiveCodeModeCatalog(true, raw, excluded)
}

export function canSoftAcceptAcpToolDrift(s: BridgeSession): boolean {
  return (
    s.codeModeEnabled === true &&
    s.acpSessionHasDispatchedPrompt === true &&
    Boolean(s.acpSessionId) &&
    Boolean(s.proc) &&
    !s.proc!.isClosed
  )
}

export function applyContextSnapshotUpdate(
  host: BridgeMcpPassthroughHost,
  s: BridgeSession,
  input: {
    readonly systemText: string
    readonly agent: string
    readonly tools: Record<string, { readonly description: string; readonly input: any }>
    readonly codeModeCatalog?: string
    readonly apiInstructions?: ReadonlyMap<string, string>
  },
): void {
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
  const resolved = resolveEffectivePassthroughMcps(host, s.cwd)
  const { serverNames, prefixes: excludedMcpPrefixes, signature } = buildExcludedMcpPrefixes(
    host,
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
  const effectiveCodeModeCatalog = computeEffectiveCodeModeCatalog(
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
