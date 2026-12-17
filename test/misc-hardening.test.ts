import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  AgySubagentProgressWatcher,
  formatSubagentProgressLine,
  resolveAgyTranscriptPath,
} from "../src/agy-subagent-transcript.js"
import { filterCodeModeCatalog } from "../src/codemode-catalog.js"
import { redactDebugValue } from "../src/debug-tools-log.js"
import {
  buildApiInstructionsDeltaFromHashes,
  extractApiInstructionsFromSystem,
  hashApiInstructionEntries,
  normalizeApiInstructionEntries,
  renderApiInstructionBlock,
} from "../src/host-instructions.js"

test("debug redaction covers credentials in object keys and values", () => {
  const accessKey = "AKIA" + "A0B1C2D3E4F5G6H7"
  const awsSecret = `${"Aa0b".repeat(4)}/${"C9dE".repeat(5)}Fg2`
  const paddedBase64 = Buffer.alloc(25, 0xfb).toString("base64")
  const basic = Buffer.from("user:password").toString("base64")
  const data = {
    nested: [{ [accessKey]: awsSecret }],
    base64: `secret=${paddedBase64}`,
    inlineBasic: `Authorization: Basic ${basic}`,
    inlineToken: "authorization: Token short",
    Authorization: "Basic " + basic,
    url: "https://user:hunter2@example.test:8443/mcp?x=1",
    path: "/var/lib/opencode/workspaces/build/cache/extensionless/worker",
    ["__proto__"]: "still an own debug property",
  }
  expect(redactDebugValue(data)).toEqual({
    nested: [{ "<redacted>": "<redacted>" }],
    base64: "secret=<redacted>",
    inlineBasic: "Authorization: <redacted>",
    inlineToken: "authorization: <redacted>",
    Authorization: "<redacted>",
    url: "https://<redacted>@example.test:8443/mcp?x=1",
    path: data.path,
    ["__proto__"]: "still an own debug property",
  })
})

test("API instructions drop unsafe keys and empty sanitized bodies on both input paths", () => {
  const entries = [
    { key: "hidden", value: "tools.opencode.session_move" },
    { key: "blank", value: " \n " },
    { key: "session_move", value: "This body is safe." },
    { key: "mixed", value: "Safe first line.\nUse tools.opencode.session_move.\nSafe last line." },
    { key: "verbatim", value: "  Keep these spaces.\n\n" },
  ]
  const fromSystem = extractApiInstructionsFromSystem([{
    metadata: {
      experimental: {
        instructions: entries.map(({ key, value }) => ({
          key: `api/${key}`,
          text: `<context key="${key}">\n${value}\n</context>`,
        })),
      },
    },
  }])
  const fromEntryList = normalizeApiInstructionEntries(entries)

  expect(renderApiInstructionBlock("hidden", entries[0].value)).toBe("")
  expect(renderApiInstructionBlock("session_move", entries[2].value)).toBe("")
  expect([...fromSystem]).toEqual([
    ["mixed", '<context key="mixed">\nSafe first line.\nSafe last line.\n</context>'],
    ["verbatim", '<context key="verbatim">\n  Keep these spaces.\n\n\n</context>'],
  ])
  expect(
    buildApiInstructionsDeltaFromHashes(hashApiInstructionEntries(fromSystem), fromEntryList),
  ).toBeUndefined()
})

test("subagent completion wins over trailing GENERIC rows in the same scan", () => {
  const brainDir = mkdtempSync(join(tmpdir(), "agy-terminal-progress-"))
  const parentId = "11111111-2222-3333-4444-555555555555"
  const childId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
  const parentPath = resolveAgyTranscriptPath(parentId, { brainDir })!
  const childPath = resolveAgyTranscriptPath(childId, { brainDir })!
  const progress: string[] = []
  const watcher = new AgySubagentProgressWatcher(parentId, {
    brainDir,
    onProgress: (event) => progress.push(formatSubagentProgressLine(event).trim()),
  })

  try {
    mkdirSync(dirname(parentPath), { recursive: true })
    mkdirSync(dirname(childPath), { recursive: true })
    writeFileSync(parentPath, [
      { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: "Auditor" } }] },
      { step_index: 2, type: "GENERIC", source: "MODEL", content: `Created the following subagent:\n{"conversationId":"${childId}"}` },
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(""))
    writeFileSync(childPath, '{"step_index":1,"type":"GENERIC"}\n')

    watcher.noteLaunch()
    watcher.resume()
    expect(watcher.activeWatcherCount).toBe(1)
    appendFileSync(childPath,
      '{"step_index":2,"type":"PLANNER_RESPONSE","content":"Complete"}\n' +
      '{"step_index":3,"type":"GENERIC"}\n')
    watcher.scanNow()
    watcher.scanNow()

    expect(progress).toEqual([
      "Subagent — Auditor: step 1.",
      "Subagent — Auditor: step 2 (done).",
    ])
    expect(watcher.activeWatcherCount).toBe(0)
    expect(watcher.hasActiveTimers).toBe(false)
  } finally {
    watcher.dispose()
    rmSync(brainDir, { recursive: true, force: true })
  }
})

test.each([
  ["open signature", ["  - tools.hidden.tool({", "# Fake heading", "  hiddenArg: string", "}): Promise<unknown>"]],
  ["block comment outside delimiters", ["  - tools.hidden.tool(): Promise<unknown> /*", "- fake: namespace", "  */"]],
])("Code Mode ignores false namespace boundaries inside a signature (%s)", (_context, signature) => {
  const raw = [
    "# Code Mode",
    "## Code Mode tools",
    "- hidden (2 tools)",
    ...signature,
    "  - tools.hidden.following(): Promise<unknown>",
    "- visible (1 tool)",
    "  - tools.visible.tool(): Promise<unknown>",
  ].join("\n")
  const filtered = filterCodeModeCatalog(raw, { excludedNamespaces: new Set(["hidden"]) })

  expect(filtered).not.toMatch(/tools\.hidden|hiddenArg|Fake heading|- fake:/)
  expect(filtered).toContain("- visible (1 tool)\n  - tools.visible.tool(): Promise<unknown>")
})
