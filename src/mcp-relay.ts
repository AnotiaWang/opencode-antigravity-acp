import http from "node:http"
import crypto from "node:crypto"
import { isMcpHttpUrl } from "./config.js"
import { stripUnsafeInternalLines } from "./history-sanitizer.js"
import { PLUGIN_VERSION } from "./version.js"

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, any>
}

export type McpToolResultContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

export interface McpCallToolResult {
  readonly content: ReadonlyArray<McpToolResultContentBlock>
  readonly isError?: boolean
}

export interface McpRelayHandlers {
  readonly warn?: (message: string) => void
  readonly getTools: (sessionID: string) => McpToolDescriptor[]
  readonly callTool: (
    sessionID: string,
    toolName: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpCallToolResult>
  readonly onProxyAuthStateChanged?: (name: string, authRequired: boolean) => void
}

export interface McpHttpProxyTarget {
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

const ALWAYS_LOAD_RELAY_TOOLS = new Set(["execute", "subagent"])
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
])

const SCHEMA_ARRAY_KEYS = new Set(["prefixItems", "anyOf", "oneOf", "allOf"])

const SINGLE_SUBSCHEMA_KEYS = new Set([
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
])

const FORWARDED_PROXY_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-session-id",
  "last-event-id",
  "mcp-protocol-version",
] as const

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]
const MANAGED_REQUEST_HEADERS = new Set([...HOP_BY_HOP_HEADERS, "host", "expect", "proxy-connection"])
const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  // fetch transparently decompresses response bodies, so upstream encoding/length
  // headers no longer match the decoded payload we forward.
  "content-encoding",
])

export function validUpstreamHeader({ name, value }: { name: string; value: string }): boolean {
  if (MANAGED_REQUEST_HEADERS.has(name.toLowerCase()) ||
    name.length + Buffer.byteLength(value) > http.maxHeaderSize) return false
  try {
    http.validateHeaderName(name)
    http.validateHeaderValue(name, value)
    return true
  } catch {
    return false
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function cloneValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (!value || typeof value !== "object") return value
  if (seen.has(value)) return seen.get(value)
  if (Array.isArray(value)) {
    const arr: unknown[] = []
    seen.set(value, arr)
    for (const item of value) {
      arr.push(cloneValue(item, seen))
    }
    return arr
  }
  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const [k, v] of Object.entries(value)) {
    copy[k] = cloneValue(v, seen)
  }
  return copy
}

function enumValueKey(value: unknown): string | undefined {
  if (value === null) return "null"
  const t = typeof value
  if (t === "string") return `s:${value}`
  if (t === "number") return `n:${Object.is(value, -0) ? "-0" : String(value)}`
  if (t === "boolean") return `b:${String(value)}`
  if (t === "undefined") return "undefined"
  try {
    return `j:${JSON.stringify(value)}`
  } catch {
    return undefined
  }
}

function dedupeNonEmptyEnum(raw: readonly unknown[]): unknown[] {
  const seenKeys = new Set<string>()
  const seenRefs = new Set<unknown>()
  const out: unknown[] = []
  for (const v of raw) {
    if (v === "") continue
    const key = enumValueKey(v)
    if (key !== undefined) {
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
    } else {
      if (seenRefs.has(v)) continue
      seenRefs.add(v)
    }
    out.push(v)
  }
  return out
}

function enumContains(values: readonly unknown[], candidate: unknown): boolean {
  const candKey = enumValueKey(candidate)
  for (const v of values) {
    if (Object.is(v, candidate)) return true
    if (candKey !== undefined && enumValueKey(v) === candKey) return true
  }
  return false
}

function isArraySchemaType(type: unknown): boolean {
  if (typeof type === "string") return type.toLowerCase() === "array"
  if (Array.isArray(type)) {
    return type.some((t) => typeof t === "string" && t.toLowerCase() === "array")
  }
  return false
}

