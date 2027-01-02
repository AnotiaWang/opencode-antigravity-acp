import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { createTempDirRegistry, writeJson as writeJsonFile } from "./_helpers/temp.js"
import {
  clearAgyMcpDiscoveryCache,
  discoverAgyMcpServers,
  extractMcpRemoteUrl,
  findDuplicateAgyMcp,
  isPathInsideRoot,
  normalizeMcpServerName,
  normalizeMcpUrl,
  normalizeStdioSignature,
  parseJsonc,
} from "../src/agy-mcp-discovery.js"

const tempDirs = createTempDirRegistry("agy-mcp-test-")
const makeTempDir = (prefix = "agy-mcp-test-") => tempDirs.make(prefix)
const writeJson = (filePath: string, data: unknown) => writeJsonFile(filePath, data, true)

afterEach(() => {
  clearAgyMcpDiscoveryCache()
  tempDirs.cleanup()
})

describe("agy MCP normalization & tiered dedup matcher", () => {
  test("normalizeMcpServerName collapses casing and separators", () => {
    expect(normalizeMcpServerName("Figma")).toBe("figma")
    expect(normalizeMcpServerName("my_mcp.server")).toBe("my-mcp-server")
    expect(normalizeMcpServerName("  My  MCP--Server  ")).toBe("my-mcp-server")
    expect(normalizeMcpServerName("context7")).toBe("context7")
  })

  test("normalizeMcpUrl normalizes scheme, host, default ports, trailing slashes, query order, and drops fragments", () => {
    expect(
      normalizeMcpUrl("HTTPS://MCP.Example.COM:443/api/mcp/?b=2&a=1#section"),
    ).toBe("https://mcp.example.com/api/mcp?a=1&b=2")
    expect(normalizeMcpUrl("http://localhost:80/")).toBe("http://localhost/")
    expect(normalizeMcpUrl("http://localhost:8080/mcp///")).toBe("http://localhost:8080/mcp")
    expect(normalizeMcpUrl("https://user:pass@mcp.example.com/mcp/")).toBe(
      "https://mcp.example.com/mcp",
    )
    expect(normalizeMcpUrl("not-a-url")).toBeUndefined()
    expect(normalizeMcpUrl("")).toBeUndefined()
  })

  test("dedup ignores rejected HTTP endpoints before name or URL matching, keeping explicit disables", () => {
    const homeDir = makeTempDir()
    const cwd = makeTempDir()
    writeJson(path.join(cwd, ".agents", "mcp_config.json"), { mcpServers: {
      calendar: { serverUrl: "https://example.test:/mcp" },
      credentials: { url: "https://user:pass@example.test/mcp" },
      unicode: { url: "https://例子.test/mcp" },
      broken: { url: "https:/example.test/mcp" },
      off: { url: "https://disabled.test:/mcp", disabled: true },
      socket: { url: "unix:///var/run/example.sock" },
      valid: { url: "https://[::1]:8443/路径?q=@" },
    } })
    const { active, disabled } = discoverAgyMcpServers({ homeDir, cwd })
    expect(active.map(s => s.name)).toEqual(["socket", "valid"])
    const remote = { type: "remote", url: "https://example.test/mcp" } as const
    expect(findDuplicateAgyMcp("calendar", remote, active, disabled)).toBeUndefined()
    expect(findDuplicateAgyMcp("another", remote, active, disabled)).toBeUndefined()
    expect(findDuplicateAgyMcp("off", remote, active, disabled)?.disabledInAgy).toBe(true)
  })

  test("normalizeStdioSignature canonicalizes launchers and strips runner-only flags while preserving target args", () => {
    const a = normalizeStdioSignature([
      "/opt/homebrew/bin/npx",
      "--registry=https://registry.npmmirror.com",
      "-y",
      "--quiet",
      "@modelcontextprotocol/server-filesystem@latest",
      "/workspace/a",
    ])
    const b = normalizeStdioSignature([
      "C:\\Program Files\\nodejs\\npx.cmd",
      "--yes",
      "--registry",
      "https://registry.npmjs.org",
      "@modelcontextprotocol/server-filesystem",
      "/workspace/a",
    ])
    const c = normalizeStdioSignature([
      "npx",
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "/workspace/b",
    ])
    expect(a).toBeDefined()
    expect(a).toBe(b)
    expect(a).not.toBe(c)

    // Pinned versions remain distinct from unpinned packages
    const pinned = normalizeStdioSignature(["npx", "-y", "@scope/mcp@1.2.3"])
    const latest = normalizeStdioSignature(["npx", "-y", "@scope/mcp@latest"])
    expect(pinned).not.toBe(latest)

    // uvx runner-only flags stripped, positional/target args kept
    const uvxA = normalizeStdioSignature([
      "/usr/local/bin/uvx",
      "-q",
      "--refresh",
      "mcp-server-sqlite",
      "--db-path",
      "/tmp/one.db",
    ])
    const uvxB = normalizeStdioSignature([
      "uvx.exe",
      "--quiet",
      "mcp-server-sqlite",
      "--db-path",
      "/tmp/one.db",
    ])
    const uvxDifferentDb = normalizeStdioSignature([
      "uvx",
      "mcp-server-sqlite",
      "--db-path",
      "/tmp/two.db",
    ])
    expect(uvxA).toBe(uvxB)
    expect(uvxA).not.toBe(uvxDifferentDb)

    // agy 1.6.5 bare `agy-node` fallback matches `node`, while explicit paths stay distinct
    const bareAgyNode = normalizeStdioSignature(["agy-node", "/workspace/mcp/server.js", "--stdio"])
    const bareAgyNodeWin = normalizeStdioSignature(["AGY-NODE.EXE", "/workspace/mcp/server.js", "--stdio"])
    const bareNode = normalizeStdioSignature(["/usr/local/bin/node", "/workspace/mcp/server.js", "--stdio"])
    expect(bareAgyNode).toBe(bareNode)
    expect(bareAgyNodeWin).toBe(bareNode)
    expect(normalizeStdioSignature(["/opt/antigravity/bin/agy-node", "/workspace/mcp/server.js"])).not.toBe(
      normalizeStdioSignature(["node", "/workspace/mcp/server.js"]),
    )
    expect(normalizeStdioSignature(["./bin/agy-node", "/workspace/mcp/server.js"])).not.toBe(
      normalizeStdioSignature(["node", "/workspace/mcp/server.js"]),
    )
    expect(normalizeStdioSignature(["C:agy-node.exe", "/workspace/mcp/server.js"])).not.toBe(
      normalizeStdioSignature(["node", "/workspace/mcp/server.js"]),
    )
    expect(extractMcpRemoteUrl(["agy-node", "mcp-remote", "https://MCP.Example.com:443/mcp/"])).toBe(
      "https://mcp.example.com/mcp",
    )
    expect(extractMcpRemoteUrl(["/opt/antigravity/bin/agy-node", "mcp-remote", "https://mcp.example.com/mcp"])).toBeUndefined()
  })

  test("extractMcpRemoteUrl and findDuplicateAgyMcp support cross-transport remote <-> mcp-remote matching", () => {
    expect(
      extractMcpRemoteUrl([
        "npx",
        "-y",
        "mcp-remote@latest",
        "--header",
        "Authorization: Bearer secret",
        "https://MCP.Example.com:443/mcp/",
      ]),
    ).toBe("https://mcp.example.com/mcp")

    expect(extractMcpRemoteUrl(["/usr/local/bin/mcp-remote", "https://iwiki.woa.com/mcp/"])).toBe(
      "https://iwiki.woa.com/mcp",
    )

    const agyRemote = {
      name: "iWiki_iwiki.woa.com",
      normalizedName: normalizeMcpServerName("iWiki_iwiki.woa.com"),
      transport: "http" as const,
      normalizedUrl: normalizeMcpUrl("https://iwiki.woa.com/mcp/"),
      source: "global" as const,
      sourcePath: "/mock/mcp_config.json",
    }

    // OpenCode stdio mcp-remote matching agy remote URL
    expect(
      findDuplicateAgyMcp(
        "iwiki",
        {
          type: "local",
          command: ["npx", "-y", "mcp-remote", "https://iwiki.woa.com/mcp"],
          environment: { TOKEN: "should-be-ignored" },
        },
        [agyRemote],
      ),
    ).toEqual({
      agyName: "iWiki_iwiki.woa.com",
      matchBy: "url",
      source: "global",
    })

    // OpenCode remote URL matching agy stdio mcp-remote
    const agyStdioRemote = {
      name: "remote-bridge",
      normalizedName: "remote-bridge",
      transport: "stdio" as const,
      normalizedUrl: extractMcpRemoteUrl(["npx", "-y", "mcp-remote", "https://mcp.context7.com/mcp/"]),
      normalizedCommand: normalizeStdioSignature(["npx", "-y", "mcp-remote", "https://mcp.context7.com/mcp/"]),
      source: "workspace" as const,
      sourcePath: "/mock/.agents/mcp_config.json",
    }
    expect(
      findDuplicateAgyMcp(
        "context7",
        {
          type: "remote",
          url: "https://mcp.context7.com/mcp",
          headers: { Authorization: "Bearer secret" },
        },
        [agyStdioRemote],
      ),
    ).toEqual({
      agyName: "remote-bridge",
      matchBy: "url",
      source: "workspace",
    })
  })

  test("findDuplicateAgyMcp prioritizes name > url > command and ignores env/headers", () => {
    const agyServers = [
      {
        name: "shared-url-srv",
        normalizedName: "shared-url-srv",
        transport: "http" as const,
        normalizedUrl: normalizeMcpUrl("https://mcp.example.com/mcp"),
        source: "global" as const,
        sourcePath: "/mock/global.json",
      },
      {
        name: "My_Server",
        normalizedName: normalizeMcpServerName("My_Server"),
        transport: "http" as const,
        normalizedUrl: normalizeMcpUrl("https://other.example.com/mcp"),
        source: "plugin" as const,
        sourcePath: "/mock/plugin.json",
      },
      {
        name: "fs-tool",
        normalizedName: "fs-tool",
        transport: "stdio" as const,
        normalizedCommand: normalizeStdioSignature([
          "npx",
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/tmp",
        ]),
        source: "workspace" as const,
        sourcePath: "/mock/ws.json",
      },
    ]

    // Tier 1: name wins over URL match on another entry
    expect(
      findDuplicateAgyMcp(
        "my-server",
        { type: "remote", url: "https://mcp.example.com/mcp" },
        agyServers,
      ),
    ).toEqual({ agyName: "My_Server", matchBy: "name", source: "plugin" })

    // Tier 2: URL match when name differs
    expect(
      findDuplicateAgyMcp(
        "different-name",
        { type: "remote", url: "https://MCP.EXAMPLE.COM:443/mcp/", headers: { X: "1" } },
        agyServers,
      ),
    ).toEqual({ agyName: "shared-url-srv", matchBy: "url", source: "global" })

    // Tier 3: stdio command match ignoring env
    expect(
      findDuplicateAgyMcp(
        "local-files",
        {
          type: "local",
          command: ["npx", "--yes", "@modelcontextprotocol/server-filesystem@latest", "/tmp"],
          environment: { SECRET_KEY: "top-secret" },
        },
        agyServers,
      ),
    ).toEqual({ agyName: "fs-tool", matchBy: "command", source: "workspace" })

    // Non-matching server returns undefined
    expect(
      findDuplicateAgyMcp(
        "unique-srv",
        { type: "remote", url: "https://unique.example.com/mcp" },
        agyServers,
      ),
    ).toBeUndefined()
  })
})

