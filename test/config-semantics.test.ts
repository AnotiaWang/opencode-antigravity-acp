import { expect, test } from "bun:test"
import { resolvePluginConfig, toAcpMcpServer } from "../src/config.js"

test("an explicitly disabled Turbo flag defeats a Turbo default", () => {
  expect(resolvePluginConfig(
    { turbo: true, defaultMode: "turbo" },
    { ANTIGRAVITY_ACP_TURBO: "0" },
  )).toMatchObject({ turbo: false, defaultMode: "auto" })
  expect(resolvePluginConfig({ turbo: false, defaultMode: "yolo" }, {}))
    .toMatchObject({ turbo: false, defaultMode: "auto" })
  expect(resolvePluginConfig({ defaultMode: "turbo" }, {}))
    .toMatchObject({ turbo: false, defaultMode: "turbo" })
  expect(resolvePluginConfig(
    { turbo: false, defaultMode: "plan" },
    { ANTIGRAVITY_ACP_TURBO: "1" },
  )).toMatchObject({ turbo: true, defaultMode: "turbo" })
  expect(resolvePluginConfig({ turbo: false, defaultMode: "plan" }, {}).defaultMode).toBe("plan")
})

test("blank defaultMode uses Auto while explicit Ask still uses default", () => {
  for (const defaultMode of ["", " \t "]) {
    expect(resolvePluginConfig({ defaultMode }, {}).defaultMode).toBe("auto")
  }
  for (const defaultMode of ["ask", "default"]) {
    expect(resolvePluginConfig({ defaultMode }, {}).defaultMode).toBe("default")
  }
})

test("boolean false turns direct MCP passthrough off in either config option", () => {
  expect(resolvePluginConfig({ mcpPassthroughMode: false, mcpMode: "all" }, {}).mcpPassthroughMode)
    .toBe("off")
  expect(resolvePluginConfig({ mcpMode: false }, {}).mcpPassthroughMode).toBe("off")
  expect(resolvePluginConfig({ mcpPassthroughMode: true }, {}).mcpPassthroughMode).toBe("manual")
})

test("environment MCP shorthands take precedence over options but not the explicit environment mode", () => {
  const options = { mcpPassthroughMode: "all" }
  expect(resolvePluginConfig(options, { ANTIGRAVITY_ACP_MCP_SERVERS: "off" }).mcpPassthroughMode)
    .toBe("off")
  expect(resolvePluginConfig(options, {
    ANTIGRAVITY_ACP_MCP_MODE: "dedup",
    ANTIGRAVITY_ACP_MCP_SERVERS: "off",
  }).mcpPassthroughMode).toBe("dedup")
  expect(resolvePluginConfig(options, { ANTIGRAVITY_ACP_MCP_SERVERS: "foo,bar" })).toMatchObject({
    mcpPassthroughMode: "all",
    passthroughMcpServers: ["foo", "bar"],
  })
})

test("stdio MCP conversion preserves empty arguments and requires a valid command at index zero", () => {
  expect(toAcpMcpServer("local", { type: "local", command: ["srv", "--arg", "", "tail"] }))
    .toMatchObject({ command: "srv", args: ["--arg", "", "tail"] })
  expect(toAcpMcpServer("local", {
    type: "local",
    command: ["srv", 42, "tail"] as unknown as string[],
  })).toMatchObject({ command: "srv", args: ["tail"] })
  expect(toAcpMcpServer("local", { type: "local", command: ["", "tail"] })).toBeUndefined()
  expect(toAcpMcpServer("local", {
    type: "local",
    command: [42, "tail"] as unknown as string[],
  })).toBeUndefined()
})