function hasExplicitSchemaShape(node: Record<string, unknown>): boolean {
  return (
    node.type !== undefined ||
    node.anyOf !== undefined ||
    node.oneOf !== undefined ||
    node.allOf !== undefined ||
    node.$ref !== undefined ||
    node.enum !== undefined ||
    "const" in node
  )
}

function sanitizeSchemaNode(
  node: Record<string, unknown>,
  seenSchemas: WeakMap<object, Record<string, unknown>>,
  seenValues: WeakMap<object, unknown>,
): Record<string, unknown> {
  const existing = seenSchemas.get(node)
  if (existing) return existing

  const out: Record<string, unknown> = {}
  seenSchemas.set(node, out)

  for (const [key, val] of Object.entries(node)) {
    if (SCHEMA_MAP_KEYS.has(key) && isPlainRecord(val)) {
      const mapOut: Record<string, unknown> = {}
      for (const [subKey, subVal] of Object.entries(val)) {
        mapOut[subKey] = isPlainRecord(subVal)
          ? sanitizeSchemaNode(subVal, seenSchemas, seenValues)
          : cloneValue(subVal, seenValues)
      }
      out[key] = mapOut
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(val)) {
      out[key] = val.map((item) =>
        isPlainRecord(item)
          ? sanitizeSchemaNode(item, seenSchemas, seenValues)
          : cloneValue(item, seenValues),
      )
    } else if (key === "items") {
      if (Array.isArray(val)) {
        out[key] = val.map((item) =>
          isPlainRecord(item)
            ? sanitizeSchemaNode(item, seenSchemas, seenValues)
            : cloneValue(item, seenValues),
        )
      } else if (isPlainRecord(val)) {
        out[key] = sanitizeSchemaNode(val, seenSchemas, seenValues)
      } else {
        out[key] = cloneValue(val, seenValues)
      }
    } else if (SINGLE_SUBSCHEMA_KEYS.has(key) && isPlainRecord(val)) {
      out[key] = sanitizeSchemaNode(val, seenSchemas, seenValues)
    } else {
      out[key] = cloneValue(val, seenValues)
    }
  }

  if (Array.isArray(out.enum)) {
    const rawEnum = out.enum
    const filtered = dedupeNonEmptyEnum(rawEnum)
    const enumModified = filtered.length !== rawEnum.length
    if (filtered.length === 0) {
      delete out.enum
    } else {
      out.enum = filtered
    }
    if (
      out.default === "" ||
      (enumModified && out.default !== undefined && !enumContains(filtered, out.default))
    ) {
      delete out.default
    }
  }

  if (isArraySchemaType(out.type)) {
    const items = out.items
    if (Array.isArray(items)) {
      if (items.length === 0) {
        out.items = { type: "string" }
      }
    } else if (isPlainRecord(items)) {
      if (!hasExplicitSchemaShape(items)) {
        out.items = isPlainRecord(items.properties)
          ? { ...items, type: "object" }
          : { ...items, type: "string" }
      }
    } else {
      const prefixFirst =
        Array.isArray(out.prefixItems) &&
        out.prefixItems.length === 1 &&
        isPlainRecord(out.prefixItems[0])
          ? out.prefixItems[0]
          : undefined
      if (prefixFirst && hasExplicitSchemaShape(prefixFirst)) {
        out.items = cloneValue(prefixFirst, new WeakMap())
      } else {
        out.items = { type: "string" }
      }
    }
  }

  return out
}

/**
 * Recursively clones and sanitizes a JSON Schema for Gemini function-declaration
 * compatibility without mutating the input (cycle-safe):
 * - Strips empty string `""` entries from `enum` arrays and deduplicates in order.
 * - Drops `enum` entirely if no valid values remain.
 * - Drops `default` when `default === ""` (under an `enum`) or when `enum` was
 *   modified and `default` is no longer present in the sanitized `enum`.
 * - Backfills Gemini-required `items` on `type: "array"` schemas when missing,
 *   empty, boolean/null, or untyped (deriving from single-element `prefixItems`,
 *   inferring `type: "object"` when `items.properties` exists, or defaulting to
 *   `{ type: "string" }`).
 */