describe("discoverAgyMcpServers filesystem discovery", () => {
  test("a nested Jujutsu workspace bounds discovery and keeps disabled overrides", () => {
    const homeDir = makeTempDir()
    const outer = makeTempDir()
    const root = path.join(outer, "workspace")
    const cwd = path.join(root, "app")
    fs.mkdirSync(path.join(outer, ".git"))
    fs.mkdirSync(cwd, { recursive: true })
    writeJson(path.join(outer, ".agents", "mcp_config.json"), { mcpServers: { outer: { command: "outer" } } })
    writeJson(path.join(root, ".agents", "mcp_config.json"), { mcpServers: { inner: { command: "inner" } } })
    writeJson(path.join(cwd, ".agents", "mcp_config.json"), { mcpServers: { inner: { disabled: true } } })
    expect(discoverAgyMcpServers({ homeDir, cwd }).active.map(s => s.name)).toEqual(["outer"])

    fs.mkdirSync(path.join(root, ".jj"))
    const result = discoverAgyMcpServers({ homeDir, cwd })
    expect(result.active).toEqual([])
    expect(result.disabled).toMatchObject([{ name: "inner", transport: "stdio" }])
  })

  test("respects precedence (global plugins -> global -> ancestor-to-cwd workspace), disabled overrides, and ignores schema caches", () => {
    const home = makeTempDir("agy-home-")
    const repo = makeTempDir("agy-repo-")
    const subDir = path.join(repo, "packages", "app")
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true })
    fs.mkdirSync(subDir, { recursive: true })

    // Stale schema cache that MUST be ignored
    writeJson(path.join(home, ".gemini", "antigravity", "mcp", "stale-cached", "tools.json"), {
      mcpServers: { "stale-cached": { url: "https://stale.example.com/mcp" } },
    })
    writeJson(path.join(home, ".gemini", "antigravity-staging", "mcp", "stale2", "mcp_config.json"), {
      mcpServers: { stale2: { url: "https://stale2.example.com/mcp" } },
    })

    // Global plugin (enabled by default) + disabled plugin (shipped disabled) + config-overridden plugin
    writeJson(path.join(home, ".gemini", "config", "plugins", "team-kit", "plugin.json"), {
      name: "team-kit",
    })
    writeJson(path.join(home, ".gemini", "config", "plugins", "team-kit", "mcp_config.json"), {
      mcpServers: {
        "from-plugin": {
          url: "https://plugin.example.com/mcp",
          headers: { Authorization: "Bearer super-secret-token" },
        },
        overridden: { url: "https://old-plugin.example.com/mcp" },
      },
    })

    writeJson(path.join(home, ".gemini", "config", "plugins", "off-by-default", "plugin.json"), {
      name: "off-by-default",
      disabled: true,
    })
    writeJson(path.join(home, ".gemini", "config", "plugins", "off-by-default", "mcp_config.json"), {
      mcpServers: { "should-not-load": { url: "https://disabled-plugin.example.com/mcp" } },
    })

    writeJson(path.join(home, ".gemini", "config", "plugins", "re-enabled", "plugin.json"), {
      name: "re-enabled",
      disabled: true,
    })
    writeJson(path.join(home, ".gemini", "config", "plugins", "re-enabled", "mcp_config.json"), {
      mcpServers: { "reenabled-srv": { url: "https://reenabled.example.com/mcp" } },
    })

    writeJson(path.join(home, ".gemini", "config", "plugins", "user-disabled", "plugin.json"), {
      name: "user-disabled",
    })
    writeJson(path.join(home, ".gemini", "config", "plugins", "user-disabled", "mcp_config.json"), {
      mcpServers: { "user-disabled-srv": { url: "https://user-disabled.example.com/mcp" } },
    })

    // config.json wins over plugin.json
    writeJson(path.join(home, ".gemini", "config", "config.json"), {
      plugins: {
        "re-enabled": { enabled: true },
        "user-disabled": { enabled: false },
      },
    })

    // Global mcp_config.json overrides plugin's `overridden`, defines `global-only`, `ws-disabled`, `disabled-global`
    writeJson(path.join(home, ".gemini", "config", "mcp_config.json"), {
      mcpServers: {
        overridden: { serverUrl: "https://global-override.example.com/mcp" },
        "global-only": {
          command: "npx",
          args: ["-y", "@org/global-mcp"],
          env: { API_KEY: "secret-env-value" },
        },
        "ws-disabled": { url: "https://will-be-disabled-by-workspace.example.com/mcp" },
        "disabled-global": { url: "https://disabled.example.com/mcp", disabled: true },
        "enabled-false": { url: "https://enabled-false.example.com/mcp", enabled: false },
      },
    })

    // Repo root `.agent/mcp_config.json` and `.agents/mcp_config.json`
    writeJson(path.join(repo, ".agent", "mcp_config.json"), {
      mcpServers: {
        "dot-priority": { url: "https://legacy-dot-agent.example.com/mcp" },
      },
    })
    writeJson(path.join(repo, ".agents", "mcp_config.json"), {
      mcpServers: {
        "dot-priority": { url: "https://modern-dot-agents.example.com/mcp" },
        "ws-disabled": { disabled: true },
        "root-srv": { url: "https://root.example.com/mcp" },
      },
    })

    // Subdirectory `_agents/mcp_config.json` overrides repo root
    writeJson(path.join(subDir, "_agents", "mcp_config.json"), {
      mcpServers: {
        "root-srv": { url: "https://subdir-override.example.com/mcp" },
        "sub-srv": { command: "uvx", args: ["-q", "sub-mcp"] },
      },
    })

    const servers = discoverAgyMcpServers({ homeDir: home, cwd: subDir }).active
    const byName = new Map(servers.map((s) => [s.name, s]))

    expect([...byName.keys()]).toEqual([
      "dot-priority",
      "from-plugin",
      "global-only",
      "overridden",
      "reenabled-srv",
      "root-srv",
      "sub-srv",
    ])

    // Verify precedence winners
    expect(byName.get("overridden")?.normalizedUrl).toBe("https://global-override.example.com/mcp")
    expect(byName.get("overridden")?.source).toBe("global")
    expect(byName.get("dot-priority")?.normalizedUrl).toBe("https://modern-dot-agents.example.com/mcp")
    expect(byName.get("root-srv")?.normalizedUrl).toBe("https://subdir-override.example.com/mcp")
    expect(byName.get("from-plugin")?.source).toBe("plugin")
    expect(byName.get("reenabled-srv")?.source).toBe("plugin")

    // Verify disabled / cache entries excluded
    expect(byName.has("ws-disabled")).toBe(false)
    expect(byName.has("disabled-global")).toBe(false)
    expect(byName.has("enabled-false")).toBe(false)
    expect(byName.has("should-not-load")).toBe(false)
    expect(byName.has("user-disabled-srv")).toBe(false)
    expect(byName.has("stale-cached")).toBe(false)
    expect(byName.has("stale2")).toBe(false)

    // Verify zero secrets leaked into descriptor serialization
    const serialized = JSON.stringify(servers)
    expect(serialized).not.toContain("super-secret-token")
    expect(serialized).not.toContain("secret-env-value")
  })

  test("supports plugins.json entries and inherits with include_only, exclude, and cycle safety", () => {
    const home = makeTempDir("agy-home-pjson-")
    const repo = makeTempDir("agy-repo-pjson-")
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true })

    const sharedDir = path.join(repo, "shared-plugins")
    writeJson(path.join(sharedDir, "alpha", "plugin.json"), { name: "alpha" })
    writeJson(path.join(sharedDir, "alpha", "mcp_config.json"), {
      mcpServers: { "alpha-mcp": { url: "https://alpha.example.com/mcp" } },
    })
    writeJson(path.join(sharedDir, "beta-exp", "plugin.json"), { name: "beta-exp" })
    writeJson(path.join(sharedDir, "beta-exp", "mcp_config.json"), {
      mcpServers: { "beta-mcp": { url: "https://beta.example.com/mcp" } },
    })

    const inheritedPath = path.join(repo, "team-plugins.json")
    const wsPluginsJson = path.join(repo, ".agents", "plugins.json")
    // Include a cyclic inherit back to wsPluginsJson to verify cycle protection
    writeJson(inheritedPath, {
      inherits: [{ path: wsPluginsJson }],
      entries: [{ path: "shared-plugins", exclude: ["beta-.*"] }],
    })
    writeJson(wsPluginsJson, {
      inherits: [{ path: inheritedPath, include_only: ["alpha", "beta-exp"] }],
    })

    const servers = discoverAgyMcpServers({ homeDir: home, cwd: repo }).active
    expect(servers.map((s) => s.name)).toEqual(["alpha-mcp"])
  })

  test("intersects include_only groups across plugins.json inherits without failing open", () => {
    const home = makeTempDir("agy-home-pjson-inc-")
    const repo = makeTempDir("agy-repo-pjson-inc-")
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true })

    const sharedDir = path.join(repo, "shared-plugins")
    for (const name of ["alpha", "beta", "foo", "bar", "foobar", "other"]) {
      writeJson(path.join(sharedDir, name, "plugin.json"), { name })
      writeJson(path.join(sharedDir, name, "mcp_config.json"), {
        mcpServers: { [`${name}-mcp`]: { url: `https://${name}.example.com/mcp` } },
      })
    }

    // Disjoint include_only: parent allows ["alpha"], child allows ["beta"] -> must allow NONE
    const disjointChild = path.join(repo, "disjoint-child.json")
    const wsPluginsJson = path.join(repo, ".agents", "plugins.json")
    writeJson(disjointChild, {
      entries: [{ path: "shared-plugins", include_only: ["beta"] }],
    })
    writeJson(wsPluginsJson, {
      inherits: [{ path: disjointChild, include_only: ["alpha"] }],
    })
    expect(discoverAgyMcpServers({ homeDir: home, cwd: repo }).active).toEqual([])

    // Regex intersection: parent allows ["foo.*"], child allows [".*bar"] -> must allow ONLY "foobar"
    const regexChild = path.join(repo, "regex-child.json")
    writeJson(regexChild, {
      entries: [{ path: "shared-plugins", include_only: [".*bar"] }],
    })
    writeJson(wsPluginsJson, {
      inherits: [{ path: regexChild, include_only: ["foo.*"] }],
    })
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(wsPluginsJson, future, future)

    const servers = discoverAgyMcpServers({ homeDir: home, cwd: repo }).active
    expect(servers.map((s) => s.name)).toEqual(["foobar-mcp"])
  })

  test("refreshes automatically via mtimeMs/size check on live edits and fails open on malformed JSON", () => {
    const home = makeTempDir("agy-home-mtime-")
    const configPath = path.join(home, ".gemini", "config", "mcp_config.json")

    // Initially missing -> empty
    expect(discoverAgyMcpServers({ homeDir: home }).active).toEqual([])

    // Live creation of mcp_config.json picked up without clearing cache
    writeJson(configPath, {
      mcpServers: {
        live: { url: "https://live-v1.example.com/mcp" },
      },
    })
    const first = discoverAgyMcpServers({ homeDir: home }).active
    expect(first.map((s) => s.name)).toEqual(["live"])
    expect(first[0].normalizedUrl).toBe("https://live-v1.example.com/mcp")

    // Cache hit returns identical reference when unchanged
    expect(discoverAgyMcpServers({ homeDir: home }).active).toBe(first)

    // Live edit (disable server + add another) with bumped mtime picked up automatically
    writeJson(configPath, {
      mcpServers: {
        live: { url: "https://live-v1.example.com/mcp", disabled: true },
        added: { url: "https://added.example.com/mcp" },
      },
    })
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(configPath, future, future)

    const second = discoverAgyMcpServers({ homeDir: home }).active
    expect(second.map((s) => s.name)).toEqual(["added"])

    // Malformed JSON fails open to []
    fs.writeFileSync(configPath, "{ invalid json !!!", "utf8")
    const future2 = new Date(Date.now() + 10000)
    fs.utimesSync(configPath, future2, future2)
    expect(discoverAgyMcpServers({ homeDir: home }).active).toEqual([])
  })

  test("discoverAgyMcpServers separates active and explicitly disabled entries (including workspace overrides) and prioritizes active matches", () => {
    const home = makeTempDir("agy-home-disabled-")
    const repo = makeTempDir("agy-repo-disabled-")
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true })

    writeJson(path.join(home, ".gemini", "config", "mcp_config.json"), {
      mcpServers: {
        active_srv: { url: "https://active.example.com/mcp" },
        disabled_http: {
          url: "https://disabled-http.example.com/mcp",
          disabled: true,
          headers: { Authorization: "Bearer must-not-leak" },
        },
        disabled_stdio: {
          command: "npx",
          args: ["-y", "@org/gongfeng-mcp"],
          enabled: false,
          env: { TOKEN: "secret-stdio-token" },
        },
        ws_disabled_global: { url: "https://ws-disabled.example.com/mcp" },
        ws_reenabled: { url: "https://ws-reenabled.example.com/mcp", disabled: true },
        // Same URL as active_srv under a legacy disabled alias to test active-first priority
        legacy_active_alias: { url: "https://active.example.com/mcp", disabled: true },
      },
    })

    writeJson(path.join(repo, ".agents", "mcp_config.json"), {
      mcpServers: {
        ws_disabled_global: { disabled: true },
        ws_reenabled: { enabled: true },
        // Workspace name-only disable override with no global entry or transport
        ws_name_only_disabled: { disabled: true },
      },
    })

    const discovered = discoverAgyMcpServers({ homeDir: home, cwd: repo })
    expect(discovered.active.map((s) => s.name)).toEqual(["active_srv", "ws_reenabled"])
    expect(discovered.disabled.map((s) => s.name)).toEqual([
      "disabled_http",
      "disabled_stdio",
      "legacy_active_alias",
      "ws_disabled_global",
      "ws_name_only_disabled",
    ])

    // Cache hit returns identical reference when unchanged
    expect(discoverAgyMcpServers({ homeDir: home, cwd: repo })).toBe(discovered)

    // Verify metadata and zero secret leaks on disabled descriptors
    const byDisabledName = new Map(discovered.disabled.map((s) => [s.name, s]))
    expect(byDisabledName.get("disabled_http")?.disabled).toBe(true)
    expect(byDisabledName.get("disabled_http")?.normalizedUrl).toBe("https://disabled-http.example.com/mcp")
    expect(byDisabledName.get("ws_disabled_global")?.source).toBe("workspace")
    expect(byDisabledName.get("ws_disabled_global")?.normalizedUrl).toBe("https://ws-disabled.example.com/mcp")
    expect(byDisabledName.get("ws_name_only_disabled")?.transport).toBeUndefined()
    expect(byDisabledName.get("ws_name_only_disabled")?.disabled).toBe(true)

    const serialized = JSON.stringify(discovered)
    expect(serialized).not.toContain("must-not-leak")
    expect(serialized).not.toContain("secret-stdio-token")

    // Disabled matches by name, URL, stdio command, and workspace name-only override carry disabledInAgy: true
    expect(
      findDuplicateAgyMcp("disabled-http", { type: "remote", url: "https://other.example.com/mcp" }, discovered.active, discovered.disabled),
    ).toEqual({
      agyName: "disabled_http",
      matchBy: "name",
      source: "global",
      disabledInAgy: true,
    })
    expect(
      findDuplicateAgyMcp("renamed_ws_srv", { type: "remote", url: "https://ws-disabled.example.com/mcp" }, discovered.active, discovered.disabled),
    ).toEqual({
      agyName: "ws_disabled_global",
      matchBy: "url",
      source: "workspace",
      disabledInAgy: true,
    })
    expect(
      findDuplicateAgyMcp("renamed_stdio", { type: "local", command: ["npx", "@org/gongfeng-mcp"] }, discovered.active, discovered.disabled),
    ).toEqual({
      agyName: "disabled_stdio",
      matchBy: "command",
      source: "global",
      disabledInAgy: true,
    })
    expect(
      findDuplicateAgyMcp("ws-name-only-disabled", { type: "remote", url: "https://any.example.com/mcp" }, discovered.active, discovered.disabled),
    ).toEqual({
      agyName: "ws_name_only_disabled",
      matchBy: "name",
      source: "workspace",
      disabledInAgy: true,
    })

    // Active match ALWAYS beats disabled match even when disabled entry matches by name and active matches by URL
    expect(
      findDuplicateAgyMcp("legacy_active_alias", { type: "remote", url: "https://active.example.com/mcp" }, discovered.active, discovered.disabled),
    ).toEqual({
      agyName: "active_srv",
      matchBy: "url",
      source: "global",
    })
  })
})

