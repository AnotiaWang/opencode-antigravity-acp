import { expect, test } from "bun:test"
import { EventEmitter, once } from "node:events"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import net from "node:net"
import { Readable } from "node:stream"
import { McpRelayServer } from "../src/mcp-relay.js"
import { resolvePluginConfig, toAcpMcpServer } from "../src/config.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { createMockCtx } from "./_helpers/mock-ctx.js"

const BODY_LIMIT = 16 * 1024 * 1024
const TOOL_CALL = { jsonrpc: "2.0", method: "tools/call", params: { name: "example" } }

function post(relay: McpRelayServer, url: string, body: string) {
  return fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${relay.token}`,
      "Content-Type": "application/json",
    },
    body,
  })
}

test("skips non-HTTP targets without leaving a stale target or breaking HTTP redirects", async () => {
  const seen: string[] = []
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      seen.push(`${req.method} ${path}`)
      return path === "/"
        ? new Response(null, { status: 302, headers: { Location: "/mcp" } })
        : Response.json({ ok: true })
    },
  })
  const relay = new McpRelayServer({ getTools: () => [], callTool: async () => ({ content: [] }) })
  try {
    await relay.start()
    const proxy = relay.registerHttpProxy("upstream", { url: new URL("/mcp", upstream.url).href })
    const direct = await post(relay, proxy, JSON.stringify({ ...TOOL_CALL, id: 1 }))
    expect(direct.status).toBe(200)
    expect(await direct.json()).toEqual({ ok: true })

    expect(relay.registerHttpProxy("upstream", { url: upstream.url.href })).toBe(proxy)
    const redirected = await fetch(proxy, { headers: { Authorization: `Bearer ${relay.token}` } })
    expect(redirected.status).toBe(200)
    expect(await redirected.json()).toEqual({ ok: true })

    expect(relay.registerHttpProxy("upstream", { url: "file:///etc/hosts" })).toBe(proxy)
    const rejected = await fetch(proxy, { headers: { Authorization: `Bearer ${relay.token}` } })
    expect(rejected.status).toBe(404)
    expect(await rejected.json()).toEqual({ error: "Proxy target not found" })
    expect(seen).toEqual(["POST /mcp", "GET /", "GET /mcp"])
  } finally {
    await relay.stop()
    await upstream.stop(true)
  }
})

test("unusable direct HTTP configurations keep OpenCode tools available and drop stale proxy targets", async () => {
  const { ctx } = createMockCtx()
  const bridge = new SessionBridgeManager(ctx, process.cwd(), undefined, {
    pluginConfig: resolvePluginConfig({ mcpPassthroughMode: "dedup" }, {}), discoverAgyMcps: () => [],
  })
  const relay = bridge.mcpRelay
  try {
    await relay.start()
    const sessionID = "http-config"
    const valid = "https://example.test:443/工具?email=a@b.test"
    bridge.updateAvailableMcpServers([["calendar", { type: "remote", url: valid }]])
    bridge.updateContextSnapshot(sessionID, { agent: "build", systemText: "", tools: {
      calendar_list: { input: { type: "object" }, description: "List" },
    } })
    expect(relay.getHttpProxyTarget("calendar")?.url).toBe(valid)
    expect(bridge.getState(sessionID).relayedToolCount).toBe(0)
    for (const url of ["https://example.test:/mcp", "http://user:pass@example.test", "https://例子.test/mcp", "https:///example.test", "file:///config"]) {
      const config = { type: "remote", url } as const
      expect(toAcpMcpServer("calendar", config)).toBeUndefined()
      bridge.updateAvailableMcpServers([["calendar", config]])
      expect(relay.getHttpProxyTarget("calendar")).toBeUndefined()
      expect(bridge.getState(sessionID).availableMcpServers[0].enabled).toBe(false)
      expect(bridge.getState(sessionID).relayedToolCount).toBe(1)
      relay.registerHttpProxy("calendar", { url })
      expect(relay.getHttpProxyTarget("calendar")).toBeUndefined()
    }
  } finally {
    await bridge.disposeAll()
  }
})

test("proxy drops invalid, oversized and framing headers, preserving valid upstream headers", async () => {
  const warnings: string[] = []
  const relay = new McpRelayServer({ getTools: () => [], callTool: async () => ({ content: [] }), warn: msg => warnings.push(msg) })
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => Response.json({
    auth: req.headers.get("authorization"), tenant: req.headers.get("x-tenant"), agent: req.headers.get("user-agent"),
  }) })
  try {
    await relay.start()
    const valid = [
      { name: "Authorization", value: "Bearer fixture" }, { name: "X-Tenant", value: "test" },
      { name: "User-Agent", value: "custom-client" },
    ]
    const url = relay.registerHttpProxy("calendar", { url: upstream.url.href, headers: [
      ...valid, { name: "Host", value: "private.invalid" }, { name: "bad name", value: "private" },
      { name: "X-Bad", value: "private\nvalue" }, { name: "X-Large", value: "z".repeat(http.maxHeaderSize + 1) },
      { name: "CoNtent-Length", value: "0" }, { name: "Transfer-Encoding", value: "chunked" },
      { name: "Connection", value: "close" },
    ] })
    expect(relay.getHttpProxyTarget("calendar")?.headers).toEqual(valid)
    const res = await post(relay, url, JSON.stringify({ ...TOOL_CALL, id: 1 }))
    expect(await res.json()).toEqual({ auth: "Bearer fixture", tenant: "test", agent: "custom-client" })
    expect(warnings.join(" ")).toContain("header")
    expect(warnings.join(" ")).not.toMatch(/private|fixture|127\.0\.0\.1/)
  } finally {
    await relay.stop()
    await upstream.stop(true)
  }
})

test("preserves single request IDs in handler and proxy errors", async () => {
  const upstream = http.createServer((req) => req.socket.destroy())
  const relay = new McpRelayServer({
    getTools: () => [],
    callTool: async () => {
      throw new Error("tool failed")
    },
  })
  try {
    upstream.listen(0, "127.0.0.1")
    await once(upstream, "listening")
    const addr = upstream.address()
    if (!addr || typeof addr === "string") throw new Error("upstream did not bind")
    await relay.start()
    const local = relay.urlForSession("session")
    const proxy = relay.registerHttpProxy("upstream", { url: `http://127.0.0.1:${addr.port}/mcp?tenant=private` })

    for (const id of ["tool-1", 0, ""]) {
      const body = JSON.stringify({ ...TOOL_CALL, id })
      const localError = await post(relay, local, body)
      expect(localError.status).toBe(500)
      expect(await localError.json()).toEqual({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: "tool failed" },
      })
      const proxyError = await post(relay, proxy, body)
      expect(proxyError.status).toBe(502)
      const failure = await proxyError.json() as any
      expect(failure).toMatchObject({ jsonrpc: "2.0", id, error: { code: -32603 } })
      expect(failure.error.message).not.toMatch(/127\.0\.0\.1|private/)
    }

    const batchError = await post(relay, proxy, JSON.stringify([
      { ...TOOL_CALL, id: 1 },
      { ...TOOL_CALL, id: 2 },
    ]))
    expect(batchError.status).toBe(502)
    expect(await batchError.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32603 } })
  } finally {
    await relay.stop()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})