export function sanitizeMcpInputSchema(schema: unknown): Record<string, unknown> {
  if (!isPlainRecord(schema)) {
    return { type: "object", properties: {} }
  }
  return sanitizeSchemaNode(schema, new WeakMap(), new WeakMap())
}

// agy 1.6.4 can disable this tool at discovery. Preserve required fields
// and leave composed or explicitly open schemas to the native validator.
function warnMissingRequired(name: unknown, schema: Record<string, unknown>, warn: McpRelayHandlers["warn"]): void {
  if (!warn || schema.type !== "object" || !Array.isArray(schema.required) ||
    (schema.additionalProperties !== undefined && schema.additionalProperties !== false) ||
    ["$ref", "allOf", "anyOf", "oneOf", "patternProperties", "if"].some(key => key in schema)) return
  const properties = isPlainRecord(schema.properties) ? schema.properties : {}
  if (schema.required.some(key => typeof key === "string" && (!Object.hasOwn(properties, key) || properties[key] == null))) {
    const label = typeof name === "string" && /^[\w.-]{1,128}$/.test(name) ? ` ${name}` : ""
    warn(`[antigravity-acp] MCP tool${label} may be disabled by agy: define each required field in properties.`)
  }
}

function sanitizeToolsListResponseItem(item: unknown, warn?: McpRelayHandlers["warn"]): {
  readonly value: unknown
  readonly changed: boolean
} {
  if (!isPlainRecord(item)) {
    return { value: item, changed: false }
  }
  const result = item.result
  if (!isPlainRecord(result) || !Array.isArray(result.tools)) {
    return { value: item, changed: false }
  }
  const sanitizedTools = result.tools.map((tool) => {
    if (!isPlainRecord(tool) || !isPlainRecord(tool.inputSchema)) {
      return tool
    }
    warnMissingRequired(tool.name, tool.inputSchema, warn)
    return {
      ...tool,
      inputSchema: sanitizeMcpInputSchema(tool.inputSchema),
    }
  })
  return {
    value: {
      ...item,
      result: {
        ...result,
        tools: sanitizedTools,
      },
    },
    changed: true,
  }
}

/**
 * Sanitizes upstream MCP `tools/list` JSON-RPC responses (both single objects
 * and batch arrays) without mutating the input payload.
 */
export function sanitizeToolsListPayload(payload: unknown, warn?: McpRelayHandlers["warn"]): unknown {
  if (Array.isArray(payload)) {
    let anyChanged = false
    const mapped = payload.map((item) => {
      const res = sanitizeToolsListResponseItem(item, warn)
      if (res.changed) anyChanged = true
      return res.value
    })
    return anyChanged ? mapped : payload
  }
  return sanitizeToolsListResponseItem(payload, warn).value
}

interface RawSseLine {
  readonly text: string
  readonly eol: string
}

function splitLinesPreservingEol(raw: string): RawSseLine[] {
  const lines: RawSseLine[] = []
  const re = /([^\r\n]*)(\r\n|\n|\r|$)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    if (m[0].length === 0) break
    lines.push({ text: m[1], eol: m[2] })
  }
  return lines
}

function sanitizeSseEvent(eventLines: readonly RawSseLine[], warn?: McpRelayHandlers["warn"]): string {
  const dataParts: string[] = []
  let firstDataIdx = -1
  for (let i = 0; i < eventLines.length; i++) {
    const t = eventLines[i].text
    if (t.startsWith("data:")) {
      if (firstDataIdx === -1) firstDataIdx = i
      let val = t.slice(5)
      if (val.startsWith(" ")) val = val.slice(1)
      dataParts.push(val)
    }
  }
  if (firstDataIdx === -1) {
    return eventLines.map((l) => l.text + l.eol).join("")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(dataParts.join("\n"))
  } catch {
    return eventLines.map((l) => l.text + l.eol).join("")
  }
  const sanitized = sanitizeToolsListPayload(parsed, warn)
  if (sanitized === parsed) {
    return eventLines.map((l) => l.text + l.eol).join("")
  }
  const serialized = JSON.stringify(sanitized)
  let out = ""
  for (let i = 0; i < eventLines.length; i++) {
    const line = eventLines[i]
    if (i === firstDataIdx) {
      out += `data: ${serialized}${line.eol}`
    } else if (line.text.startsWith("data:")) {
      continue
    } else {
      out += line.text + line.eol
    }
  }
  return out
}

