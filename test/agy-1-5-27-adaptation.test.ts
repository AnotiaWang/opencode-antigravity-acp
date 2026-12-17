import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import {
  AcpProcess,
  isAcpInvalidParams,
  needsAcpProcessPerSessionFallback,
  supportsAcpAudioPrompt,
  supportsAcpEmbeddedContextPrompt,
  supportsAcpHttpMcp,
  supportsAcpMultimodalResourcePrompt,
  type AcpAgentCapabilities,
  type AcpContentBlock,
  type AcpProcessOptions,
  type AcpPromptResult,
} from "../src/acp-client.js"
import { resolvePluginConfig } from "../src/config.js"
import {
  buildAttachmentResourceUri,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  isNonRetryableAcpError,
} from "../src/history-sanitizer.js"
import { buildModelEntries, formatMcpStatusNotice } from "../src/index.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

function makeFakeCtx(cwd = "/tmp/agy-1-5-27-test"): any {
  const storage = new Map<string, unknown>()
  return {
    location: { directory: cwd },
    storage: {
      get: (k: string) => Effect.succeed(storage.get(k)),
      set: (k: string, v: unknown) =>
        Effect.sync(() => {
          storage.set(k, v)
        }),
      remove: (k: string) =>
        Effect.sync(() => {
          storage.delete(k)
        }),
    },
    session: {
      get: () => Effect.fail(new Error("not found")),
    },
    permission: {
      assert: () => Effect.void,
    },
    provider: {
      reload: () => Effect.void,
    },
  }
}

