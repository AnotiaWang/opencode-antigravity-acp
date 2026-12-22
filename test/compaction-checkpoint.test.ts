import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import {
  buildLocalCompactionSummary,
  buildThinAcpPromptBlocks,
  extractCompactionCheckpointFingerprints,
  hashCompactionSummary,
  isCompactionCheckpointOnlyPrompt,
  isNonRetryableAcpError,
} from "../src/history-sanitizer.js"

type UserMessage = Extract<LanguageModelV3Prompt[number], { role: "user" }>

function user(text: string): UserMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function checkpoint(recent: string, afterRecent = ""): string {
  return [
    "<conversation-checkpoint>",
    "The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.",
    "<summary>Old summary</summary>",
    "<recent-context>",
    recent,
    "</recent-context>",
    afterRecent,
    "</conversation-checkpoint>",
  ].join("\n")
}

function liveBlocks(...messages: UserMessage[]) {
  return buildThinAcpPromptBlocks(messages, { stripCompactionCheckpoint: true })
}

describe("live ACP checkpoint stripping", () => {
  test.each([
    "[Assistant tool call]: read({})",
    "[Assistant tool call]: read({})\n[Tool result]: content",
    "[Tool error]: file missing",
    "[Shell]: pwd\n/workspace",
    "[Assistant]:",
  ])("does not replay a user turn that ended with %s", (historyEnd) => {
    expect(liveBlocks(user(checkpoint(`[User]: Old request\n${historyEnd}`)))).toEqual([
      { type: "text", text: "Continue." },
    ])
  })

  test("only forwards user content after tool output and skips system entries", () => {
    const recent = [
      "[User]: Old request",
      "[Assistant tool call]: read({})",
      "[Tool result]: Output follows",
      "[Attached image/png]",
      "[System]: Background instruction",
      "[User]: New request",
      "[Attached image/png: screenshot.png]",
    ].join("\n")
    expect(liveBlocks(user(checkpoint(recent)))).toEqual([
      { type: "text", text: "New request\n[Attached image/png: screenshot.png]" },
    ])
    expect(isCompactionCheckpointOnlyPrompt([user(checkpoint(recent))])).toBe(false)
  })

  test("keeps a skill activation after the last tool without replaying its result", () => {
    const recent = [
      "[User]: Old request",
      "[Tool result]: Output follows",
      "[Attached image/png: tool-output.png]",
      "[Skill activated: repo-guide]",
      "Use the workspace guide.",
    ].join("\n")
    expect(liveBlocks(user(checkpoint(recent)))).toEqual([
      { type: "text", text: "[Skill activated: repo-guide]\nUse the workspace guide." },
    ])
  })

  test("does not replay unlabelled historical context as user input", () => {
    expect(liveBlocks(user(checkpoint("Untyped historical record")))).toEqual([
      { type: "text", text: "Continue." },
    ])
  })

  test.each([
    `Please explain this example:\n${checkpoint("[User]: Example text")}`,
    "<conversation-checkpoint><recent-context>[User]: Example</recent-context></conversation-checkpoint>",
    "<conversation-checkpoint><summary>Broken summary</conversation-checkpoint>",
    "<conversation-checkpoint><summary>Summary</summary><recent-context>[User]: Example</conversation-checkpoint>",
    "<conversation-checkpoint><summary>Summary</summary>",
  ])("preserves text that is not a complete checkpoint: %s", (text) => {
    expect(liveBlocks(user(text))).toEqual([{ type: "text", text }])
  })

  test("keeps a recent user entry that ends with a literal recent-context tag", () => {
    const text = "Please explain <recent-context>"
    expect(liveBlocks(user(checkpoint(`[Assistant]: Prior reply\n[User]: ${text}`)))).toEqual([
      { type: "text", text },
    ])
  })

  test("a literal recent-context opening after the real close cannot hide the user entry", () => {
    const raw = checkpoint("[Assistant]: Prior reply\n[User]: Keep this", "Literal: <recent-context>")
    expect(liveBlocks(user(raw))).toEqual([{ type: "text", text: "Keep this" }])
  })

  test("does not forward subagent or background-work lists inside the checkpoint", () => {
    const lists = [
      "<subagents>Historical child mentioned <recent-context></subagents>",
      "<background-work>Historical job</background-work>",
    ].join("\n")
    const raw = checkpoint("[Assistant]: Prior reply", lists)
    expect(liveBlocks(user(raw))).toEqual([{ type: "text", text: "Continue." }])

    const text = "Now explain <recent-context>"
    expect(liveBlocks(user(`${raw}\n${text}`))).toEqual([{ type: "text", text }])

    const withoutRecent = `<conversation-checkpoint><summary>Old summary</summary>${lists}</conversation-checkpoint>`
    expect(liveBlocks(user(withoutRecent))).toEqual([{ type: "text", text: "Continue." }])
  })

  test.each(["next message", "same message"])("forwards only an image in the %s", (placement) => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII="
    const image = { type: "file" as const, data: `data:image/png;base64,${data}`, mediaType: "image/png" }
    const message = user(checkpoint("[User]: Old request"))
    const blocks = placement === "next message"
      ? liveBlocks(message, { role: "user", content: [image] })
      : liveBlocks({ role: "user", content: [...message.content, image] })
    expect(blocks).toEqual([{ type: "image", data, mimeType: "image/png" }])
  })
})