test("rejects a same-length Bearer with the wrong token", async () => {
  const relay = new McpRelayServer({ getTools: () => [], callTool: async () => ({ content: [] }) })
  await relay.start()
  try {
    const wrongToken = `${relay.token[0] === "0" ? "1" : "0"}${relay.token.slice(1)}`
    const res = await fetch(relay.urlForSession("session"), {
      method: "POST",
      headers: { Authorization: `Bearer ${wrongToken}` },
    })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: "Unauthorized" })
  } finally {
    await relay.stop()
  }
})

async function sendOversizeRequest(relay: McpRelayServer, url: string, chunked: boolean) {
  const { pathname, host, hostname, port } = new URL(url)
  const socket = net.createConnection({ host: hostname, port: Number(port) })
  socket.setTimeout(3_000, () => socket.destroy(new Error("relay did not close the connection")))
  try {
    const framing = chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${BODY_LIMIT + 1}`
    socket.write(
      `POST ${pathname} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${relay.token}\r\n${framing}\r\n\r\n`,
    )
    if (chunked) {
      const chunk = Buffer.alloc(BODY_LIMIT / 2, " ")
      chunk.write(JSON.stringify({ ...TOOL_CALL, id: 1 }))
      for (const data of [chunk, Buffer.alloc(chunk.length, " "), Buffer.from(" ")]) {
        socket.write(`${data.length.toString(16)}\r\n`)
        socket.write(data)
        socket.write("\r\n")
      }
    }
    // Leave the upload incomplete. The server must send the full error and then EOF.
    const response: Buffer[] = []
    for await (const data of socket) response.push(data)
    return Buffer.concat(response).toString("utf8")
  } finally {
    socket.destroy()
  }
}

test("both POST routes return a complete 413 and close without waiting for the rest of the body", async () => {
  let toolCalls = 0
  let upstreamCalls = 0
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      upstreamCalls++
      return Response.json({ ok: true })
    },
  })
  const relay = new McpRelayServer({
    getTools: () => [],
    callTool: async () => {
      toolCalls++
      return { content: [] }
    },
  })
  try {
    await relay.start()
    const local = relay.urlForSession("session")
    const proxy = relay.registerHttpProxy("upstream", { url: upstream.url.href })
    for (const url of [local, proxy]) {
      for (const chunked of [false, true]) {
        const response = await sendOversizeRequest(relay, url, chunked)
        const [headers, body] = response.split("\r\n\r\n")
        expect(headers).toMatch(/^HTTP\/1\.1 413\b/)
        expect(headers).toMatch(/\r\nconnection: close(?:\r\n|$)/i)
        expect(headers.match(/\r\ncontent-length: (\d+)(?:\r\n|$)/i)?.[1]).toBe(String(Buffer.byteLength(body)))
        expect(JSON.parse(body)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } })
      }
    }
    expect(toolCalls).toBe(0)
    expect(upstreamCalls).toBe(0)

    const body = JSON.stringify({ ...TOOL_CALL, id: 1 }).padEnd(BODY_LIMIT)
    const accepted = await post(relay, local, body)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [] } })
    expect(toolCalls).toBe(1)
  } finally {
    await relay.stop()
    await upstream.stop(true)
  }
}, 10_000)

test("does not proxy a POST when the client closes as the body read finishes", async () => {
  let upstreamCalls = 0
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      upstreamCalls++
      return new Response("{}")
    },
  })
  const relay = new McpRelayServer({
    getTools: () => [],
    callTool: async () => ({ content: [] }),
  })

  try {
    await relay.start()
    const proxyUrl = relay.registerHttpProxy("upstream", { url: upstream.url.href })
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
    })
    async function* body() {
      yield Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}')
      // The body is complete; deliver the close before the awaited read resumes.
      res.destroyed = true
      res.emit("close")
    }
    const req = Object.assign(Readable.from(body()), {
      method: "POST",
      url: new URL(proxyUrl).pathname,
      headers: { authorization: `Bearer ${relay.token}` },
    })
    await relay["handleHttp"](req as IncomingMessage, res as unknown as ServerResponse)
    expect(upstreamCalls).toBe(0)
  } finally {
    await relay.stop()
    await upstream.stop(true)
  }
})

test("configures generous server timeouts and closes /mcp/ connections without breaking /proxy/ keep-alive", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({ jsonrpc: "2.0", id: 1, result: { ok: true } })
    },
  })
  const relay = new McpRelayServer({
    getTools: () => [],
    callTool: async (_sid, name) => {
      if (name === "fail") throw new Error("boom")
      return { content: [{ type: "text", text: "ok" }] }
    },
  })
  try {
    await relay.start()
    const server = relay["server"]
    expect(server?.keepAliveTimeout).toBe(120_000)
    expect(server?.headersTimeout).toBe(125_000)
    expect(server?.requestTimeout).toBe(0)

    const local = relay.urlForSession("session")
    const auth = { Authorization: `Bearer ${relay.token}` }

    const mcpResponses = [
      // 200 JSON-RPC success
      { res: await post(relay, local, JSON.stringify({ ...TOOL_CALL, id: 1 })), status: 200 },
      // 200 JSON-RPC method-not-found error
      { res: await post(relay, local, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown/method" })), status: 200 },
      // 202 JSON-RPC notification
      { res: await post(relay, local, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), status: 202 },
      // 400 parse error
      { res: await post(relay, local, "{not-json"), status: 400 },
      // 405 GET / 200 DELETE / 405 PUT
      { res: await fetch(local, { method: "GET", headers: auth }), status: 405 },
      { res: await fetch(local, { method: "DELETE", headers: auth }), status: 200 },
      { res: await fetch(local, { method: "PUT", headers: auth }), status: 405 },
      // 500 internal error
      {
        res: await post(relay, local, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fail" } })),
        status: 500,
      },
    ]

    for (const { res, status } of mcpResponses) {
      expect(res.status).toBe(status)
      expect(res.headers.get("connection")?.toLowerCase()).toBe("close")
      await res.text()
    }

    // /proxy/ must NOT force Connection: close so streaming/SSE keep-alive stays intact
    const proxy = relay.registerHttpProxy("upstream", { url: upstream.url.href })
    const proxyRes = await post(relay, proxy, JSON.stringify({ ...TOOL_CALL, id: 1 }))
    expect(proxyRes.status).toBe(200)
    expect(proxyRes.headers.get("connection")?.toLowerCase()).not.toBe("close")
    expect(await proxyRes.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } })
  } finally {
    await relay.stop()
    await upstream.stop(true)
  }
})