async function readAllParts(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader()
  const out: any[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

describe("agy 1.5.26 / 1.5.27 capability helpers & config", () => {
  test("detects HTTP MCP, audio, embeddedContext, and multimodal resource capabilities accurately", () => {
    const caps1527: AcpAgentCapabilities = {
      promptCapabilities: { image: true, audio: true, embeddedContext: true },
      mcpCapabilities: { http: true },
    }
    expect(supportsAcpHttpMcp(caps1527)).toBe(true)
    expect(supportsAcpAudioPrompt(caps1527)).toBe(true)
    expect(supportsAcpEmbeddedContextPrompt(caps1527)).toBe(true)
    expect(supportsAcpMultimodalResourcePrompt(caps1527, "1.5.27")).toBe(true)
    expect(needsAcpProcessPerSessionFallback(caps1527, "1.5.27")).toBe(false)

    // Snake-case capability keys are also supported.
    const snakeCaps: AcpAgentCapabilities = {
      prompt_capabilities: { audio: true, embedded_context: true },
      mcp_capabilities: { http: true },
    }
    expect(supportsAcpHttpMcp(snakeCaps)).toBe(true)
    expect(supportsAcpAudioPrompt(snakeCaps)).toBe(true)
    expect(supportsAcpEmbeddedContextPrompt(snakeCaps)).toBe(true)
    expect(supportsAcpMultimodalResourcePrompt(snakeCaps)).toBe(true)

    // Older agy (1.5.25) may advertise embeddedContext for text files only without audio or 1.5.27.
    const caps1525: AcpAgentCapabilities = {
      promptCapabilities: { image: true, embeddedContext: true },
    }
    expect(supportsAcpHttpMcp(caps1525)).toBe(false)
    expect(supportsAcpAudioPrompt(caps1525)).toBe(false)
    expect(supportsAcpMultimodalResourcePrompt(caps1525, "1.5.25")).toBe(false)
    expect(needsAcpProcessPerSessionFallback(caps1525, "1.5.25")).toBe(true)

    // Explicit mcpCapabilities.http: false triggers fallback even without agentVersion.
    expect(needsAcpProcessPerSessionFallback({ mcpCapabilities: { http: false } }, undefined)).toBe(true)
    // Minimal test mocks without mcpCapabilities or agentVersion do not trigger false fallback.
    expect(needsAcpProcessPerSessionFallback(undefined, undefined)).toBe(false)
    expect(needsAcpProcessPerSessionFallback({}, undefined)).toBe(false)
  })

  test("resolvePluginConfig parses processPerSession, eagerMcpServers, and forceAllToolsEager with env precedence", () => {
    expect(resolvePluginConfig(undefined, {})).toMatchObject({
      processPerSession: false,
      eagerMcpServers: [],
      forceAllToolsEager: false,
    })

    expect(
      resolvePluginConfig(
        {
          processPerSession: true,
          eagerMcpServers: ["figma", "github"],
          forceAllToolsEager: true,
        },
        {},
      ),
    ).toMatchObject({
      processPerSession: true,
      eagerMcpServers: ["figma", "github"],
      forceAllToolsEager: true,
    })

    expect(
      resolvePluginConfig(
        {
          processPerSession: true,
          eagerMcpServers: ["figma"],
          forceAllToolsEager: true,
        },
        {
          ANTIGRAVITY_ACP_PROCESS_PER_SESSION: "0",
          ANTIGRAVITY_ACP_EAGER_MCP_SERVERS: "oc, linear, figma",
          ANTIGRAVITY_ACP_FORCE_ALL_TOOLS_EAGER: "false",
        },
      ),
    ).toMatchObject({
      processPerSession: false,
      eagerMcpServers: ["figma", "oc", "linear"],
      forceAllToolsEager: false,
    })
  })
})

describe("agy 1.5.27 multimodal prompt conversion & -32602 handling", () => {
  test("buildAttachmentResourceUri handles URIs, POSIX paths, Windows paths, relative names, and fallbacks", () => {
    expect(buildAttachmentResourceUri("file:///tmp/demo.pdf", "application/pdf")).toBe(
      "file:///tmp/demo.pdf",
    )
    expect(buildAttachmentResourceUri("/tmp/my report.pdf", "application/pdf")).toBe(
      "file:///tmp/my%20report.pdf",
    )
    expect(buildAttachmentResourceUri("C:\\Users\\demo\\clip 1.mp4", "video/mp4")).toBe(
      "file:///C:/Users/demo/clip%201.mp4",
    )
    expect(buildAttachmentResourceUri("docs/spec v2.pdf", "application/pdf")).toBe(
      "attachment:///docs/spec%20v2.pdf",
    )
    expect(buildAttachmentResourceUri(undefined, "application/pdf")).toBe(
      "attachment:///document.pdf",
    )
    expect(buildAttachmentResourceUri(undefined, "video/webm")).toBe(
      "attachment:///video.webm",
    )
  })

  test("buildThinAcpPromptBlocks emits audio blocks and video/PDF embedded resources only when supported", () => {
    const audioBytes = new Uint8Array(Buffer.from("fake-audio-payload-bytes-0123456789"))
    const audioB64 = Buffer.from(audioBytes).toString("base64")
    const videoB64 = Buffer.from("fake-video-payload-bytes-0123456789").toString("base64")
    const pdfB64 = Buffer.from("%PDF-1.7-fake-document-body-0123456789").toString("base64")
    const imgB64 = Buffer.from("fake-png-payload-bytes-0123456789").toString("base64")

    const prompt: any = [
      {
        role: "user",
        content: [
          { type: "text", text: "Analyze these attachments." },
          { type: "file", mediaType: "image/png", data: imgB64, filename: "shot.png" },
          { type: "file", mediaType: "audio/webm; codecs=opus", data: audioBytes, filename: "voice.webm" },
          { type: "file", mediaType: "video/mp4", data: `data:video/mp4;base64,${videoB64}`, filename: "demo.mp4" },
          { type: "file", mediaType: "application/pdf", data: pdfB64, filename: "spec.pdf" },
          { type: "file", mediaType: "application/zip", data: pdfB64, filename: "archive.zip" },
        ],
      },
    ]

    const modern = buildThinAcpPromptBlocks(prompt, {
      mediaCapabilities: { audio: true, video: true, pdf: true },
    })
    expect(modern).toEqual([
      { type: "text", text: "Analyze these attachments." },
      { type: "image", data: imgB64, mimeType: "image/png" },
      { type: "audio", data: audioB64, mimeType: "audio/webm" },
      {
        type: "resource",
        resource: {
          uri: "attachment:///demo.mp4",
          mimeType: "video/mp4",
          blob: videoB64,
        },
      },
      {
        type: "resource",
        resource: {
          uri: "attachment:///spec.pdf",
          mimeType: "application/pdf",
          blob: pdfB64,
        },
      },
      { type: "text", text: "[Attached file: archive.zip (application/zip)]" },
    ])

    // Older agy without multimodal capabilities falls back to text placeholders (keeping image).
    const legacy = buildThinAcpPromptBlocks(prompt)
    expect(legacy).toEqual([
      { type: "text", text: "Analyze these attachments." },
      { type: "image", data: imgB64, mimeType: "image/png" },
      { type: "text", text: "[Attached file: voice.webm (audio/webm; codecs=opus)]" },
      { type: "text", text: "[Attached file: demo.mp4 (video/mp4)]" },
      { type: "text", text: "[Attached file: spec.pdf (application/pdf)]" },
      { type: "text", text: "[Attached file: archive.zip (application/zip)]" },
    ])

    // Handoff builder forwards mediaCapabilities for the latest user message as well.
    const handoff = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "Earlier question" }] },
        { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
        prompt[0],
      ] as any,
      { mediaCapabilities: { audio: true, video: true, pdf: true } },
    )
    expect(handoff.some((b) => b.type === "audio")).toBe(true)
    expect(
      handoff.some((b) => b.type === "resource" && b.resource.mimeType === "application/pdf"),
    ).toBe(true)
  })

  test("buildModelEntries advertises text, image, audio, video, and pdf input capabilities", () => {
    const entries = buildModelEntries(
      [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          family: "gemini-4-neon",
          defaultAcpModelId: "gemini-4-neon-high",
          variants: [],
        },
      ],
      "gen-1",
    )
    expect(entries[0].capabilities.input).toEqual(["text", "image", "audio", "video", "pdf"])
  })

  test("treats ACP JSON-RPC -32602 invalid params (malformed/oversized media) as non-retryable", () => {
    const err = new Error("Invalid prompt: oversized audio (ACP code -32602)")
    ;(err as any).acpCode = -32602
    expect(isAcpInvalidParams(err)).toBe(true)
    expect(isNonRetryableAcpError(err)).toBe(true)
    expect(isNonRetryableAcpError("Invalid prompt: bad base64 (ACP code -32602)")).toBe(true)
    expect(isNonRetryableAcpError(new Error("transient socket hang up"))).toBe(false)
  })
})

