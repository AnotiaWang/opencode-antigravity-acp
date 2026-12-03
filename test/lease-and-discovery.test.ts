import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AcpSessionLeaseManager, type AcpSessionLeaseAcquireResult } from "../src/acp-session-lease.js"
import { discoverActiveAgyMcpServers, findDuplicateAgyMcp } from "../src/agy-mcp-discovery.js"
import { mapNativeTool } from "../src/native-tool-map.js"
import { parseQuestionToolAnswers } from "../src/question-bridge.js"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-and-discovery-"))
  tempDirs.push(dir)
  return dir
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(value), "utf8")
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

test("an exhausted contender reports no lease and leaves the winning lock intact", () => {
  const leaseDir = makeTempDir()
  const acpId = "contended"
  const contender = new AcpSessionLeaseManager({ leaseDir, pid: 1001, instanceId: "contender" })
  const winner = new AcpSessionLeaseManager({ leaseDir, pid: 1002, instanceId: "winner" })
  const lockPath = contender.lockPathFor(acpId)

  // Also cover clearing an in-memory lease for a record that no longer exists.
  expect(contender.tryAcquire(acpId, "ses_previous")).toEqual({ acquired: true })
  fs.unlinkSync(lockPath)
  fs.writeFileSync(lockPath, "pending", { flag: "wx" })

  let reads = 0
  let winnerResult: AcpSessionLeaseAcquireResult | undefined
  let winnerRaw: string | undefined
  const readFileSync = fs.readFileSync
  const readSpy = spyOn(fs, "readFileSync").mockImplementation((file, options) => {
    if (file !== lockPath || reads === 3) return readFileSync(file, options)
    // The file disappears between open's EEXIST and the read.
    fs.unlinkSync(lockPath)
    try {
      return readFileSync(file, options)
    } catch (err) {
      reads++
      if (reads === 3) {
        winnerResult = winner.tryAcquire(acpId, "ses_winner")
        winnerRaw = readFileSync(lockPath, "utf8")
      } else {
        fs.writeFileSync(lockPath, "pending", { flag: "wx" })
      }
      throw err
    }
  })

  let result: AcpSessionLeaseAcquireResult
  try {
    result = contender.tryAcquire(acpId, "ses_contender")
  } finally {
    readSpy.mockRestore()
  }
  expect(reads).toBe(3)
  expect(winnerResult).toEqual({ acquired: true })
  expect(result).toEqual({ acquired: false, ownerPid: 0 })
  expect(contender.hasLease(acpId)).toBe(false)
  expect(winner.hasLease(acpId)).toBe(true)
  expect(fs.readFileSync(lockPath, "utf8")).toBe(winnerRaw)
})

test.each(["dead owner", "corrupt record"])("preserves a live replacement while reaping a stale %s", (staleLock) => {
  const leaseDir = makeTempDir()
  const acpId = "stale-lock"
  const deadPid = 2001
  const winnerPid = 2002
  const winner = new AcpSessionLeaseManager({
    leaseDir, pid: winnerPid, instanceId: "winner", isPidAlive: (pid) => pid === winnerPid,
  })
  const lockPath = winner.lockPathFor(acpId)
  let interleaved = false
  let winnerResult: AcpSessionLeaseAcquireResult | undefined
  let winnerRaw: string | undefined
  function acquireReplacement(): void {
    if (interleaved) return
    interleaved = true
    winnerResult = winner.tryAcquire(acpId, "ses_winner")
    winnerRaw = fs.readFileSync(lockPath, "utf8")
  }

  const contender = new AcpSessionLeaseManager({
    leaseDir,
    pid: 2003,
    instanceId: "contender",
    isPidAlive: (pid) => {
      if (staleLock === "dead owner" && pid === deadPid) acquireReplacement()
      return pid === winnerPid
    },
  })

  let statSpy
  if (staleLock === "dead owner") {
    writeJson(lockPath, { pid: deadPid, instanceId: "dead" })
  } else {
    fs.writeFileSync(lockPath, "{truncated-json", "utf8")
    const past = new Date(Date.now() - 10_000)
    fs.utimesSync(lockPath, past, past)
    const statSync = fs.statSync
    statSpy = spyOn(fs, "statSync").mockImplementation((file, options) => {
      const stat = statSync(file, options)
      if (file === lockPath) acquireReplacement()
      return stat
    })
  }

  let result: AcpSessionLeaseAcquireResult
  try {
    result = contender.tryAcquire(acpId, "ses_contender")
  } finally {
    statSpy?.mockRestore()
  }
  expect(winnerResult).toEqual({ acquired: true })
  expect(result).toEqual({ acquired: false, ownerPid: winnerPid, ownerSessionID: "ses_winner" })
  expect(contender.hasLease(acpId)).toBe(false)
  expect(winner.hasLease(acpId)).toBe(true)
  expect(fs.readFileSync(lockPath, "utf8")).toBe(winnerRaw)
  contender.release(acpId)
  expect(fs.readFileSync(lockPath, "utf8")).toBe(winnerRaw)
})