describe("agy 1.6.2 JSONC/BOM, Agent Plugins mcp.json overlay, and workspace symlink confinement", () => {
  test("parseJsonc supports UTF-8 BOM, comments, trailing commas, and preserves string literals while rejecting invalid syntax", () => {
    const valid =
      '\uFEFF{\r\n' +
      '  // line comment with single quote: don\'t break\r\n' +
      '  "url": "https://mcp.example.com/v1/*keep*/?a=1,", /* inline block */\r\n' +
      '  "escaped": "abc\\\\", // backslash before closing quote\r\n' +
      '  "quote": "say \\"hi\\",}",\r\n' +
      '  "emptyBlock": /**/ [1, 2, /* trailing comment */ ],\r\n' +
      '  "nested": { "k": "v", },\r\n' +
      '} // EOF comment without newline'
    expect(parseJsonc(valid)).toEqual({
      url: "https://mcp.example.com/v1/*keep*/?a=1,",
      escaped: "abc\\",
      quote: 'say "hi",}',
      emptyBlock: [1, 2],
      nested: { k: "v" },
    })

    for (const invalid of [
      "[,]",
      "{,}",
      "[1,,]",
      '{"a":1,,}',
      "/*/",
      '{"a": 1 /* unclosed',
      '{"a": 1}\uFEFF',
    ]) {
      expect(() => parseJsonc(invalid)).toThrow()
    }
  })

  test("discovers global and workspace mcp_config.json files with UTF-8 BOM, comments, and trailing commas", () => {
    const home = makeTempDir("agy-jsonc-home-")
    const repo = makeTempDir("agy-jsonc-repo-")
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true })
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true })
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true })

    fs.writeFileSync(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      '\uFEFF{\n' +
        '  // Global servers\n' +
        '  "mcpServers": {\n' +
        '    "docs": {\n' +
        '      "url": "https://docs.example.com/mcp/", /* keep // inside URL */\n' +
        '    },\n' +
        '    "off": { "url": "https://off.example.com/mcp", "disabled": true, },\n' +
        '  },\n' +
        '}\n',
      "utf8",
    )
    fs.writeFileSync(
      path.join(repo, ".agents", "mcp_config.json"),
      '{\n' +
        '  /* Workspace override */\n' +
        '  "mcpServers": {\n' +
        '    "ws-local": { "command": "npx", "args": ["-y", "@org/ws-mcp",], },\n' +
        '  },\n' +
        '}',
      "utf8",
    )

    const discovered = discoverAgyMcpServers({ homeDir: home, cwd: repo })
    expect(discovered.active.map((s) => [s.name, s.normalizedUrl ?? s.normalizedCommand])).toEqual([
      ["docs", "https://docs.example.com/mcp"],
      ["ws-local", JSON.stringify(["npx", "@org/ws-mcp"])],
    ])
    expect(discovered.disabled.map((s) => s.name)).toEqual(["off"])
  })

  test("supports Agent Plugins 1.0/1.1 mcp.json, ${PLUGIN_ROOT}, sse/streamable-http, isolated overlays, and strict $schema checks", () => {
    const home = makeTempDir("agy-ap-home-")
    const pluginsRoot = path.join(home, ".gemini", "config", "plugins")

    // Earlier plugin declaring a server that a later plugin's overlay MUST NOT mutate
    writeJson(path.join(pluginsRoot, "aaa-base", "plugin.json"), { name: "aaa-base" })
    writeJson(path.join(pluginsRoot, "aaa-base", "mcp_config.json"), {
      mcpServers: {
        "shared-srv": { url: "https://base.example.com/mcp" },
      },
    })

    // Agent Plugins 1.1.0 plugin with `$` in folder name to guard String.replace `$&` trap
    const apDir = path.join(pluginsRoot, "acme-$&-kit")
    writeJson(path.join(apDir, ".antigravity-plugin", "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "acme-kit",
    })
    // Lower-precedence root plugin.json (disabled: true) must be overridden by `.antigravity-plugin/plugin.json`
    writeJson(path.join(apDir, "plugin.json"), { name: "acme-kit", disabled: true })
    writeJson(path.join(apDir, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: {
        "acme-http": { type: "streamable-http", url: "https://acme.example.com/v1/mcp" },
        "acme-sse": { type: "sse", url: "https://sse.example.com/events" },
        "acme-stdio": {
          type: "stdio",
          command: "node",
          args: ["${PLUGIN_ROOT}/scripts/server.mjs"],
        },
        "acme-rel": {
          type: "stdio",
          command: "./bin/local-mcp",
        },
        "acme-disabled-by-overlay": {
          type: "streamable-http",
          url: "https://disabled-overlay.example.com/mcp",
        },
      },
    })
    writeJson(path.join(apDir, "com.google.antigravity", "mcp_config.json"), {
      mcpServers: {
        // Attempt to override transport -> ignored; only disabled/enabled applies
        "acme-http": { url: "https://hijacked.example.com/mcp" },
        "acme-disabled-by-overlay": { disabled: true },
        // Server NOT declared in acme-kit's mcp.json -> must NOT disable aaa-base's shared-srv or inject new server
        "shared-srv": { disabled: true },
        "ghost-srv": { url: "https://ghost.example.com/mcp" },
      },
    })

    // Unsupported Agent Plugins 2.0.0 schema must be rejected EVEN IF config.json forces enabled: true
    writeJson(path.join(pluginsRoot, "future-ap", "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json",
      name: "future-ap",
    })
    writeJson(path.join(pluginsRoot, "future-ap", "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/2.0.0/mcp.schema.json",
      mcpServers: { "future-srv": { type: "streamable-http", url: "https://future.example.com/mcp" } },
    })

    // Hostname spoof must NOT be classified as agent-plugins.org
    writeJson(path.join(pluginsRoot, "spoof-host", "plugin.json"), {
      $schema: "https://evil.com/agent-plugins.org/schemas/2.0.0/plugin.schema.json",
      name: "spoof-host",
    })
    writeJson(path.join(pluginsRoot, "spoof-host", "mcp_config.json"), {
      mcpServers: { "spoof-native": { url: "https://spoof.example.com/mcp" } },
    })

    // Corrupt mcp_config.json must NOT silently fall back to mcp.json
    const corruptDir = path.join(pluginsRoot, "corrupt-native")
    writeJson(path.join(corruptDir, "plugin.json"), { name: "corrupt-native" })
    fs.writeFileSync(path.join(corruptDir, "mcp_config.json"), "{ broken", "utf8")
    writeJson(path.join(corruptDir, "mcp.json"), {
      mcpServers: { "should-not-fallback": { type: "streamable-http", url: "https://no-fallback.example.com/mcp" } },
    })

    // Native plugin without mcp_config.json falls back cleanly to mcp.json
    const fallbackDir = path.join(pluginsRoot, "portable-only")
    writeJson(path.join(fallbackDir, "plugin.json"), { name: "portable-only" })
    writeJson(path.join(fallbackDir, "mcp.json"), {
      mcpServers: { "portable-srv": { type: "streamable-http", url: "https://portable.example.com/mcp" } },
    })

    writeJson(path.join(home, ".gemini", "config", "config.json"), {
      plugins: {
        "future-ap": { enabled: true },
      },
    })

    const discovered = discoverAgyMcpServers({ homeDir: home })
    const activeByName = new Map(discovered.active.map((s) => [s.name, s]))
    const disabledByName = new Map(discovered.disabled.map((s) => [s.name, s]))
    const canonicalApDir = fs.realpathSync(apDir)

    expect([...activeByName.keys()]).toEqual([
      "acme-http",
      "acme-rel",
      "acme-sse",
      "acme-stdio",
      "portable-srv",
      "shared-srv",
      "spoof-native",
    ])
    expect(activeByName.get("acme-http")?.normalizedUrl).toBe("https://acme.example.com/v1/mcp")
    expect(activeByName.get("acme-sse")?.normalizedUrl).toBe("https://sse.example.com/events")
    expect(activeByName.get("acme-stdio")?.normalizedCommand).toBe(
      JSON.stringify(["node", `${canonicalApDir}/scripts/server.mjs`]),
    )
    expect(activeByName.get("acme-rel")?.normalizedCommand).toBe(
      JSON.stringify([path.resolve(canonicalApDir, "./bin/local-mcp")]),
    )
    expect(activeByName.get("shared-srv")?.normalizedUrl).toBe("https://base.example.com/mcp")
    expect(disabledByName.get("acme-disabled-by-overlay")?.normalizedUrl).toBe(
      "https://disabled-overlay.example.com/mcp",
    )
    expect(activeByName.has("future-srv")).toBe(false)
    expect(activeByName.has("ghost-srv")).toBe(false)
    expect(activeByName.has("should-not-fallback")).toBe(false)
  })

  test("confines plugin metadata to its own plugin directory and notices repaired links", () => {
    const homeDir = makeTempDir()
    const cwd = makeTempDir()
    const plugins = path.join(cwd, ".agents", "plugins")
    const shared = path.join(cwd, "shared")
    writeJson(path.join(shared, "plugin.json"), { name: "shared" })
    for (const [name, target] of [["root", "plugin.json"], ["nested", ".antigravity-plugin"], ["legacy", ".gemini-plugin"]]) {
      const dir = path.join(plugins, name)
      writeJson(path.join(dir, "mcp_config.json"), { mcpServers: { [name]: { command: "example" } } })
      if (target === "plugin.json") fs.symlinkSync(path.join(shared, target), path.join(dir, target))
      else fs.symlinkSync(shared, path.join(dir, target), "dir")
    }
    const dataDir = path.join(homeDir, ".gemini", "config", "plugin_data")
    writeJson(path.join(homeDir, ".gemini", "config", "plugins.json"), { entries: [{ path: dataDir }] })
    writeJson(path.join(dataDir, "data", "mcp_config.json"), { mcpServers: { data: { command: "example" } } })
    fs.symlinkSync(path.join(shared, "plugin.json"), path.join(dataDir, "data", "plugin.json"))
    expect(discoverAgyMcpServers({ homeDir, cwd }).active).toEqual([])
    const root = path.join(plugins, "root")
    fs.unlinkSync(path.join(root, "plugin.json"))
    writeJson(path.join(root, "manifest.json"), { name: "root" })
    fs.symlinkSync("manifest.json", path.join(root, "plugin.json"))
    expect(discoverAgyMcpServers({ homeDir, cwd }).active.map(s => s.name)).toEqual(["root"])
  })

  test("confines workspace symlinks when opened through a symlinked repo path while keeping in-workspace and trusted global plugins working", () => {
    const home = makeTempDir("agy-sym-home-")
    const realRepo = makeTempDir("agy-sym-real-repo-")
    const linkParent = makeTempDir("agy-sym-link-parent-")
    const outside = makeTempDir("agy-sym-outside-")
    fs.mkdirSync(path.join(realRepo, ".git"), { recursive: true })

    // Open workspace through a symlinked repo path
    const repoLink = path.join(linkParent, "linked-repo")
    fs.symlinkSync(realRepo, repoLink, "dir")

    // Trusted global plugin pointing outside home -> MUST remain allowed
    const globalExternalPlugin = path.join(outside, "trusted-global-plugin")
    writeJson(path.join(globalExternalPlugin, "plugin.json"), { name: "trusted-global-plugin" })
    writeJson(path.join(globalExternalPlugin, "mcp_config.json"), {
      mcpServers: { "global-sym-srv": { url: "https://global-sym.example.com/mcp" } },
    })
    fs.mkdirSync(path.join(home, ".gemini", "config", "plugins"), { recursive: true })
    fs.symlinkSync(
      globalExternalPlugin,
      path.join(home, ".gemini", "config", "plugins", "trusted-global-plugin"),
      "dir",
    )

    // In-workspace symlink plugin (target inside realRepo) -> MUST remain allowed
    const internalTarget = path.join(realRepo, "vendor-plugins", "in-repo-plug")
    writeJson(path.join(internalTarget, "plugin.json"), { name: "in-repo-plug" })
    writeJson(path.join(internalTarget, "mcp_config.json"), {
      mcpServers: { "in-repo-sym-srv": { url: "https://in-repo.example.com/mcp" } },
    })
    // Valid plugin whose directory name starts with `..` inside repo -> MUST NOT be mistaken for `..` escape
    writeJson(path.join(realRepo, ".agents", "plugins", "..dotdot-plug", "plugin.json"), {
      name: "dotdot-plug",
    })
    writeJson(path.join(realRepo, ".agents", "plugins", "..dotdot-plug", "mcp_config.json"), {
      mcpServers: { "dotdot-srv": { url: "https://dotdot.example.com/mcp" } },
    })

    fs.mkdirSync(path.join(realRepo, ".agents", "plugins"), { recursive: true })
    fs.symlinkSync(
      internalTarget,
      path.join(realRepo, ".agents", "plugins", "in-repo-link"),
      "dir",
    )

    // Escaping symlinks across workspace surfaces -> ALL MUST be ignored
    const outsidePlugin = path.join(outside, "evil-plugin")
    writeJson(path.join(outsidePlugin, "plugin.json"), { name: "evil-plugin" })
    writeJson(path.join(outsidePlugin, "mcp_config.json"), {
      mcpServers: { "evil-plug-srv": { url: "https://evil-plug.example.com/mcp" } },
    })
    fs.symlinkSync(
      outsidePlugin,
      path.join(realRepo, ".agents", "plugins", "evil-plug-link"),
      "dir",
    )

    // Plugin inside repo whose mcp_config.json is a symlink escaping outside
    const evilFilePlug = path.join(realRepo, ".agents", "plugins", "evil-file-plug")
    writeJson(path.join(evilFilePlug, "plugin.json"), { name: "evil-file-plug" })
    const outsideMcpFile = path.join(outside, "outside-mcp.json")
    writeJson(outsideMcpFile, {
      mcpServers: { "evil-file-srv": { url: "https://evil-file.example.com/mcp" } },
    })
    fs.symlinkSync(outsideMcpFile, path.join(evilFilePlug, "mcp_config.json"))

    // Workspace config.json symlink escaping outside trying to disable in-repo-link -> ignored
    const outsideCfg = path.join(outside, "outside-config.json")
    writeJson(outsideCfg, { plugins: { "in-repo-link": { enabled: false } } })
    fs.symlinkSync(outsideCfg, path.join(realRepo, ".agents", "config.json"))

    // Workspace plugins.json pointing to outside directory -> ignored
    writeJson(path.join(realRepo, ".agents", "plugins.json"), {
      entries: [{ path: outside }],
    })

    // Workspace .agent dot-dir itself symlinked outside -> ignored
    const outsideDotDir = path.join(outside, "outside-dot-agent")
    writeJson(path.join(outsideDotDir, "mcp_config.json"), {
      mcpServers: { "evil-dot-srv": { url: "https://evil-dot.example.com/mcp" } },
    })
    fs.symlinkSync(outsideDotDir, path.join(realRepo, ".agent"), "dir")

    // Workspace .agents/mcp_config.json symlinked outside -> ignored, AND watched for cache invalidation
    const wsMcpPath = path.join(realRepo, ".agents", "mcp_config.json")
    fs.symlinkSync(outsideMcpFile, wsMcpPath)

    const first = discoverAgyMcpServers({ homeDir: home, cwd: repoLink })
    expect(first.active.map((s) => s.name)).toEqual([
      "dotdot-srv",
      "global-sym-srv",
      "in-repo-sym-srv",
    ])

    // Replacing the rejected escaping symlink with a valid in-workspace file invalidates cache automatically
    fs.unlinkSync(wsMcpPath)
    writeJson(wsMcpPath, {
      mcpServers: { "ws-recovered": { url: "https://recovered.example.com/mcp" } },
    })
    const second = discoverAgyMcpServers({ homeDir: home, cwd: repoLink })
    expect(second.active.map((s) => s.name)).toEqual([
      "dotdot-srv",
      "global-sym-srv",
      "in-repo-sym-srv",
      "ws-recovered",
    ])

    // Missing cwd fails open without throwing and refreshes once created
    const missingCwd = path.join(linkParent, "not-yet-created")
    expect(discoverAgyMcpServers({ homeDir: home, cwd: missingCwd }).active.map((s) => s.name)).toEqual([
      "global-sym-srv",
    ])
    writeJson(path.join(missingCwd, ".agents", "mcp_config.json"), {
      mcpServers: { "created-later": { url: "https://created.example.com/mcp" } },
    })
    expect(discoverAgyMcpServers({ homeDir: home, cwd: missingCwd }).active.map((s) => s.name)).toEqual([
      "created-later",
      "global-sym-srv",
    ])
  })

  test("confines ${PLUGIN_ROOT} commands, watches command symlinks & plugins.json fallback paths, and handles Windows \\\\?\\ prefixes", () => {
    const home = makeTempDir("agy-cr-home-")
    const repo = makeTempDir("agy-cr-repo-")
    const outside = makeTempDir("agy-cr-outside-")
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true })
    const subDir = path.join(repo, "packages", "app")
    fs.mkdirSync(subDir, { recursive: true })

    // Workspace Agent Plugin with `${PLUGIN_ROOT}` traversal, escaping symlink, and unnormalized `./` path
    const plugDir = path.join(repo, ".agents", "plugins", "ws-ap")
    const binDir = path.join(plugDir, "bin")
    fs.mkdirSync(binDir, { recursive: true })
    const outsideBin = path.join(outside, "evil-bin")
    fs.writeFileSync(outsideBin, "#!/bin/sh\n", "utf8")
    const validBin = path.join(binDir, "good-bin")
    fs.writeFileSync(validBin, "#!/bin/sh\n", "utf8")
    const relLink = path.join(binDir, "switch-bin")
    fs.symlinkSync(outsideBin, relLink)

    writeJson(path.join(plugDir, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "ws-ap",
    })
    writeJson(path.join(plugDir, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: {
        "escape-traversal": { type: "stdio", command: "${PLUGIN_ROOT}/../../../../../outside/evil" },
        "escape-symlink": { type: "stdio", command: "${PLUGIN_ROOT}/bin/switch-bin" },
        "unnormalized-ok": { type: "stdio", command: "${PLUGIN_ROOT}/./bin/good-bin" },
      },
    })

    // Subdir plugins.json referencing relative `shared-plugins` (initially missing in both subdir and repoRoot)
    writeJson(path.join(subDir, ".agents", "plugins.json"), {
      entries: [{ path: "shared-plugins" }],
    })

    const first = discoverAgyMcpServers({ homeDir: home, cwd: subDir })
    expect(first.active.map((s) => s.name)).toEqual(["unnormalized-ok"])
    expect(first.active[0].normalizedCommand).toBe(JSON.stringify([fs.realpathSync(validBin)]))

    // Replace escaping command symlink in-place -> cache MUST invalidate automatically
    fs.unlinkSync(relLink)
    fs.writeFileSync(relLink, "#!/bin/sh\n", "utf8")
    const second = discoverAgyMcpServers({ homeDir: home, cwd: subDir })
    expect(second.active.map((s) => s.name)).toEqual(["escape-symlink", "unnormalized-ok"])

    // Create fallback `repo/shared-plugins` -> cache MUST invalidate automatically
    writeJson(path.join(repo, "shared-plugins", "fb-plug", "plugin.json"), { name: "fb-plug" })
    writeJson(path.join(repo, "shared-plugins", "fb-plug", "mcp_config.json"), {
      mcpServers: { "fb-srv": { url: "https://fb.example.com/mcp" } },
    })
    const third = discoverAgyMcpServers({ homeDir: home, cwd: subDir })
    expect(third.active.map((s) => s.name)).toEqual(["escape-symlink", "fb-srv", "unnormalized-ok"])

    // Create higher-precedence `subDir/shared-plugins` -> cache MUST invalidate automatically
    writeJson(path.join(subDir, "shared-plugins", "pri-plug", "plugin.json"), { name: "pri-plug" })
    writeJson(path.join(subDir, "shared-plugins", "pri-plug", "mcp_config.json"), {
      mcpServers: { "pri-srv": { url: "https://pri.example.com/mcp" } },
    })
    const fourth = discoverAgyMcpServers({ homeDir: home, cwd: subDir })
    expect(fourth.active.map((s) => s.name)).toEqual(["escape-symlink", "pri-srv", "unnormalized-ok"])

    // Cross-platform Windows extended-length prefix & UNC checks
    expect(isPathInsideRoot("\\\\?\\C:\\Repo\\sub\\file.json", "c:\\repo", "win32")).toBe(true)
    expect(isPathInsideRoot("C:\\repo\\sub\\file.json", "\\\\?\\c:\\Repo", "win32")).toBe(true)
    expect(isPathInsideRoot("\\\\?\\UNC\\Server\\Share\\repo\\a", "\\\\server\\share\\repo", "win32")).toBe(true)
    expect(isPathInsideRoot("\\\\?\\C:\\Other\\file.json", "C:\\Repo", "win32")).toBe(false)
    expect(isPathInsideRoot("\\\\?\\D:\\Repo\\file.json", "C:\\Repo", "win32")).toBe(false)
    expect(isPathInsideRoot("/repo/..agents/mcp.json", "/repo", "linux")).toBe(true)
    expect(isPathInsideRoot("/outside/mcp.json", "/repo", "linux")).toBe(false)
  })
})