describe("local compaction checkpoint recovery", () => {
  test("keeps a checkpoint example in ordinary user text", () => {
    const text = `Explain this example:\n${checkpoint("[User]: Example text")}`
    expect(buildLocalCompactionSummary([user(text)])).toContain(`[User]\n${text}`)
  })

  test.each(["complete", "truncated"])("flattens a %s nested checkpoint while retaining recent turns", (shape) => {
    const inner = shape === "complete"
      ? "<conversation-checkpoint><summary>Inner history</summary></conversation-checkpoint>"
      : "<conversation-checkpoint><summary>Inner history"
    const raw = [
      "<conversation-checkpoint>",
      `<summary>[User]\n${inner}</summary>`,
      "<recent-context>[Assistant]: Recent reply</recent-context>",
      "</conversation-checkpoint>",
    ].join("\n")
    const summary = buildLocalCompactionSummary([user(raw), user("Latest request")])
    expect(summary).toContain("Inner history")
    expect(summary).toContain("[Assistant]\nRecent reply")
    expect(summary).toContain("Latest request")
    expect(summary).not.toContain("<conversation-checkpoint>")
    expect(summary).not.toContain("<summary>")
  })
})

describe("non-retryable ACP Error metadata", () => {
  test.each([
    { statusCode: 429 },
    { code: "ENOENT" },
    { data: { message: "RESOURCE_EXHAUSTED" } },
  ])("reads %o on an Error with a generic message", (metadata) => {
    expect(isNonRetryableAcpError(Object.assign(new Error("Request failed"), metadata))).toBe(true)
  })

  test("does not block retry for a plain transient Error", () => {
    expect(isNonRetryableAcpError(new Error("transient socket reset"))).toBe(false)
  })
})