describe("AcpProcess wire _meta.antigravity eagerMcpServers & forceAllToolsEager", () => {
  test.skipIf(process.platform === "win32")(
    "merges systemPrompt.append, eagerMcpServers, and forceAllToolsEager on session/new, resume, and fork",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-eager-meta-"))
      const fakeBin = path.join(tmpDir, "fake-agy")
      const logFile = path.join(tmpDir, "requests.jsonl")
      fs.writeFileSync(
        fakeBin,
        `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Fake", version: "1.5.27" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { fork: {}, resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    }) + "\\n");
  } else if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/fork") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sid-" + msg.id },
    }) + "\\n");
  }
});
`,
        { mode: 0o755 },
      )

      const proc = new AcpProcess({ cwd: tmpDir, binaryPath: fakeBin })
      try {
        await proc.initialize()
        expect(supportsAcpHttpMcp(proc.agentCapabilities)).toBe(true)
        expect(proc.supportsAudioPrompt()).toBe(true)
        expect(proc.supportsMultimodalResourcePrompt()).toBe(true)

        await proc.newSession({
          cwd: tmpDir,
          mcpServers: [],
          systemPromptAppend: "Extra catalog",
          eagerMcpServers: ["figma", "figma", "  ", "github"],
          forceAllToolsEager: true,
        })
        await proc.resumeSession({
          sessionId: "sid-2",
          cwd: tmpDir,
          mcpServers: [],
          eagerMcpServers: ["figma"],
        })
        await proc.forkSession({
          sessionId: "sid-2",
          cwd: tmpDir,
          mcpServers: [],
          forceAllToolsEager: true,
        })

        const logged = fs
          .readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))

        const newReq = logged.find((r) => r.method === "session/new")
        expect(newReq.params._meta).toEqual({
          antigravity: {
            systemPrompt: { append: "Extra catalog" },
            eagerMcpServers: ["figma", "github"],
            forceAllToolsEager: true,
          },
        })

        const resumeReq = logged.find((r) => r.method === "session/resume")
        expect(resumeReq.params._meta).toEqual({
          antigravity: {
            eagerMcpServers: ["figma"],
          },
        })

        const forkReq = logged.find((r) => r.method === "session/fork")
        expect(forkReq.params._meta).toEqual({
          antigravity: {
            forceAllToolsEager: true,
          },
        })
      } finally {
        await proc.dispose()
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    },
  )
})

