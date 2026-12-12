import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  clearAgyMcpDiscoveryCache,
  discoverActiveAgyMcpServers,
  discoverAgyMcpServers,
  extractMcpRemoteUrl,
  findDuplicateAgyMcp,
  normalizeMcpServerName,
  normalizeMcpUrl,
  normalizeStdioSignature,
} from "../src/agy-mcp-discovery.js"

const tempDirs: string[] = []

function makeTempDir(prefix = "agy-mcp-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8")
}

afterEach(() => {
  clearAgyMcpDiscoveryCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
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

describe("discoverActiveAgyMcpServers filesystem discovery", () => {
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
    expect(discoverActiveAgyMcpServers({ homeDir, cwd }).map(s => s.name)).toEqual(["outer"])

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

    const servers = discoverActiveAgyMcpServers({ homeDir: home, cwd: subDir })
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

    const servers = discoverActiveAgyMcpServers({ homeDir: home, cwd: repo })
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
    expect(discoverActiveAgyMcpServers({ homeDir: home, cwd: repo })).toEqual([])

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

    const servers = discoverActiveAgyMcpServers({ homeDir: home, cwd: repo })
    expect(servers.map((s) => s.name)).toEqual(["foobar-mcp"])
  })

  test("refreshes automatically via mtimeMs/size check on live edits and fails open on malformed JSON", () => {
    const home = makeTempDir("agy-home-mtime-")
    const configPath = path.join(home, ".gemini", "config", "mcp_config.json")

    // Initially missing -> empty
    expect(discoverActiveAgyMcpServers({ homeDir: home })).toEqual([])

    // Live creation of mcp_config.json picked up without clearing cache
    writeJson(configPath, {
      mcpServers: {
        live: { url: "https://live-v1.example.com/mcp" },
      },
    })
    const first = discoverActiveAgyMcpServers({ homeDir: home })
    expect(first.map((s) => s.name)).toEqual(["live"])
    expect(first[0].normalizedUrl).toBe("https://live-v1.example.com/mcp")

    // Cache hit returns identical reference when unchanged
    expect(discoverActiveAgyMcpServers({ homeDir: home })).toBe(first)

    // Live edit (disable server + add another) with bumped mtime picked up automatically
    writeJson(configPath, {
      mcpServers: {
        live: { url: "https://live-v1.example.com/mcp", disabled: true },
        added: { url: "https://added.example.com/mcp" },
      },
    })
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(configPath, future, future)

    const second = discoverActiveAgyMcpServers({ homeDir: home })
    expect(second.map((s) => s.name)).toEqual(["added"])

    // Malformed JSON fails open to []
    fs.writeFileSync(configPath, "{ invalid json !!!", "utf8")
    const future2 = new Date(Date.now() + 10000)
    fs.utimesSync(configPath, future2, future2)
    expect(discoverActiveAgyMcpServers({ homeDir: home })).toEqual([])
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

    // Cache hit returns identical references for both discoverAgyMcpServers and discoverActiveAgyMcpServers
    expect(discoverAgyMcpServers({ homeDir: home, cwd: repo })).toBe(discovered)
    expect(discoverActiveAgyMcpServers({ homeDir: home, cwd: repo })).toBe(discovered.active)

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

    const combined = [...discovered.active, ...discovered.disabled]

    // Disabled matches by name, URL, stdio command, and workspace name-only override carry disabledInAgy: true
    expect(
      findDuplicateAgyMcp("disabled-http", { type: "remote", url: "https://other.example.com/mcp" }, combined),
    ).toEqual({
      agyName: "disabled_http",
      matchBy: "name",
      source: "global",
      disabledInAgy: true,
    })
    expect(
      findDuplicateAgyMcp("renamed_ws_srv", { type: "remote", url: "https://ws-disabled.example.com/mcp" }, combined),
    ).toEqual({
      agyName: "ws_disabled_global",
      matchBy: "url",
      source: "workspace",
      disabledInAgy: true,
    })
    expect(
      findDuplicateAgyMcp("renamed_stdio", { type: "local", command: ["npx", "@org/gongfeng-mcp"] }, combined),
    ).toEqual({
      agyName: "disabled_stdio",
      matchBy: "command",
      source: "global",
      disabledInAgy: true,
    })
    expect(
      findDuplicateAgyMcp("ws-name-only-disabled", { type: "remote", url: "https://any.example.com/mcp" }, combined),
    ).toEqual({
      agyName: "ws_name_only_disabled",
      matchBy: "name",
      source: "workspace",
      disabledInAgy: true,
    })

    // Active match ALWAYS beats disabled match even when disabled entry matches by name and active matches by URL
    expect(
      findDuplicateAgyMcp("legacy_active_alias", { type: "remote", url: "https://active.example.com/mcp" }, combined),
    ).toEqual({
      agyName: "active_srv",
      matchBy: "url",
      source: "global",
    })
  })
})