describe("extractCompactionCheckpointFingerprints", () => {
  test("returns empty array for prompts without a compaction checkpoint", () => {
    expect(extractCompactionCheckpointFingerprints([user("Hello"), user("Next turn")])).toEqual([])
  })

  test("stays stable across turns with identical summary even when recent-context, lists, or trailing text change", () => {
    const turn1 = [
      user(checkpoint("[User]: Turn A", "<subagents>child-1</subagents>") + "\nFollow-up 1"),
    ]
    const turn2 = [
      user(checkpoint("[User]: Turn A\n[Assistant]: Reply A\n[User]: Turn B", "<background-work>job-2</background-work>")),
      user("Follow-up 2"),
    ]
    const fp1 = extractCompactionCheckpointFingerprints(turn1)
    const fp2 = extractCompactionCheckpointFingerprints(turn2)
    expect(fp1).toEqual([hashCompactionSummary("Old summary")])
    expect(fp2).toEqual(fp1)
  })

  test("changes when a new compaction summary is committed and matches legacy summary markers", () => {
    const fpA = extractCompactionCheckpointFingerprints([
      user("<conversation-checkpoint><summary>Summary A</summary></conversation-checkpoint>"),
    ])
    const fpB = extractCompactionCheckpointFingerprints([
      user("<conversation-checkpoint><summary>Summary B</summary></conversation-checkpoint>"),
    ])
    const fpLegacy = extractCompactionCheckpointFingerprints([
      user("[Prior conversation summary]\nSummary A"),
    ])
    expect(fpA).toEqual([hashCompactionSummary("Summary A")])
    expect(fpB).toEqual([hashCompactionSummary("Summary B")])
    expect(fpLegacy).toEqual(fpA)
    expect(fpA).not.toEqual(fpB)
  })
})

describe("post-compaction tool-tail thin prompt guard (Plan B)", () => {
  const toolCallAssistant = {
    role: "assistant" as const,
    content: [{ type: "tool-call" as const, toolCallId: "call_1", toolName: "execute", input: {} }],
  }
  const toolResultMsg = {
    role: "tool" as const,
    content: [
      {
        type: "tool-result" as const,
        toolCallId: "call_1",
        toolName: "execute",
        output: { type: "text" as const, value: "ok" },
      },
    ],
  }
  const mediaCarrier: UserMessage = {
    role: "user",
    content: [
      { type: "text", text: "Attached media from tool result:" },
      { type: "file", mediaType: "image/png", data: "iVBORw0KGgo=" },
    ],
  }
  const systemUpdate: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "<system-update>\nContext updated.\n</system-update>" }],
  }

  test("returns Continue. instead of replaying stale user turn when kept history ends with assistant/tool", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        user(checkpoint("[User]: Old task")),
        user("Old task"),
        toolCallAssistant,
        toolResultMsg,
      ],
      { stripCompactionCheckpoint: true },
    )
    expect(blocks).toEqual([{ type: "text", text: "Continue." }])
  })

  test("skips trailing synthetic tool-result media carrier and system updates without replaying image", () => {
    const blocksMediaOnly = buildThinAcpPromptBlocks(
      [
        user(checkpoint("[User]: Old task")),
        toolCallAssistant,
        toolResultMsg,
        mediaCarrier,
      ],
      { stripCompactionCheckpoint: true },
    )
    expect(blocksMediaOnly).toEqual([{ type: "text", text: "Continue." }])

    const blocksMediaAndSys = buildThinAcpPromptBlocks(
      [
        user(checkpoint("[User]: Old task")),
        toolCallAssistant,
        toolResultMsg,
        mediaCarrier,
        systemUpdate,
      ],
      { stripCompactionCheckpoint: true },
    )
    expect(blocksMediaAndSys).toEqual([{ type: "text", text: "Continue." }])

    // Even without stripCompactionCheckpoint, a standalone media carrier must not be re-sent as human input
    const blocksFresh = buildThinAcpPromptBlocks(
      [toolCallAssistant, toolResultMsg, mediaCarrier],
      { stripCompactionCheckpoint: false },
    )
    expect(blocksFresh).toEqual([{ type: "text", text: "Continue." }])
  })

  test("preserves genuine trailing human steer after tool-result media carrier", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        user(checkpoint("[User]: Old task")),
        toolCallAssistant,
        toolResultMsg,
        mediaCarrier,
        user("Now inspect the screenshot"),
      ],
      { stripCompactionCheckpoint: true },
    )
    expect(blocks).toEqual([{ type: "text", text: "Now inspect the screenshot" }])
  })
})