test("workspace enabled: true re-enables a globally disabled MCP and inherits its transport", () => {
  const homeDir = makeTempDir()
  const cwd = makeTempDir()
  const url = "https://example.com/mcp"
  writeJson(path.join(homeDir, ".gemini", "config", "mcp_config.json"), {
    mcpServers: { reenabled: { url, disabled: true }, disabled: { url, disabled: true } },
  })
  writeJson(path.join(cwd, ".agents", "mcp_config.json"), {
    mcpServers: { reenabled: { enabled: true }, disabled: { enabled: true, disabled: true } },
  })

  const servers = discoverActiveAgyMcpServers({ homeDir, cwd, useCache: false })
  expect(servers.map(({ name, source, normalizedUrl }) => ({ name, source, normalizedUrl }))).toEqual([
    { name: "reenabled", source: "workspace", normalizedUrl: url },
  ])
  expect(findDuplicateAgyMcp("different-name", { type: "remote", url }, servers)).toEqual({
    agyName: "reenabled", source: "workspace", matchBy: "url",
  })
})

test("scans a shared plugins.json with each parent's filters in a diamond", () => {
  const homeDir = makeTempDir()
  const cwd = makeTempDir()
  const shared = path.join(cwd, "shared.json")
  const left = path.join(cwd, "left.json")
  const right = path.join(cwd, "right.json")
  for (const name of ["alpha", "beta", "other"]) {
    writeJson(path.join(cwd, "shared", name, "mcp_config.json"), {
      mcpServers: { [name]: { url: `https://${name}.example.com/mcp` } },
    })
  }
  writeJson(shared, { entries: [{ path: "shared" }] })
  writeJson(left, { inherits: [{ path: shared, include_only: ["alpha"] }] })
  writeJson(right, { inherits: [{ path: shared, exclude: ["alpha", "other"] }] })
  writeJson(path.join(cwd, ".agents", "plugins.json"), {
    inherits: [{ path: left }, { path: right }],
  })

  const servers = discoverActiveAgyMcpServers({ homeDir, cwd, useCache: false })
  expect(servers.map((server) => server.name)).toEqual(["alpha", "beta"])
})

test.skipIf(process.platform === "win32")("cuts an ancestor cycle reached through a symlink alias", () => {
  const homeDir = makeTempDir()
  const cwd = makeTempDir()
  const root = path.join(cwd, ".agents", "plugins.json")
  const aliasDir = path.join(cwd, "alias")
  const alias = path.join(aliasDir, "plugins.json")
  writeJson(root, { inherits: [{ path: alias }], entries: [{ path: "shared" }] })
  writeJson(path.join(cwd, "shared", "alpha", "mcp_config.json"), {
    mcpServers: { alpha: { url: "https://alpha.example.com/mcp" } },
  })
  writeJson(path.join(aliasDir, "shared", "decoy", "mcp_config.json"), {
    mcpServers: { decoy: { url: "https://decoy.example.com/mcp" } },
  })
  try {
    fs.symlinkSync(root, alias)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "EOPNOTSUPP") return
    throw err
  }

  const servers = discoverActiveAgyMcpServers({ homeDir, cwd, useCache: false })
  expect(servers.map((server) => server.name)).toEqual(["alpha"])
})

test("parses escaped quotes in both the first and second question titles", () => {
  const questions = [
    { header: "Q1", question: 'Choose "one"?', options: [] },
    { header: "Q2", question: 'Choose "two"?', options: [] },
  ]
  const output =
    'User has answered your questions: "Choose \\"one\\"?"="A", "Choose \\"two\\"?"="B". ' +
    "You can now continue with the user's answers in mind."
  expect(parseQuestionToolAnswers(output, questions)).toEqual([["A"], ["B"]])
})

test("maps write_file with AbsolutePath and no kind to the native write card", () => {
  const previous = process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS
  delete process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS
  try {
    expect(mapNativeTool("write_file", undefined, { AbsolutePath: "/repo/a", CodeContent: "" })).toEqual({
      toolName: "write", input: { filePath: "/repo/a", content: "" },
    })
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS
    else process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS = previous
  }
})