/**
 * Sanitizes `tools/list` JSON-RPC payloads embedded inside SSE `data:` frames
 * while preserving SSE framing, metadata lines, comments, and line endings.
 */
export function sanitizeSseToolsListBody(raw: string, warn?: McpRelayHandlers["warn"]): string {
  const lines = splitLinesPreservingEol(raw)
  let out = ""
  let currentEvent: RawSseLine[] = []
  for (const line of lines) {
    if (line.text === "") {
      if (currentEvent.length > 0) {
        out += sanitizeSseEvent(currentEvent, warn)
        currentEvent = []
      }
      out += line.eol
    } else {
      currentEvent.push(line)
    }
  }
  if (currentEvent.length > 0) {
    out += sanitizeSseEvent(currentEvent, warn)
  }
  return out
}

type JsonRpcId = string | number | null

function getJsonRpcId(id: unknown): JsonRpcId {
  return typeof id === "string" || typeof id === "number" ? id : null
}

function inspectProxyRequestBody(body: Buffer): { isToolsList: boolean; id: JsonRpcId } {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"))
    if (Array.isArray(parsed)) {
      return {
        isToolsList: parsed.some((item) => isPlainRecord(item) && item.method === "tools/list"),
        id: null,
      }
    }
    if (isPlainRecord(parsed)) {
      return { isToolsList: parsed.method === "tools/list", id: getJsonRpcId(parsed.id) }
    }
  } catch {
    // Forward non-JSON bodies unchanged.
  }
  return { isToolsList: false, id: null }
}

async function readRequestBody(req: http.IncomingMessage, limit: number): Promise<Buffer | undefined> {
  if (Number(req.headers["content-length"]) > limit) return undefined

  const chunks: Buffer[] = []
  let size = 0
  // Leave the connection open long enough to send a 413 when the iterator exits early.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    size += buffer.byteLength
    if (size > limit) return undefined
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, size)
}

function sendRequestTooLarge(res: http.ServerResponse): void {
  const body = Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Request body too large" },
  }), "utf8")
  res.writeHead(413, {
    "Content-Type": "application/json",
    "Content-Length": String(body.byteLength),
    Connection: "close",
  })
  res.end(body)
}

function createResponseAbortScope(res: http.ServerResponse) {
  const controller = new AbortController()
  const onClose = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once("close", onClose)
  if (res.destroyed) onClose()
  return { signal: controller.signal, dispose: () => res.off("close", onClose) }
}

function buildProxyResponseHeaders(upstreamHeaders: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  upstreamHeaders.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) return
    if (lower === "set-cookie") return
    out[lower] = value
  })
  const cookies =
    typeof (upstreamHeaders as any).getSetCookie === "function"
      ? ((upstreamHeaders as any).getSetCookie() as string[])
      : []
  if (cookies.length > 0) {
    out["set-cookie"] = cookies
  } else {
    const sc = upstreamHeaders.get("set-cookie")
    if (sc) out["set-cookie"] = sc
  }
  return out
}

export function normalizeMcpInputSchema(schema: any): Record<string, any> {
  if (!isPlainRecord(schema)) {
    return { type: "object", properties: {} }
  }
  const copy = sanitizeMcpInputSchema(schema)
  if (!copy.type && copy.properties) {
    copy.type = "object"
  }
  if (copy.type === "object" && !copy.properties) {
    copy.properties = {}
  }
  delete copy.$schema
  return copy
}