describe("SessionBridgeManager agy 1.5.26 / 1.5.27 integration", () => {
  test("falls back to --process-per-session on legacy agy < 1.5.26 when HTTP MCP is needed and caches fallback", async () => {
    const spawns: Array<{ processPerSession?: boolean; disposed: boolean }> = []
    const sessionCalls: any[] = []
    const ctx = makeFakeCtx()

    const bridge = new SessionBridgeManager(ctx, "/tmp/agy-fallback-test", undefined, {
      createProc: (opts: AcpProcessOptions) => {
        const rec = { processPerSession: opts.processPerSession, disposed: false }
        spawns.push(rec)
        let closed = false
        const fakeProc: any = {
          get isClosed() {
            return closed
          },
          agentVersion: "1.5.25",
          agentCapabilities: opts.processPerSession
            ? { mcpCapabilities: { http: true } }
            : { promptCapabilities: { image: true } },
          supportsSystemPromptAppend: () => false,
          supportsSessionFork: () => false,
          supportsAudioPrompt: () => false,
          supportsMultimodalResourcePrompt: () => false,
          initialize: async () => ({
            agentInfo: { version: "1.5.25" },
            agentCapabilities: fakeProc.agentCapabilities,
          }),
          authenticate: async () => undefined,
          newSession: async (params: any) => {
            sessionCalls.push(params)
            return { sessionId: `legacy-sid-${sessionCalls.length}` }
          },
          setModel: async () => undefined,
          setMode: async () => undefined,
          setConfigOption: async () => undefined,
          prompt: async (_sid: string, _blocks: readonly AcpContentBlock[]): Promise<AcpPromptResult> => {
            opts.onUpdate?.(`legacy-sid-${sessionCalls.length}`, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok" },
            })
            return { stopReason: "end_turn" }
          },
          closeSession: async () => undefined,
          dispose: async () => {
            closed = true
            rec.disposed = true
          },
        }
        return fakeProc
      },
    })

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        headers: { "x-opencode-session-id": "ses-legacy-1" },
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      } as any)
      await readAllParts(stream)

      // First spawn was single-process; detecting agy 1.5.25 without mcpCapabilities.http
      // disposed it and respawned with processPerSession: true.
      expect(spawns.length).toBe(2)
      expect(spawns[0]).toEqual({ processPerSession: undefined, disposed: true })
      expect(spawns[1]).toEqual({ processPerSession: true, disposed: false })

      // A second session reuses the cached fallback immediately without wasting a single-process spawn.
      const { stream: stream2 } = await lm.doStream({
        headers: { "x-opencode-session-id": "ses-legacy-2" },
        prompt: [{ role: "user", content: [{ type: "text", text: "second" }] }],
      } as any)
      await readAllParts(stream2)
      expect(spawns.length).toBe(3)
      expect(spawns[2].processPerSession).toBe(true)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("sends audio/video/PDF blocks on agy 1.5.27, filters eagerMcpServers to mounted servers, and keeps session alive on -32602", async () => {
    const seenSessionParams: any[] = []
    const seenPrompts: Array<readonly AcpContentBlock[]> = []
    let failNextWithInvalidParams = false
    const ctx = makeFakeCtx()

    const bridge = new SessionBridgeManager(ctx, "/tmp/agy-modern-test", undefined, {
      pluginConfig: resolvePluginConfig(
        {
          mcpPassthroughMode: "manual",
          passthroughMcpServers: ["figma"],
          eagerMcpServers: ["figma", "unmounted-server"],
        },
        {},
      ),
      createProc: (opts: AcpProcessOptions) => {
        expect(opts.processPerSession).toBeUndefined()
        let closed = false
        return {
          get isClosed() {
            return closed
          },
          agentVersion: "1.5.27",
          agentCapabilities: {
            mcpCapabilities: { http: true },
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
          },
          supportsSystemPromptAppend: () => false,
          supportsSessionFork: () => false,
          supportsAudioPrompt: () => true,
          supportsMultimodalResourcePrompt: () => true,
          initialize: async () => ({
            agentInfo: { version: "1.5.27" },
            agentCapabilities: {
              mcpCapabilities: { http: true },
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
            },
          }),
          authenticate: async () => undefined,
          newSession: async (params: any) => {
            seenSessionParams.push(params)
            return { sessionId: "modern-sid-1" }
          },
          setModel: async () => undefined,
          setMode: async () => undefined,
          setConfigOption: async () => undefined,
          prompt: async (_sid: string, blocks: readonly AcpContentBlock[]): Promise<AcpPromptResult> => {
            seenPrompts.push(blocks)
            if (failNextWithInvalidParams) {
              failNextWithInvalidParams = false
              const err = new Error("Invalid prompt: media exceeds limit (ACP code -32602)")
              ;(err as any).acpCode = -32602
              throw err
            }
            opts.onUpdate?.("modern-sid-1", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "analyzed" },
            })
            return { stopReason: "end_turn" }
          },
          closeSession: async () => undefined,
          dispose: async () => {
            closed = true
          },
        } as any
      },
    })

    bridge.updateAvailableMcpServers([
      ["figma", { type: "local", command: ["npx", "-y", "figma-mcp"] }],
      ["linear", { type: "local", command: ["npx", "-y", "linear-mcp"] }],
    ])

    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const audioBytes = new Uint8Array(Buffer.from("sample-audio-bytes"))
      const audioB64 = Buffer.from(audioBytes).toString("base64")
      const pdfBytes = new Uint8Array(Buffer.from("%PDF-1.7 sample pdf"))
      const pdfB64 = Buffer.from(pdfBytes).toString("base64")

      const { stream } = await lm.doStream({
        headers: { "x-opencode-session-id": "ses-modern-1" },
        prompt: [
          {
            role: "user",
            content: [
              { type: "text", text: "Check audio and pdf" },
              { type: "file", mediaType: "audio/mpeg", data: audioBytes, filename: "clip.mp3" },
              { type: "file", mediaType: "application/pdf", data: pdfBytes, filename: "doc.pdf" },
            ],
          },
        ],
      } as any)
      await readAllParts(stream)

      // Only mounted eagerMcpServers ("figma") are forwarded; "unmounted-server" is filtered out.
      expect(seenSessionParams[0].eagerMcpServers).toEqual(["figma"])
      expect(seenPrompts[0]).toEqual([
        { type: "text", text: "Check audio and pdf" },
        { type: "audio", data: audioB64, mimeType: "audio/mpeg" },
        {
          type: "resource",
          resource: { uri: "attachment:///doc.pdf", mimeType: "application/pdf", blob: pdfB64 },
        },
      ])

      // Verify -32602 error does not trip circuit breaker or kill the healthy ACP session.
      failNextWithInvalidParams = true
      const { stream: errStream } = await lm.doStream({
        headers: { "x-opencode-session-id": "ses-modern-1" },
        prompt: [{ role: "user", content: [{ type: "text", text: "oversized" }] }],
      } as any)
      const errParts = await readAllParts(errStream)
      expect(errParts.some((p) => p.type === "error")).toBe(true)
      expect(bridge.isCircuitOpenForModel("gemini-4-neon")).toBe(false)
      expect(bridge.getState("ses-modern-1").connected).toBe(true)

      // Verify isolated doGenerate path also forwards multimodal blocks.
      const { stream: genStream } = await lm.doStream({
        headers: {
          "x-opencode-session-id": "ses-modern-1",
          "x-opencode-request-kind": "generate",
        },
        prompt: [
          {
            role: "user",
            content: [
              { type: "file", mediaType: "application/pdf", data: pdfBytes, filename: "summary.pdf" },
            ],
          },
        ],
      } as any)
      await readAllParts(genStream)
      const lastGenPrompt = seenPrompts[seenPrompts.length - 1]
      expect(lastGenPrompt).toEqual([
        {
          type: "resource",
          resource: { uri: "attachment:///summary.pdf", mimeType: "application/pdf", blob: pdfB64 },
        },
      ])

      // Verify updated /agy-mcp status notice mentions lazy loading on agy >= 1.5.26.
      const notice = formatMcpStatusNotice(bridge.getState("ses-modern-1"))
      expect(notice).toContain("1.5.26")
      expect(notice).toContain("ANTIGRAVITY_ACP_EAGER_MCP_SERVERS")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("warmSpare automatically falls back to --process-per-session on legacy agy < 1.5.26", async () => {
    const spawns: Array<{ processPerSession?: boolean; disposed: boolean }> = []
    const ctx = makeFakeCtx("/tmp/agy-warm-legacy-test")

    const bridge = new SessionBridgeManager(ctx, "/tmp/agy-warm-legacy-test", undefined, {
      createProc: (opts: AcpProcessOptions) => {
        const rec = { processPerSession: opts.processPerSession, disposed: false }
        spawns.push(rec)
        let closed = false
        const fakeProc: any = {
          get isClosed() {
            return closed
          },
          agentVersion: "1.5.25",
          agentCapabilities: opts.processPerSession ? { mcpCapabilities: { http: true } } : {},
          initialize: async () => ({
            agentInfo: { version: "1.5.25" },
            agentCapabilities: fakeProc.agentCapabilities,
          }),
          authenticate: async () => undefined,
          newSession: async () => ({ sessionId: "warm-legacy-sid" }),
          setModel: async () => undefined,
          setMode: async () => undefined,
          setConfigOption: async () => undefined,
          closeSession: async () => undefined,
          dispose: async () => {
            closed = true
            rec.disposed = true
          },
        }
        return fakeProc
      },
    })

    try {
      await bridge.warmSession("")
      // Wait for background warmSpare promise to settle.
      for (let i = 0; i < 40 && spawns.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(spawns.length).toBe(2)
      expect(spawns[0]).toEqual({ processPerSession: undefined, disposed: true })
      expect(spawns[1]).toEqual({ processPerSession: true, disposed: false })
    } finally {
      await bridge.disposeAll()
    }
  })
})