function proxyHeadersEqual(
  a?: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  b?: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): boolean {
  const lenA = a?.length ?? 0
  const lenB = b?.length ?? 0
  if (lenA !== lenB) return false
  for (let i = 0; i < lenA; i++) {
    if (a![i].name !== b![i].name || a![i].value !== b![i].value) return false
  }
  return true
}

export class McpRelayServer {
  readonly token: string
  private server?: http.Server
  private port = 0
  private started = false
  private generation = 0
  private startPromise?: Promise<void>
  private proxyTargets = new Map<string, McpHttpProxyTarget>()
  private proxyAuthRequired = new Set<string>()

  constructor(private readonly handlers: McpRelayHandlers) {
    this.token = crypto.randomBytes(24).toString("hex")
  }

  isStarted(): boolean {
    return this.started && this.port > 0
  }

  async start(): Promise<void> {
    if (this.started && this.port > 0) return
    if (this.startPromise) return this.startPromise

    const gen = ++this.generation
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    server.keepAliveTimeout = 120_000
    server.headersTimeout = 125_000
    server.requestTimeout = 0
    this.server = server

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        server.off("error", onError)
        server.off("close", onClose)
      }
      const closeServer = () => {
        if (this.server === server) {
          this.server = undefined
        }
        try {
          ;(server as any).closeAllConnections?.()
          server.close()
        } catch {}
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        closeServer()
        reject(err)
      }
      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        reject(new Error("McpRelayServer stopped during startup"))
      }
      server.once("error", onError)
      server.once("close", onClose)
      server.listen(0, "127.0.0.1", () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined

        if (this.generation !== gen) {
          closeServer()
          reject(new Error("McpRelayServer stopped during startup"))
          return
        }

        const addr = server.address()
        if (!addr || typeof addr === "string") {
          closeServer()
          reject(new Error("McpRelayServer failed to bind an ephemeral TCP port"))
          return
        }

        this.port = addr.port
        this.started = true
        resolve()
      })
    })
    return this.startPromise
  }

  urlForSession(sessionID: string): string {
    if (!this.started || !this.port) {
      throw new Error("McpRelayServer has not started")
    }
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionID)}`
  }

  registerHttpProxy(name: string, target: McpHttpProxyTarget): string {
    if (!this.started || !this.port) {
      throw new Error("McpRelayServer has not started")
    }
    const proxyUrl = `http://127.0.0.1:${this.port}/proxy/${encodeURIComponent(name)}`
    const url = target.url
    if (!isMcpHttpUrl(url)) {
      this.unregisterHttpProxy(name)
      return proxyUrl
    }
    const headers = target.headers?.filter(validUpstreamHeader)
    const nextTarget: McpHttpProxyTarget = {
      url,
      ...(headers?.length
        ? { headers: headers.map((h) => ({ name: h.name, value: h.value })) }
        : {}),
    }
    const prevTarget = this.proxyTargets.get(name)
    if (
      prevTarget &&
      prevTarget.url === nextTarget.url &&
      proxyHeadersEqual(prevTarget.headers, nextTarget.headers)
    ) {
      return proxyUrl
    }
    if (headers?.length !== target.headers?.length) {
      this.handlers.warn?.("[antigravity-acp] Ignored invalid, oversized or transport-managed MCP request headers.")
    }
    this.proxyTargets.set(name, nextTarget)
    if (prevTarget) {
      this.setProxyAuthRequired(name, false)
    }
    return proxyUrl
  }

  unregisterHttpProxy(name: string): void {
    this.proxyTargets.delete(name)
    this.setProxyAuthRequired(name, false)
  }

  syncHttpProxies(activeNames: ReadonlySet<string>): void {
    for (const key of this.proxyTargets.keys()) {
      if (!activeNames.has(key)) {
        this.proxyTargets.delete(key)
        this.setProxyAuthRequired(key, false)
      }
    }
    for (const key of [...this.proxyAuthRequired]) {
      if (!activeNames.has(key)) {
        this.setProxyAuthRequired(key, false)
      }
    }
  }

  getHttpProxyTarget(name: string): McpHttpProxyTarget | undefined {
    return this.proxyTargets.get(name)
  }

  isHttpProxyAuthRequired(name: string): boolean {
    return this.proxyAuthRequired.has(name)
  }

  getAuthRequiredHttpProxies(): ReadonlySet<string> {
    return new Set(this.proxyAuthRequired)
  }

  private setProxyAuthRequired(name: string, authRequired: boolean): void {
    const had = this.proxyAuthRequired.has(name)
    if (authRequired) {
      if (had) return
      this.proxyAuthRequired.add(name)
    } else {
      if (!had) return
      this.proxyAuthRequired.delete(name)
    }
    try {
      this.handlers.onProxyAuthStateChanged?.(name, authRequired)
    } catch {}
  }

  authHeaders(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    return [{ name: "Authorization", value: `Bearer ${this.token}` }]
  }

  async stop(): Promise<void> {
    this.generation++
    const server = this.server
    this.started = false
    this.port = 0
    this.startPromise = undefined
    this.server = undefined
    this.proxyTargets.clear()
    this.proxyAuthRequired.clear()
    if (!server) return

    try {
      ;(server as any).closeIdleConnections?.()
      ;(server as any).closeAllConnections?.()
    } catch {}

    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 1_500)
      timer.unref?.()
      try {
        server.close(() => finish())
      } catch {
        finish()
      }
    })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let requestId: JsonRpcId = null
    let abortScope: ReturnType<typeof createResponseAbortScope> | undefined
    try {
      const auth = Buffer.from(req.headers["authorization"] ?? "", "utf8")
      const expectedAuth = Buffer.from(`Bearer ${this.token}`, "utf8")
      if (auth.length !== expectedAuth.length || !crypto.timingSafeEqual(auth, expectedAuth)) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Unauthorized" }))
        return
      }

      const rawUrl = req.url ?? "/"
      const parsedUrl = new URL(rawUrl, "http://127.0.0.1")
      const pathname = parsedUrl.pathname

      const proxyMatch = /^\/proxy\/([^/]+)$/.exec(pathname)
      if (proxyMatch) {
        let serverName: string
        try {
          serverName = decodeURIComponent(proxyMatch[1])
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Invalid proxy path" }))
          return
        }
        await this.handleHttpProxy(req, res, serverName, parsedUrl.search)
        return
      }

      const match = /^\/mcp\/([^/]+)$/.exec(pathname)
      if (!match) {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Not found" }))
        return
      }
      const sessionID = decodeURIComponent(match[1])

      if (req.method === "DELETE" || req.method === "GET") {
        // Session teardown / unsupported SSE GET -> 200/405 clean response
        res.writeHead(req.method === "DELETE" ? 200 : 405, {
          "Content-Type": "application/json",
          Connection: "close",
        })
        res.end("{}")
        return
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json", Connection: "close" })
        res.end(JSON.stringify({ error: "Method not allowed" }))
        return
      }

      abortScope = createResponseAbortScope(res)
      const body = await readRequestBody(req, MAX_REQUEST_BODY_BYTES)
      if (abortScope.signal.aborted || res.destroyed) return
      if (body === undefined) {
        sendRequestTooLarge(res)
        return
      }
      let msg: any
      try {
        msg = JSON.parse(body.toString("utf8"))
      } catch {
        res.writeHead(400, { "Content-Type": "application/json", Connection: "close" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
        return
      }

      const id = msg.id
      requestId = getJsonRpcId(id)
      const method = String(msg.method ?? "")
      const params = msg.params ?? {}

      // Notification
      if (id === undefined || id === null) {
        res.writeHead(202, { Connection: "close" })
        res.end()
        return
      }

      let result: any
      if (method === "server/discover" || method === "ping") {
        result = {}
      } else if (method === "initialize") {
        result = {
          protocolVersion: params.protocolVersion ?? "2025-03-26",
          capabilities: { tools: { listChanged: true } },
          serverInfo: {
            name: "opencode-relay",
            title: "OpenCode Code Mode & Tool Relay",
            version: PLUGIN_VERSION,
          },
          instructions:
            "OpenCode Code Mode & workspace tool relay. Use `execute` to run JavaScript in OpenCode Code Mode (`tools.<namespace>.<tool>(...)` and `search(...)` inside `execute` to discover available Code Mode tools), and `subagent` to launch OpenCode subagents (use only an `agent` listed under `Available subagents:` in the `subagent` tool description; optional `model` as `<provider>/<modelID>`).",
        }
      } else if (method === "tools/list") {
        const tools = this.handlers.getTools(sessionID).map((t) => {
          const inputSchema = normalizeMcpInputSchema(t.inputSchema)
          warnMissingRequired(t.name, inputSchema, this.handlers.warn)
          return {
            name: t.name,
            description: stripUnsafeInternalLines(t.description || "") || `Tool: ${t.name}`,
            inputSchema,
            ...(ALWAYS_LOAD_RELAY_TOOLS.has(t.name)
              ? { _meta: { "antigravity/alwaysLoad": true } }
              : {}),
          }
        })
        result = { tools }
      } else if (method === "tools/call") {
        result = await this.handlers.callTool(
          sessionID,
          String(params.name ?? ""),
          params.arguments ?? {},
          abortScope.signal,
        )
      } else {
        this.sendJsonRpc(res, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        })
        return
      }

      if (!res.writableEnded && !res.destroyed) {
        this.sendJsonRpc(res, { jsonrpc: "2.0", id, result })
      }
    } catch (err) {
      if (abortScope?.signal.aborted || res.destroyed || res.writableEnded) return
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json", Connection: "close" })
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        }),
      )
    } finally {
      abortScope?.dispose()
    }
  }

  private async handleHttpProxy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    serverName: string,
    incomingSearch: string,
  ): Promise<void> {
    const target = this.proxyTargets.get(serverName)
    if (!target) {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Proxy target not found" }))
      return
    }

    const method = req.method ?? ""
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      res.writeHead(405, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Method not allowed" }))
      return
    }

    const upstreamUrl = new URL(target.url)
    if (incomingSearch) {
      const incomingParams = new URLSearchParams(incomingSearch)
      for (const [k, v] of incomingParams.entries()) {
        upstreamUrl.searchParams.append(k, v)
      }
    }

    // Inject upstream target.headers first, then forward relevant MCP headers.
    // CRITICAL: Never forward the loopback relay's own Authorization header;
    // upstream only receives Authorization if target.headers explicitly sets it.
    const upstreamHeaders = new Headers()
    if (target.headers) {
      for (const h of target.headers) {
        if (h.name) {
          upstreamHeaders.set(h.name, h.value)
        }
      }
    }
    // Preserve the MCP client's identity unless this server specifies its own.
    if (!upstreamHeaders.has("user-agent") && req.headers["user-agent"]) {
      upstreamHeaders.set("user-agent", req.headers["user-agent"])
    }
    for (const headerName of FORWARDED_PROXY_REQUEST_HEADERS) {
      const val = req.headers[headerName]
      if (typeof val === "string" && val.length > 0) {
        upstreamHeaders.set(headerName, val)
      } else if (Array.isArray(val) && val.length > 0) {
        upstreamHeaders.set(headerName, val.join(", "))
      }
    }

    const hasStaticAuthHeader = Boolean(
      target.headers?.some(
        (h) => h.name.toLowerCase() === "authorization" && h.value.trim().length > 0,
      ),
    )

    const abortScope = createResponseAbortScope(res)
    let requestId: JsonRpcId = null
    try {
      const bodyBuf = method === "POST" ? await readRequestBody(req, MAX_REQUEST_BODY_BYTES) : undefined
      if (abortScope.signal.aborted || res.destroyed) return
      if (method === "POST" && bodyBuf === undefined) {
        sendRequestTooLarge(res)
        return
      }
      const request = bodyBuf === undefined ? undefined : inspectProxyRequestBody(bodyBuf)
      requestId = request?.id ?? null

      const upstreamRes = await fetch(upstreamUrl.toString(), {
        method,
        headers: upstreamHeaders,
        body: bodyBuf !== undefined ? new Uint8Array(bodyBuf) : undefined,
        signal: abortScope.signal,
        redirect: "follow",
      })

      if (this.proxyTargets.get(serverName) === target) {
        if (
          upstreamRes.status === 401 &&
          (upstreamRes.headers.has("www-authenticate") || !hasStaticAuthHeader)
        ) {
          this.setProxyAuthRequired(serverName, true)
        } else if (upstreamRes.ok) {
          this.setProxyAuthRequired(serverName, false)
        }
      }

      if (res.writableEnded || res.destroyed) {
        await upstreamRes.body?.cancel().catch(() => {})
        return
      }

      const resHeaders = buildProxyResponseHeaders(upstreamRes.headers)

      if (request?.isToolsList) {
        const rawText = await upstreamRes.text()
        if (res.writableEnded || res.destroyed) return

        const contentType = (upstreamRes.headers.get("content-type") ?? "").toLowerCase()
        let outText = rawText
        if (contentType.includes("text/event-stream")) {
          outText = sanitizeSseToolsListBody(rawText, this.handlers.warn)
        } else {
          try {
            const parsed = JSON.parse(rawText)
            const sanitized = sanitizeToolsListPayload(parsed, this.handlers.warn)
            if (sanitized !== parsed) {
              outText = JSON.stringify(sanitized)
            }
          } catch {
            // Non-JSON upstream error / empty body: pass through unchanged.
          }
        }
        const outBuf = Buffer.from(outText, "utf8")
        resHeaders["content-length"] = String(outBuf.byteLength)
        res.writeHead(upstreamRes.status, resHeaders)
        res.end(outBuf)
        return
      }

      // Stream all non-tools/list responses (tools/call, initialize, GET SSE, DELETE)
      // straight through without buffering indefinite streams.
      res.writeHead(upstreamRes.status, resHeaders)
      if (typeof (res as any).flushHeaders === "function") {
        ;(res as any).flushHeaders()
      }
      if (!upstreamRes.body) {
        res.end()
        return
      }
      const reader = upstreamRes.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (res.writableEnded || res.destroyed) {
            await reader.cancel().catch(() => {})
            break
          }
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          if (!res.write(chunk)) {
            await new Promise<void>((resolve) => {
              const finish = () => {
                res.off("drain", finish)
                res.off("close", finish)
                res.off("error", finish)
                resolve()
              }
              res.once("drain", finish)
              res.once("close", finish)
              res.once("error", finish)
            })
          }
        }
      } finally {
        try {
          reader.releaseLock()
        } catch {}
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    } catch (err) {
      if (abortScope.signal.aborted || res.destroyed || res.writableEnded) {
        return
      }
      if (!res.headersSent) {
        // Fetch error messages may contain the configured URL or header values.
        const code = (err as NodeJS.ErrnoException | undefined)?.code ??
          (err as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code
        const detail = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? ` (${code})` : ""
        const errBody = Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            error: {
              code: -32603,
              message: `Upstream MCP proxy error${detail}`,
            },
          }),
          "utf8",
        )
        res.writeHead(502, {
          "Content-Type": "application/json",
          "Content-Length": String(errBody.byteLength),
        })
        res.end(errBody)
      } else {
        try {
          res.end()
        } catch {}
      }
    } finally {
      abortScope.dispose()
    }
  }

  private sendJsonRpc(res: http.ServerResponse, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8")
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
      Connection: "close",
    })
    res.end(body)
  }
}
