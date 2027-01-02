import { pathToFileURL } from "node:url"
import type { SessionMessage } from "@opencode/schema/session-message"
import type {
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import { isAcpInvalidParams, isAcpSessionNotFound, type AcpContentBlock } from "./acp-client.js"
import type { McpToolResultContentBlock } from "./mcp-relay.js"

export const ACP_PROVIDER_ID = "antigravity-acp"
/** Metadata source for synthetic /agy-* notices stripped from model history. */
export const ACP_NOTICE_METADATA_SOURCE = "antigravity-acp-notice"

/**
 * Exact text markers OpenCode's AI SDK adapter emits when lifting `image/*` or
 * `application/pdf` attachments out of a `role: "tool"` result into a synthetic
 * trailing `role: "user"` message.
 */
export const OPENCODE_TOOL_MEDIA_USER_PREFIX = "Attached media from tool result:"
export const OPENCODE_TOOL_MEDIA_PLACEHOLDER = "Media attached in the following user message."

export const UNSAFE_INTERNAL_SIGNATURE = /\bsession_move\b|tools\.opencode\./i

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|(?:Individual|Third[- ]party) quota reached|5-hour usage limit|\busage limit reached\b|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i

export const TRANSIENT_NOT_FOUND_404_PATTERN =
  /NOT_FOUND\s*\(code\s*404\):\s*Requested entity was not found/i

export const TRAJECTORY_DESYNC_ERROR_PATTERN =
  /agent executor error:.*expected (?:pending )?tool step at index \d+/i

/**
 * `agy acp` emits synthetic upstream/executor error notices into
 * `agent_message_chunk` as standalone column-0 `\n⚠ %s\n` lines (or, in older
 * builds/fixtures, a standalone `API error (attempt N): ...` chunk). Normal LLM
 * prose/code/tables often discuss `(code 403)`, `PERMISSION_DENIED`,
 * `RESOURCE_EXHAUSTED`, etc., so streaming chunks must NOT be matched with an
 * unanchored substring regex.
 */
const AGY_WARNING_LINE_RE = /^⚠\uFE0F?\s+(.+)$/
const AGY_BARE_API_ERROR_PREFIX_RE = /^API error \(attempt \d+\):/i
const CODE_FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const MAX_TRACKED_LINE_PREFIX = 64

export interface StreamTextState {
  midLine: boolean
  inCodeFence: boolean
  fenceChar: string
  fenceLen: number
  linePrefix: string
}

export function createStreamTextState(): StreamTextState {
  return {
    midLine: false,
    inCodeFence: false,
    fenceChar: "",
    fenceLen: 0,
    linePrefix: "",
  }
}

function updateFenceForLine(
  line: string,
  state: { inCodeFence: boolean; fenceChar: string; fenceLen: number },
): boolean {
  const match = CODE_FENCE_LINE_RE.exec(line)
  if (!match) return false
  const marker = match[1]
  if (!state.inCodeFence) {
    // CommonMark: backtick fence info strings cannot contain backticks.
    if (marker[0] === "`" && line.slice(match[0].length).includes("`")) {
      return false
    }
    state.inCodeFence = true
    state.fenceChar = marker[0]
    state.fenceLen = marker.length
    return true
  }
  if (
    (!state.fenceChar || (marker[0] === state.fenceChar && marker.length >= state.fenceLen)) &&
    /^\s*$/.test(line.slice(match[0].length))
  ) {
    state.inCodeFence = false
    state.fenceChar = ""
    state.fenceLen = 0
    return true
  }
  return false
}

export function advanceStreamTextState(state: StreamTextState, text: string): void {
  if (!text) return
  const parts = text.split(/\r?\n/)
  if (parts.length === 1) {
    if (state.linePrefix.length < MAX_TRACKED_LINE_PREFIX) {
      state.linePrefix = (state.linePrefix + parts[0]).slice(0, MAX_TRACKED_LINE_PREFIX)
    }
    state.midLine = true
    return
  }

  const firstCompleted = state.midLine ? state.linePrefix + parts[0] : parts[0]
  updateFenceForLine(firstCompleted, state)

  for (let i = 1; i < parts.length - 1; i++) {
    updateFenceForLine(parts[i], state)
  }

  const tail = parts[parts.length - 1]
  if (tail.length === 0) {
    state.midLine = false
    state.linePrefix = ""
  } else {
    state.midLine = true
    state.linePrefix = tail.slice(0, MAX_TRACKED_LINE_PREFIX)
  }
}

function findAgyWarningLine(
  text: string,
  pattern: RegExp,
  ctx?: Readonly<StreamTextState>,
): string | undefined {
  if (!text) return undefined
  const lines = text.split(/\r?\n/)
  const wasInFenceBeforeChunk = Boolean(ctx?.inCodeFence)
  const fenceState = {
    inCodeFence: wasInFenceBeforeChunk,
    fenceChar: ctx?.fenceChar ?? "",
    fenceLen: ctx?.fenceLen ?? 0,
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const isMidLine = i === 0 && Boolean(ctx?.midLine)
    const effectiveLine = isMidLine ? (ctx?.linePrefix ?? "") + rawLine : rawLine

    // Only treat the last segment as a completed fence line when followed by a newline,
    // or when checking standalone non-midLine lines.
    const isCompletedLine = i < lines.length - 1 || !isMidLine
    if (isCompletedLine && updateFenceForLine(effectiveLine, fenceState)) {
      continue
    }

    if (isMidLine) continue

    // Inside an unclosed code fence, only accept `agy`'s exact leading-newline
    // synthetic injection (`\n⚠ ...` where the chunk starts with a newline
    // immediately before `⚠ ` and carries no subsequent fence line). Normal code
    // lines streamed after an opening fence (`"```\n"` then `"⚠ ...\n"`) are
    // ignored.
    const isLeadingNewlineAgyNotice =
      wasInFenceBeforeChunk &&
      i === 1 &&
      lines[0] === "" &&
      lines.slice(i + 1).every((l) => !CODE_FENCE_LINE_RE.test(l))
    if (fenceState.inCodeFence && !isLeadingNewlineAgyNotice) continue

    const warnMatch = AGY_WARNING_LINE_RE.exec(rawLine)
    if (warnMatch && pattern.test(warnMatch[1])) {
      return rawLine.trim()
    }
  }
  return undefined
}

/**
 * Extracts an `agy`-injected upstream API/quota error notice from a streaming
 * `agent_message_chunk` (or stored assistant message) while ignoring normal
 * LLM prose, code blocks, tables, or inline quotes that merely mention error
 * codes such as `(code 403)` or `PERMISSION_DENIED`.
 */
export function extractUpstreamApiErrorChunk(
  text: string,
  ctx?: Readonly<StreamTextState>,
): string | undefined {
  const warnLine = findAgyWarningLine(text, API_ERROR_ABORT_PATTERN, ctx)
  if (warnLine) return warnLine

  // Compatibility for standalone `API error (attempt N): ...` notices without
  // a `⚠` prefix (older `agy` builds or test fixtures).
  const startsMidLine = Boolean(ctx?.midLine) && !/^\r?\n/.test(text)
  if (ctx?.inCodeFence || startsMidLine) return undefined
  const trimmed = text.trim()
  if (
    trimmed.length > 0 &&
    !trimmed.includes("```") &&
    !trimmed.includes("\n\n") &&
    AGY_BARE_API_ERROR_PREFIX_RE.test(trimmed) &&
    API_ERROR_ABORT_PATTERN.test(trimmed)
  ) {
    return trimmed
  }
  return undefined
}

const AGY_BARE_NOT_FOUND_404_RE =
  /^NOT_FOUND\s*\(code\s*404\):\s*Requested entity was not found\.?$/i
const AGY_BARE_TRAJECTORY_DESYNC_RE =
  /^agent executor error:.*expected (?:pending )?tool step at index \d+/i

/**
 * Detects an `agy`-injected transient `NOT_FOUND (code 404)` warning chunk
 * without matching model prose/code discussing 404 errors.
 */
export function isTransientNotFound404Chunk(
  text: string,
  ctx?: Readonly<StreamTextState>,
): boolean {
  if (findAgyWarningLine(text, TRANSIENT_NOT_FOUND_404_PATTERN, ctx)) return true
  const startsMidLine = Boolean(ctx?.midLine) && !/^\r?\n/.test(text)
  if (ctx?.inCodeFence || startsMidLine) return false
  return AGY_BARE_NOT_FOUND_404_RE.test(text.trim())
}

/**
 * Extracts an `agy`-injected trajectory desync warning chunk without matching
 * model prose/code discussing executor errors.
 */
export function extractTrajectoryDesyncChunk(
  text: string,
  ctx?: Readonly<StreamTextState>,
): string | undefined {
  const warnLine = findAgyWarningLine(text, TRAJECTORY_DESYNC_ERROR_PATTERN, ctx)
  if (warnLine) return warnLine
  const startsMidLine = Boolean(ctx?.midLine) && !/^\r?\n/.test(text)
  if (ctx?.inCodeFence || startsMidLine) return undefined
  const trimmed = text.trim()
  if (
    trimmed.length > 0 &&
    !trimmed.includes("```") &&
    !trimmed.includes("\n\n") &&
    AGY_BARE_TRAJECTORY_DESYNC_RE.test(trimmed)
  ) {
    return trimmed
  }
  return undefined
}

function truncateText(text: string, maxLen = 6000): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen)}\n... [truncated ${text.length - maxLen} chars]`
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  if (typeof value === "string") return truncateText(value, maxLen)
  try {
    return truncateText(JSON.stringify(value), maxLen)
  } catch {
    return truncateText(String(value), maxLen)
  }
}

function summarizeToolResultValue(result: any): string {
  if (!result || typeof result !== "object") return stringifyCompact(result)
  if (result.type === "content" && Array.isArray(result.value)) {
    return result.value
      .map((item: any) =>
        item?.type === "text"
          ? String(item.text ?? "")
          : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`,
      )
      .join("\n")
  }
  if ("value" in result) return stringifyCompact(result.value, 6000)
  return stringifyCompact(result, 6000)
}

function sanitizeMessageParts(
  messages: any[],
  mapPart: (msg: any, part: any) => { readonly replacement?: any } | undefined,
  emptyContentFallback: (msg: any) => any[] | undefined,
): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue

    let changed = false
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part)
        continue
      }

      if (part.type === "compaction") {
        changed = true
        nextContent.push({
          type: "text",
          text: part.text
            ? `[Prior conversation summary]\n${String(part.text)}`
            : "[Prior conversation checkpoint]",
        })
        continue
      }

      if (part.type === "effort") {
        changed = true
        continue
      }

      const mapped = mapPart(msg, part)
      if (mapped !== undefined) {
        changed = true
        if (mapped.replacement !== undefined) {
          nextContent.push(mapped.replacement)
        }
        continue
      }

      nextContent.push(part)
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      const fallback = merged.length === 0 ? emptyContentFallback(msg) : undefined
      messages[i] = { ...msg, content: fallback ?? merged }
    }
  }
}

/**
 * Rewrites Antigravity providerExecuted (hosted) tool calls/results into plain text blocks
 * when a non-Antigravity model runs next, preventing Anthropic/OpenAI protocol serializers
 * from rejecting unfamiliar server-executed tool names.
 */
export function sanitizeForNonAcpModel(messages: any[]): void {
  sanitizeMessageParts(
    messages,
    (msg, part) => {
      if (msg.role !== "assistant") return undefined
      const toolName = String(part.name ?? part.toolName ?? "")
      const isAcpHosted =
        (part.type === "tool-call" || part.type === "tool-result") &&
        part.providerExecuted === true &&
        (Boolean(part.providerMetadata?.[ACP_PROVIDER_ID]) ||
          part.providerOptions?.[ACP_PROVIDER_ID]?.acp === true ||
          toolName.startsWith("acp_"))
      if (!isAcpHosted) return undefined
      return {
        replacement: {
          type: "text",
          text:
            part.type === "tool-call"
              ? `[Antigravity tool call \`${toolName}\`: ${stringifyCompact(part.input, 1200)}]`
              : `[Antigravity tool \`${toolName}\` result: ${summarizeToolResultValue(part.result)}]`,
        },
      }
    },
    (msg) => [{
      type: "text",
      text: msg.role === "assistant" ? "[Antigravity turn completed]" : "[Checkpoint]",
    }],
  )
}

/**
 * Rewrites native compaction parts, effort parts, and provider media refs before
 * OpenCode's AI SDK adapter serializes history into LanguageModelV3Prompt.
 */
export function sanitizeForAcpModel(messages: any[]): void {
  sanitizeMessageParts(
    messages,
    (_msg, part) => {
      if (part.type !== "media" || part.media?.source?.type !== "ref") return undefined
      return {
        replacement: {
          type: "text",
          text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]`,
        },
      }
    },
    (msg) => (msg.role === "assistant" ? [{ type: "text", text: "[Prior assistant step]" }] : undefined),
  )
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = []
  for (const part of parts) {
    const prev = out[out.length - 1]
    if (
      part?.type === "text" &&
      prev?.type === "text" &&
      !part.providerMetadata &&
      !prev.providerMetadata
    ) {
      out[out.length - 1] = {
        ...prev,
        text: `${prev.text}\n${part.text}`,
      }
    } else {
      out.push(part)
    }
  }
  return out
}

export interface ExtractedToolResult {
  readonly text: string
  readonly content: ReadonlyArray<McpToolResultContentBlock>
  readonly isError: boolean
  /** The SDK result includes any lifted media that survived the final request hooks. */
  readonly mediaResolved?: boolean
}

/**
 * Detects the synthetic `role: "user"` message that OpenCode's AI SDK bridge
 * appends immediately after a contiguous `role: "tool"` block whenever a tool
 * result contained `image/*` or `application/pdf` attachments:
 * `{ role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, ...files] }`.
 */
export function isSyntheticToolResultMediaMessage(
  msg: LanguageModelV3Prompt[number] | undefined,
): boolean {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length < 2) {
    return false
  }
  const first = msg.content[0]
  if (!first || first.type !== "text" || first.text !== OPENCODE_TOOL_MEDIA_USER_PREFIX) {
    return false
  }
  for (let i = 1; i < msg.content.length; i++) {
    if (msg.content[i]?.type !== "file") return false
  }
  return true
}

function extractMediaBlocksFromSyntheticUserMessage(
  msg: LanguageModelV3Prompt[number],
): McpToolResultContentBlock[] {
  if (msg.role !== "user" || !Array.isArray(msg.content)) return []
  const out: McpToolResultContentBlock[] = []
  for (let i = 1; i < msg.content.length; i++) {
    const part = msg.content[i]
    if (!part || part.type !== "file") continue
    const b64 = fileDataToBase64(part.data)
    if (part.mediaType.startsWith("image/") && b64) {
      out.push({ type: "image", data: b64, mimeType: part.mediaType })
    } else {
      out.push({
        type: "text",
        text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`,
      })
    }
  }
  return out
}

function summarizeMcpContentBlocksText(blocks: readonly McpToolResultContentBlock[]): string {
  return blocks
    .map((block) =>
      block.type === "text" ? block.text : `[Attachment ${block.mimeType}]`,
    )
    .join("\n")
}

/** Final AI SDK carrier index -> originating call ID for each lifted file, in file order. */
export type ToolMediaOrigins = ReadonlyMap<number, readonly (string | undefined)[]>

/** A text-only tool output cannot have produced an SDK media carrier. */
export function mediaCandidates(prompt: LanguageModelV3Prompt, index: number): string[] {
  let start = index
  while (start && prompt[start - 1].role === "tool") start--
  const eligible: string[] = []
  for (let i = start; i < index; i++) {
    const msg = prompt[i]
    if (msg.role !== "tool") continue
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      const { output } = part
      if (output.type === "content" || (output.type === "text" && output.value === OPENCODE_TOOL_MEDIA_PLACEHOLDER)) {
        eligible.push(part.toolCallId)
      }
    }
  }
  return eligible
}

export function extractToolResultsFromPrompt(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
  media?: ToolMediaOrigins,
): Map<string, ExtractedToolResult> {
  const results = new Map<string, ExtractedToolResult>()
  const owners = new Map<string, number>()
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg.role !== "tool" && msg.role !== "assistant") continue
    for (let partIdx = 0; partIdx < msg.content.length; partIdx++) {
      const part = msg.content[partIdx]
      if (part.type !== "tool-result") continue
      if (!expectedCallIds.has(part.toolCallId) || results.has(part.toolCallId)) continue
      const result = formatToolResultOutput(part.output)
      results.set(part.toolCallId, media ? { ...result, mediaResolved: true } : result)
      if (msg.role === "tool") owners.set(part.toolCallId, i)
    }
    if (results.size >= expectedCallIds.size) break
  }

  if (!owners.size) return results
  for (let i = 1; i < prompt.length; i++) {
    if (prompt[i - 1].role !== "tool" || !isSyntheticToolResultMediaMessage(prompt[i])) continue
    if (media && !media.has(i)) continue // a real user can paste the very same prefix
    let start = i - 1
    while (start > 0 && prompt[start - 1].role === "tool") start--
    const blocks = extractMediaBlocksFromSyntheticUserMessage(prompt[i])
    // With no hook, only a structured content result or an explicit placeholder
    // can own lifted media. Include siblings outside expectedCallIds when deciding.
    const eligible = mediaCandidates(prompt, i)
    let origins = media?.get(i)
    if (!origins && eligible.length === 1) origins = blocks.map(() => eligible[0])
    if (!origins && eligible.length === blocks.length && eligible.every(id => results.get(id)?.text === OPENCODE_TOOL_MEDIA_PLACEHOLDER)) {
      origins = eligible
    }
    origins ??= []
    for (const id of new Set(eligible)) {
      if (!id || !owners.has(id) || owners.get(id)! < start || owners.get(id)! >= i) continue
      const result = results.get(id)!
      const extra = blocks.filter((_, index) => origins[index] === id)
      const placeholder = result.text === OPENCODE_TOOL_MEDIA_PLACEHOLDER
      if (!extra.length && !placeholder) continue
      const content = placeholder ? extra : [...result.content, ...extra]
      if (!content.length) content.push({ type: "text", text: "Tool media could not be attributed to this call." })
      results.set(id, { ...result, content, text: summarizeMcpContentBlocksText(content) })
    }
  }

  return results
}

const SYNTHETIC_SYSTEM_UPDATE_RE =
  /^(?:<system-update>(?:(?!<\/system-update>)[\s\S])*<\/system-update>\s*)+$/

/**
 * Returns true when `msg` is a `role: "user"` message containing ONLY
 * OpenCode-serialized `<system-update>...</system-update>` text blocks and no
 * human text or attachments. Used as defense-in-depth so a mid-turn system
 * notice can never be mistaken for a human steer message.
 */
export function isSyntheticSystemUpdateMessage(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length === 0) {
    return false
  }
  let sawBlock = false
  for (const part of msg.content) {
    if (part.type !== "text") return false
    const trimmed = part.text.trim()
    if (!trimmed) continue
    if (!SYNTHETIC_SYSTEM_UPDATE_RE.test(trimmed)) return false
    sawBlock = true
  }
  return sawBlock
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): ExtractedToolResult {
  switch (output.type) {
    case "text":
      return { text: output.value, content: [{ type: "text", text: output.value }], isError: false }
    case "json": {
      const text = JSON.stringify(output.value)
      return { text, content: [{ type: "text", text }], isError: false }
    }
    case "error-text":
      return { text: output.value, content: [{ type: "text", text: output.value }], isError: true }
    case "error-json": {
      const text = JSON.stringify(output.value)
      return { text, content: [{ type: "text", text }], isError: true }
    }
    case "execution-denied": {
      const text = output.reason
        ? `Tool execution denied: ${output.reason}`
        : "Tool execution denied"
      return { text, content: [{ type: "text", text }], isError: true }
    }
    case "content": {
      const blocks: McpToolResultContentBlock[] = []
      for (const c of output.value) {
        if (c.type === "text") {
          blocks.push({ type: "text", text: c.text })
        } else if (c.type === "image-data" || c.type === "file-data") {
          const b64 = fileDataToBase64(c.data)
          if (c.mediaType.startsWith("image/") && b64) {
            blocks.push({ type: "image", data: b64, mimeType: c.mediaType })
          } else {
            const fname = "filename" in c ? c.filename : undefined
            blocks.push({
              type: "text",
              text: `[Attachment ${c.mediaType}${fname ? `: ${fname}` : ""}]`,
            })
          }
        } else if (c.type === "file-url" || c.type === "image-url") {
          blocks.push({ type: "text", text: `[Attachment URL: ${c.url}]` })
        } else {
          blocks.push({ type: "text", text: "[Attachment]" })
        }
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" })
      }
      return {
        text: summarizeMcpContentBlocksText(blocks),
        content: blocks,
        isError: false,
      }
    }
    default: {
      const text = stringifyCompact(output)
      return { text, content: [{ type: "text", text }], isError: false }
    }
  }
}

function hasAcpMarker(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "assistant") return false
  const hasMarkerOn = (holder: any): boolean => {
    if (!holder || typeof holder !== "object") return false
    if (holder.providerOptions && ACP_PROVIDER_ID in holder.providerOptions) return true
    if (holder.providerMetadata && ACP_PROVIDER_ID in holder.providerMetadata) return true
    if (holder.native && typeof holder.native === "object") {
      if (ACP_PROVIDER_ID in holder.native || holder.native.acp === true) return true
    }
    return false
  }
  if (hasMarkerOn(msg)) return true
  return Array.isArray(msg.content) && msg.content.some((part) => hasMarkerOn(part))
}

function fileDataToBase64(data: Uint8Array | string | URL): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64")
  }
  if (typeof data === "string") {
    // data: URIs carry inline base64 after the marker. The wrapper regex alone
    // is not trusted: the captured payload must itself be valid non-empty
    // base64 (no whitespace, padded length, base64 alphabet only).
    if (data.startsWith("data:")) {
      const match = /^data:[^;]+;base64,(.*)$/s.exec(data)
      if (!match) return undefined
      const payload = match[1]
      if (!payload || payload.length === 0) return undefined
      if (/\s/.test(payload)) return undefined
      if (payload.length % 4 !== 0) return undefined
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined
      return payload
    }
    // Raw inline base64 is also accepted (no URL/path/whitespace, valid
    // alphabet, padded length). Anything else — URLs, filesystem paths,
    // plain strings, refs — falls back to an "[Attached file]" placeholder
    // and is never sent as image bytes.
    if (isInlineBase64(data)) return data
    return undefined
  }
  return undefined
}

/**
 * Conservative inline-base64 test: standard alphabet only, padded length, a
 * minimum size so short ids/tokens never masquerade as images, and no URL,
 * scheme, or whitespace markers anywhere in the string.
 *
 * Real base64-encoded JPEGs start with `/9j/` — a leading `/` alone must NOT
 * reject them. Only known filesystem path prefixes (`/tmp/`, `/var/`,
 * `/home/`, `/Users/`, `/etc/`, `/usr/`, `/opt/`, `./`, `../`, `~/`) plus
 * backslashes still reject; everything else starting with `/` that matches
 * the base64 alphabet is accepted as inline image bytes.
 */
const KNOWN_PATH_PREFIXES = [
  "/tmp/",
  "/var/",
  "/home/",
  "/Users/",
  "/etc/",
  "/usr/",
  "/opt/",
  "./",
  "../",
  "~/",
] as const

function isInlineBase64(data: string): boolean {
  if (data.length < 32 || data.length % 4 !== 0) return false
  if (/\s/.test(data)) return false
  if (data.includes("://")) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) return false
  if (data.includes("\\")) return false
  for (const prefix of KNOWN_PATH_PREFIXES) {
    if (data.startsWith(prefix)) return false
  }
  // Unix-path-shaped strings like `/workspace/assets/screenshots/abcdef` use
  // only path-safe chars and slashes but are not image bytes. A leading `/`
  // with 2+ path-like segments (`[A-Za-z0-9_.-]+`) and no base64-only markers
  // (`=` padding or `+`) is rejected — except real JPEG base64, which starts
  // with `/9j/` and must keep working.
  if (data.startsWith("/") && !data.startsWith("/9j/")) {
    const rest = data.slice(1)
    if (rest.includes("/")) {
      const segments = data.split("/").filter(Boolean)
      if (
        segments.length >= 2 &&
        segments.every((seg) => /^[A-Za-z0-9_.\-]+$/.test(seg)) &&
        !/[+=]/.test(data)
      ) {
        return false
      }
    }
  }
  return /^[A-Za-z0-9+/]*={0,2}$/.test(data)
}

function trailingInputStart(messages: LanguageModelV3Prompt, activeUserCount?: number): number {
  const start = messages.findLastIndex(m => m.role !== "user") + 1
  if (activeUserCount !== undefined) return Math.max(start, messages.length - activeUserCount)
  return isSyntheticToolResultMediaMessage(messages[start]) && mediaCandidates(messages, start).length ? start + 1 : start
}

export interface AcpPromptMediaCapabilities {
  /** Whether the ACP server accepts inline `audio` blocks (`agy >= 1.5.27`). */
  readonly audio?: boolean
  /** Whether the ACP server accepts embedded `video/*` resource blobs (`agy >= 1.5.27`). */
  readonly video?: boolean
  /** Whether the ACP server accepts embedded `application/pdf` resource blobs (`agy >= 1.5.27`). */
  readonly pdf?: boolean
}

function normalizeBaseMimeType(raw: string): string {
  return raw.split(";")[0].trim().toLowerCase()
}

function defaultAttachmentFilename(baseMime: string): string {
  if (baseMime === "application/pdf") return "document.pdf"
  if (baseMime.startsWith("video/")) {
    const ext = baseMime.slice("video/".length).replace(/[^a-z0-9]/g, "")
    return ext ? `video.${ext}` : "video.mp4"
  }
  if (baseMime.startsWith("audio/")) {
    const ext = baseMime.slice("audio/".length).replace(/[^a-z0-9]/g, "")
    return ext ? `audio.${ext}` : "audio.bin"
  }
  return "attachment.bin"
}

export function buildAttachmentResourceUri(filename: string | undefined, baseMime: string): string {
  const trimmed = filename?.trim()
  if (trimmed) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      return trimmed
    }
    if (trimmed.startsWith("/")) {
      try {
        return pathToFileURL(trimmed).href
      } catch {}
    }
    if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
      const normalized = trimmed.replace(/\\/g, "/")
      const encoded = normalized
        .split("/")
        .map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg)))
        .join("/")
      return `file:///${encoded}`
    }
    const safeSegments = trimmed
      .replace(/\\/g, "/")
      .split("/")
      .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
      .map((seg) => encodeURIComponent(seg))
    if (safeSegments.length > 0) {
      return `attachment:///${safeSegments.join("/")}`
    }
  }
  return `attachment:///${encodeURIComponent(defaultAttachmentFilename(baseMime))}`
}

function appendUserMessageBlocks(
  msg: LanguageModelV3Prompt[number],
  blocks: AcpContentBlock[],
  options?: { readonly mediaCapabilities?: AcpPromptMediaCapabilities },
): void {
  if (msg.role !== "user") return
  for (const part of msg.content) {
    if (part.type === "text") {
      if (part.text.length === 0) continue
      blocks.push({ type: "text", text: part.text })
    } else if (part.type === "file") {
      const b64 = fileDataToBase64(part.data)
      const baseMime = normalizeBaseMimeType(part.mediaType)
      if (baseMime.startsWith("image/") && b64) {
        blocks.push({ type: "image", data: b64, mimeType: baseMime })
      } else if (baseMime.startsWith("audio/") && b64 && options?.mediaCapabilities?.audio) {
        blocks.push({ type: "audio", data: b64, mimeType: baseMime })
      } else if (baseMime.startsWith("video/") && b64 && options?.mediaCapabilities?.video) {
        blocks.push({
          type: "resource",
          resource: {
            uri: buildAttachmentResourceUri(part.filename, baseMime),
            mimeType: baseMime,
            blob: b64,
          },
        })
      } else if (baseMime === "application/pdf" && b64 && options?.mediaCapabilities?.pdf) {
        blocks.push({
          type: "resource",
          resource: {
            uri: buildAttachmentResourceUri(part.filename, baseMime),
            mimeType: baseMime,
            blob: b64,
          },
        })
      } else {
        blocks.push({
          type: "text",
          text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`,
        })
      }
    }
  }
}

/**
 * Thin-client prompt builder (ToS-compliant).
 * Sends ONLY the raw latest human turn (including all consecutive trailing
 * `role: "user"` messages since the last assistant/tool message, such as
 * OpenChamber multi-quote synthetic messages, activated skills, or queued
 * follow-ups) to `agy acp` with zero injected OpenCode system prompt, zero
 * `<workspace_tools_bridge>` preamble, and zero OpenCode tool/skill
 * serialization. Antigravity owns its own session history via
 * `session/new` / `session/resume` — never replay non-ACP turns.
 *
 * Primary calls pass already selected input; isolated calls can pass a full prompt.
 */
export function buildThinAcpPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: { readonly mediaCapabilities?: AcpPromptMediaCapabilities },
): AcpContentBlock[] {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  const blocks: AcpContentBlock[] = []
  for (let i = trailingInputStart(nonSystem); i < nonSystem.length; i++) {
    appendUserMessageBlocks(nonSystem[i], blocks, options)
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

/**
 * Detects OpenCode session history produced by non-ACP models.
 * In Thin ACP Mode Antigravity owns its own session history, so a thread that
 * already contains non-ACP assistant turns must not be replayed into `agy acp`
 * — the user should start a fresh session or run `/agy-reset`.
 */
export function hasNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  for (const msg of prompt) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0 || isLocalStatusMessage(msg)) continue
    if (!hasAcpMarker(msg)) return true
  }
  return false
}

/**
 * Local plugin status/cooldown replies (circuit-open, restart-skip, missing
 * CLI) are emitted by `createImmediateTextStream` with a
 * `{ [ACP_PROVIDER_ID]: { localStatus: true } }` marker. They are neither ACP
 * turns nor foreign model turns and must be skipped when scanning history.
 */
export function isLocalStatusMessage(msg: LanguageModelV3Prompt[number]): boolean {
  const check = (holder: any): boolean => {
    if (!holder || typeof holder !== "object") return false
    const meta =
      holder.providerMetadata?.[ACP_PROVIDER_ID] ??
      holder.providerOptions?.[ACP_PROVIDER_ID] ??
      holder.native?.[ACP_PROVIDER_ID] ??
      holder.native
    return !!meta && typeof meta === "object" && (meta as any).localStatus === true
  }
  if (check(msg)) return true
  const content = (msg as any).content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (check(part)) return true
    }
  }
  return false
}

/**
 * Counts UNSEEN non-ACP assistant turns since the last ACP turn (skipping
 * `localStatus: true` replies).
 */
export function countUnseenNonAcpAssistants(prompt: LanguageModelV3Prompt): number {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return 0
  let lastAcpIdx = -1
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i] as any
    if (isLocalStatusMessage(msg)) continue
    if (hasAcpMarker(nonSystem[i])) {
      lastAcpIdx = i
      break
    }
  }
  const unseen = nonSystem.slice(lastAcpIdx + 1)
  let count = 0
  for (const msg of unseen) {
    if (isLocalStatusMessage(msg as any)) continue
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0) continue
    if (!hasAcpMarker(msg)) count++
  }
  return count
}

/**
 * T3-Code-style `create_with_handoff` detector.
 * Returns true only when there are UNSEEN non-ACP assistant turns since the
 * last ACP turn (i.e. the user switched to a normal model and back).
 * Normal ACP-to-ACP flow (only ACP assistant turns + latest user) returns false.
 *
 * Local plugin status replies (`localStatus: true`) are skipped entirely:
 * they are neither a completed ACP handoff checkpoint nor a foreign model turn.
 */
export function hasUnseenNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  return countUnseenNonAcpAssistants(prompt) > 0
}

/**
 * Ensures adjacent `{ type: "text" }` ACP content blocks carry a blank-line
 * separator between them. `agy acp` concatenates adjacent text blocks verbatim
 * without inserting whitespace, which would otherwise glue delta notices,
 * preambles, or consecutive user messages together on the same line.
 */
export function separateAdjacentTextBlocks(
  blocks: readonly AcpContentBlock[],
): AcpContentBlock[] {
  const out: AcpContentBlock[] = []
  for (let i = 0; i < blocks.length; i++) {
    const cur = blocks[i]
    if (cur.type === "text" && cur.text.length > 0) {
      // Scan past any empty text blocks so `["A", "", "B"]` still separates "A" and "B".
      let nextNonEmptyText: Extract<AcpContentBlock, { readonly type: "text" }> | undefined
      for (let j = i + 1; j < blocks.length; j++) {
        const candidate = blocks[j]
        if (candidate.type !== "text") break
        if (candidate.text.length > 0) {
          nextNonEmptyText = candidate
          break
        }
      }
      if (nextNonEmptyText) {
        const endsWithTwoNewlines = /\r?\n\r?\n$/.test(cur.text)
        const startsWithTwoNewlines = /^\r?\n\r?\n/.test(nextNonEmptyText.text)
        const endsWithNewline = /\r?\n$/.test(cur.text)
        const startsWithNewline = /^\r?\n/.test(nextNonEmptyText.text)
        if (endsWithTwoNewlines || startsWithTwoNewlines || (endsWithNewline && startsWithNewline)) {
          out.push(cur)
        } else if (endsWithNewline || startsWithNewline) {
          out.push({ type: "text", text: `${cur.text}\n` })
        } else {
          out.push({ type: "text", text: `${cur.text}\n\n` })
        }
        continue
      }
    }
    out.push(cur)
  }
  return out
}

export const TEXT_ONLY_HANDOFF_HEADER =
  "Historical conversation context (new session; plain text only; not a new request; prior tool calls, reasoning, and context reads were not carried over):"

// agy 1.6.4 accepted larger ACP prompts but cut the combined USER_REQUEST at
// 192,000 UTF-8 bytes. Leave room for native framing and metadata. This only
// limits how much history we add, never the active input or its attachments.
const HANDOFF_TEXT_BYTES = 180_000
// Above this point even the user text itself loses its tail on agy 1.6.4.
const MAX_PROMPT_TEXT_BYTES = 192_000 - Buffer.byteLength("<USER_REQUEST>\n")

export function promptTextBytes(blocks: readonly AcpContentBlock[]): number {
  return blocks.reduce((bytes, b) => b.type === "text" ? bytes + Buffer.byteLength(b.text) : bytes, 0)
}

export function oversizedPromptNotice(bytes: number): string | undefined {
  if (bytes > MAX_PROMPT_TEXT_BYTES) {
    return `Antigravity ACP did not send this input (${bytes} UTF-8 bytes; maximum ${MAX_PROMPT_TEXT_BYTES}). ` +
      "Shorten the text or references and resend the message with its attachments."
  }
}

export interface HandoffSize {
  readonly original: number
  readonly sent: number
}

const HISTORY_MARKER = "\n... [truncated]\n"

// Session requests lower synthetic, skill and compaction records to role:user.
// Only use stored IDs for attribution. All text comes from the outgoing draft.
export type HistorySource = "user" | "attached" | "context" | "summary" | "skip"

export function historySources(context?: readonly SessionMessage.Info[]): Map<string, HistorySource> {
  const sources = new Map<string, HistorySource>()
  if (!context) return sources
  for (const [i, msg] of context.entries()) {
    if (!msg.id) continue
    if (msg.metadata?.source === ACP_NOTICE_METADATA_SOURCE || msg.metadata?.notice === "instructions") {
      sources.set(msg.id, "skip")
    } else if (msg.type === "compaction" && msg.status === "completed") sources.set(msg.id, "summary")
    else if (msg.type === "user") sources.set(msg.id, "user")
    else if (msg.type === "skill" || msg.type === "shell") sources.set(msg.id, "context")
    else if (msg.type === "synthetic") {
      // A quoted selection may carry the entire question beside an empty user
      // record. Reserve space for it without promoting it to a user instruction.
      sources.set(msg.id, context[i + 1]?.type === "user" ? "attached" : "context")
    }
  }
  return sources
}

type HistoryGroup = "summary" | "user" | "assistant" | "context"
type HistoryEntry = { group: HistoryGroup; text: string; legacyTail?: boolean }

function historyGroup(role: "user" | "assistant", source?: HistorySource): HistoryGroup {
  if (role === "assistant") return "assistant"
  return source === "summary" || source === "context" ? source : "user"
}

/** Keep both ends, counting the marker and stopping at code point boundaries. */
function excerpt(entry: HistoryEntry, limit: number, utf8: boolean): string {
  const { text } = entry
  if (limit < HISTORY_MARKER.length + 32) return ""
  if (entry.legacyTail) return truncateTextKeepTail(text, limit)
  // A local summary starts with the previous checkpoint, followed by newer
  // requests and results. Leave extra room for that chronological tail.
  const available = limit - HISTORY_MARKER.length
  const split = Math.floor(available / (entry.group === "summary" ? 3 : 2))
  if (utf8) {
    const bytes = Buffer.from(text)
    let end = split
    let start = bytes.length - (available - split)
    while ((bytes[end] & 0xc0) === 0x80) end--
    while ((bytes[start] & 0xc0) === 0x80) start++
    return bytes.toString("utf8", 0, end) + HISTORY_MARKER + bytes.toString("utf8", start)
  }
  const head = text.slice(0, split).replace(/[\uD800-\uDBFF]$/, "")
  const tail = text.slice(split - available).replace(/^[\uDC00-\uDFFF]/, "")
  return head + HISTORY_MARKER + tail
}

/** Both formats spend two separator characters per entry. Fully fund short
 * groups first, then divide the remainder among the groups still competing. */
function fitHistory(entries: HistoryEntry[], budget: number, unit: "chars" | "utf8" = "chars"): string[] {
  if (budget <= 0) return []
  const group = (weight: number) => ({ weight, size: 0, count: 0, remaining: 0 })
  const groups = { summary: group(5), user: group(2), assistant: group(2), context: group(1) }
  const cost = (text: string) => (unit === "utf8" ? Buffer.byteLength(text) : text.length) + 2
  const sizes = entries.map(entry => {
    const size = cost(entry.text)
    groups[entry.group].size += size
    groups[entry.group].count++
    return size
  })
  const ordered = Object.values(groups).sort((a, b) => a.size / a.weight - b.size / b.weight)
  let weight = ordered.reduce((sum, group) => sum + group.weight, 0)
  for (const group of ordered) {
    group.remaining = Math.min(group.size, Math.floor(budget * group.weight / weight))
    budget -= group.remaining
    weight -= group.weight
  }
  const kept: string[] = []
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    const group = groups[entry.group]
    // Share scarce space across recent reports instead of spending the entire
    // allocation on a single large tool notification.
    group.size -= sizes[i]
    const share = Math.floor(group.remaining / Math.min(group.count, 6))
    group.count--
    // Give this entry any space that older entries couldn't use anyway.
    const limit = Math.min(group.remaining, Math.max(128, share, group.remaining - group.size))
    const text = sizes[i] <= limit ? entry.text : excerpt(entry, limit - 2, unit === "utf8")
    if (!text) continue
    kept.push(text)
    group.remaining -= sizes[i] <= limit ? sizes[i] : cost(text)
  }
  return kept.reverse()
}

/** Preserve whitespace in visible history unless an internal line needs removal. */
function sanitizeHistoryText(text: string): string {
  return UNSAFE_INTERNAL_SIGNATURE.test(text) ? stripUnsafeInternalLines(text) : text
}

function extractHistoryText(msg: LanguageModelV3Prompt[number]): string {
  const chunks: string[] = []
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && typeof (part as any).text === "string" && (part as any).text.trim()) {
      chunks.push((part as any).text.trim())
    }
    // Deliberately dropped: file, image, tool-call, tool-result, reasoning,
    // and any other non-text parts (no tool/reasoning replay, no attachments).
  }
  return chunks.join("\n").trim()
}

/**
 * Transfer only bounded, visible history. The active messages and supported
 * attachments follow in SDK order, outside the history budget.
 */
export function buildTextOnlyHandoffPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options?: {
    /** Optional tighter limit on history alone. */
    readonly maxChars?: number
    /** Preamble and live instruction updates already selected for this dispatch. */
    readonly prefix?: readonly AcpContentBlock[]
    readonly onHistorySize?: (size: HandoffSize) => void
    /** Verified replacement of the checkpoint and the reply finishing its turn. */
    readonly nativeSummary?: string
    readonly activeUserCount?: number
    readonly historySources?: ReadonlyMap<LanguageModelV3Prompt[number], HistorySource>
    readonly mediaCapabilities?: AcpPromptMediaCapabilities
  },
): AcpContentBlock[] {
  const prefix = options?.prefix ?? []
  const nonSystem = prompt.filter((m) => m.role !== "system")
  const activeStart = trailingInputStart(nonSystem, options?.activeUserCount)
  const blocks = [...prefix]
  for (let i = activeStart; i < nonSystem.length; i++) {
    appendUserMessageBlocks(nonSystem[i], blocks, options)
  }

  // Adjacent ACP text blocks can acquire up to two separator bytes each.
  // Binary media is sent separately; textual attachment fallbacks count here.
  let remaining = HANDOFF_TEXT_BYTES
  for (const block of blocks) {
    if (block.type === "text") remaining -= Buffer.byteLength(block.text) + 2
  }
  const framing = TEXT_ONLY_HANDOFF_HEADER.length + 1
  const budget = Math.min(remaining, options?.maxChars ?? Infinity)
  if (budget <= framing && blocks.length > prefix.length && !options?.onHistorySize) return blocks

  const entries: HistoryEntry[] = []
  const native = activeStart >= 2 && options?.nativeSummary && sanitizeHistoryText(options.nativeSummary)
  if (native) entries.push({ group: "summary", text: `[Historical summary]: ${native}` })
  for (const msg of nonSystem.slice(native ? 2 : 0, activeStart)) {
    if (msg.role !== "user" && msg.role !== "assistant") continue
    // Local plugin status/cooldown notices are harness output, not conversation
    // history — never send them upstream as `[Historical assistant]` lines.
    if (isLocalStatusMessage(msg as any)) continue
    // OpenCode's synthetic tool-result media carrier only holds attachments
    // for a dropped tool-result; don't replay its bare prefix as a user turn.
    if (options?.activeUserCount === undefined && isSyntheticToolResultMediaMessage(msg)) continue
    const source = options?.historySources?.get(msg)
    if (source === "skip") continue
    const text = sanitizeHistoryText(extractHistoryText(msg))
    if (!text) continue
    const group = historyGroup(msg.role, source)
    const label = source === "attached" || group === "context" ? "context" : msg.role
    entries.push({ group, text: `[Historical ${label}]: ${text}` })
  }

  // Three bytes per UTF-16 code unit also covers surrogate pairs. A caller's
  // smaller character cap can be used directly when it is guaranteed to fit.
  const lines = fitHistory(entries, budget - framing, budget * 3 <= remaining ? "chars" : "utf8")
  const history = lines.length ? `${TEXT_ONLY_HANDOFF_HEADER}\n${lines.join("\n\n")}\n\n` : ""
  options?.onHistorySize?.({
    original: entries.length ? entries.reduce((n, e) => n + Buffer.byteLength(e.text) + 2, framing) : 0,
    sent: Buffer.byteLength(history),
  })
  if (history) blocks.splice(prefix.length, 0, { type: "text", text: history })
  if (blocks.length === prefix.length) blocks.push({ type: "text", text: "Continue." })
  return blocks
}

/**
 * Removes any line matching internal OpenCode signatures from arbitrary text (prompts or tool metadata).
 */
export function stripUnsafeInternalLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !UNSAFE_INTERNAL_SIGNATURE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Detects an OpenCode synthetic auto-resume prompt following a halted API error turn so the
 * bridge does not automatically replay an erroring request on server restart.
 */
export function isSyntheticRestartAfterError(prompt: LanguageModelV3Prompt): boolean {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return false

  const last = nonSystem[nonSystem.length - 1]
  if (last.role !== "user") return false

  const lastText = last.content
    .filter(
      (p): p is { type: "text"; text: string } =>
        p.type === "text" && typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n")

  if (!lastText.includes("The server restarted while you were working.")) return false

  for (let i = nonSystem.length - 2; i >= 0; i--) {
    const msg = nonSystem[i]
    if (msg.role !== "assistant") continue
    const assistantText = msg.content
      .filter(
        (p): p is { type: "text"; text: string } =>
          p.type === "text" && typeof p.text === "string",
      )
      .map((p) => p.text)
      .join("\n")
    return (
      assistantText.includes("Antigravity ACP halted") ||
      Boolean(extractUpstreamApiErrorChunk(assistantText))
    )
  }

  return false
}

const LOCAL_COMPACTION_HEADER =
  "Antigravity ACP maintains its own native conversation context. Local checkpoint of recent turns:"
const LOCAL_COMPACTION_EMPTY_HEADER =
  "Antigravity ACP maintains its own native conversation context."

const CHECKPOINT_OPEN = "<conversation-checkpoint>"
const CHECKPOINT_CLOSE = "</conversation-checkpoint>"
const SUMMARY_OPEN = "<summary>"
const SUMMARY_CLOSE = "</summary>"
const RECENT_CONTEXT_OPEN = "<recent-context>"
const RECENT_CONTEXT_CLOSE = "</recent-context>"
const CHECKPOINT_INTRO_RE =
  /^The following is a summary and serialized record of earlier conversation\.[^\n]*\n*/i

interface ParsedOpenCodeCheckpoint {
  readonly summary: string
  readonly recentContext: string
  readonly trailing: string
}

function checkpointBody(text: string) {
  return text.slice(CHECKPOINT_OPEN.length).trimStart().replace(CHECKPOINT_INTRO_RE, "").trimStart()
}

/** V2 serializes `recent` independently of the final compaction draft. Only
 * carry the summary visible on the wire, never the transcript or job lists. */
function visibleCheckpointSummary(text: string, stored?: string): string {
  const body = checkpointBody(text.trimStart())
  if (!body.startsWith(SUMMARY_OPEN)) return ""
  const raw = body.slice(SUMMARY_OPEN.length)
  // A stored summary can itself mention closing tags. If a plugin changed it,
  // use the first complete visible field rather than restoring the old text.
  const end = raw.indexOf(SUMMARY_CLOSE)
  const verified = stored !== undefined && ((raw.startsWith(stored) && raw.startsWith(SUMMARY_CLOSE, stored.length)) ||
    (raw.startsWith("\n") && raw.startsWith(stored, 1) && raw.startsWith(`\n${SUMMARY_CLOSE}`, stored.length + 1)))
  const summary = verified ? stored : end < 0 ? "" : raw.slice(0, end).trim()
  return !verified && summary.includes(RECENT_CONTEXT_OPEN) ? "" : summary
}

export function checkpointHandoffText(text: string, stored?: string): string {
  const summary = visibleCheckpointSummary(text, stored)
  if (!summary) return "[Prior conversation checkpoint]"
  return `${CHECKPOINT_OPEN}\n${SUMMARY_OPEN}${summary}${SUMMARY_CLOSE}\n${CHECKPOINT_CLOSE}`
}

/** Legacy text handoff only. The serialized transcript is unescaped, so an
 * opening tag in prose carries no information about nesting or user intent. */
export function parseOpenCodeCheckpoint(raw: string): ParsedOpenCodeCheckpoint | undefined {
  const text = raw.trimStart()
  if (!text.startsWith(CHECKPOINT_OPEN)) return undefined
  const end = text.lastIndexOf(CHECKPOINT_CLOSE)
  if (end < CHECKPOINT_OPEN.length) return undefined
  const trailing = text.slice(end + CHECKPOINT_CLOSE.length).trim()
  const body = checkpointBody(text.slice(0, end))
  if (!body.startsWith(SUMMARY_OPEN)) return undefined
  const summaryEnd = body.lastIndexOf(SUMMARY_CLOSE)
  if (summaryEnd < SUMMARY_OPEN.length) return undefined
  const summary = body.slice(SUMMARY_OPEN.length, summaryEnd).trim()

  // The serialized recent block follows the summary. A literal opening tag
  // inside recent entries or the optional lists after it is just text.
  let recentContext = ""
  const afterSummary = body.slice(summaryEnd + SUMMARY_CLOSE.length).trimStart()
  if (afterSummary.startsWith(RECENT_CONTEXT_OPEN)) {
    const recentStart = RECENT_CONTEXT_OPEN.length
    const recentClose = afterSummary.indexOf(RECENT_CONTEXT_CLOSE, recentStart)
    if (recentClose === -1) return undefined
    recentContext = afterSummary.slice(recentStart, recentClose).trim()
  }

  return { summary, recentContext, trailing }
}

function stripLocalCompactionBoilerplate(raw: string): string {
  let out = raw.trim()
  // Iteratively peel duplicated local headers and any nested/truncated
  // `<conversation-checkpoint>` wrappers produced by OpenCode v2 or earlier versions.
  for (let depth = 0; depth < 8; depth++) {
    const before = out
    while (out.startsWith(LOCAL_COMPACTION_HEADER)) {
      out = out.slice(LOCAL_COMPACTION_HEADER.length).trim()
    }
    if (out === LOCAL_COMPACTION_EMPTY_HEADER) return ""

    const withoutUserPrefix = out.startsWith("[User]\n") ? out.slice("[User]\n".length).trim() : out
    const cp = parseOpenCodeCheckpoint(withoutUserPrefix)
    if (cp) {
      const parts: string[] = []
      if (cp.summary) parts.push(cp.summary)
      if (cp.recentContext) parts.push(cp.recentContext)
      if (cp.trailing) parts.push(`[User]\n${cp.trailing}`)
      out = parts.join("\n\n").trim()
      continue
    }

    // Handle an unclosed legacy truncated `<conversation-checkpoint>` at the top
    // of an earlier summary so its inner turns still unwrap cleanly.
    if (withoutUserPrefix.startsWith(CHECKPOINT_OPEN)) {
      let inner = withoutUserPrefix.slice(CHECKPOINT_OPEN.length).trim()
      inner = inner.replace(CHECKPOINT_INTRO_RE, "").trim()
      if (inner.startsWith(SUMMARY_OPEN)) {
        inner = inner.slice(SUMMARY_OPEN.length).trim()
      }
      out = inner
      continue
    }

    if (out === before) break
  }
  return out
}

/** Older local checkpoints are chronological chat logs. Retain their newest
 * lines when no structured record is available to identify the summary. */
function truncateTextKeepTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = `... [truncated ${text.length} earlier chars]\n`
  const tail = text.slice(marker.length - maxChars).replace(/^[\uDC00-\uDFFF]/, "")
  return `... [truncated ${text.length - tail.length} earlier chars]\n${tail}`
}

/** Portable history for OpenCode while agy finishes its own turn. Budget by
 * source, but keep the draft order so corrections still follow their prompts. */
export function buildLocalCompactionSummary(
  messages: readonly any[],
  maxChars = 24_000,
  unsent?: ReadonlyMap<string, unknown>,
  context?: readonly SessionMessage.Info[],
  nativeSummary?: string,
): string {
  const sources = historySources(context)
  const prior = context?.findLast((m): m is SessionMessage.CompactionCompleted => m.type === "compaction" && m.status === "completed")
  const turns: HistoryEntry[] = []
  if (nativeSummary) turns.push({ group: "summary", text: `[Prior summary]\n${sanitizeHistoryText(nativeSummary)}` })
  for (const msg of messages) {
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue
    const source = sources.get(msg.id)
    const legacy = !msg.id && !context
    if (source === "skip" || msg.metadata?.source === ACP_NOTICE_METADATA_SOURCE || msg.metadata?.notice === "instructions") continue
    // Only the final, plugin-editable draft may supply these inputs after adoption.
    if (msg.role === "user" && unsent?.has(msg.id)) continue
    if (!Array.isArray(msg.content)) continue
    if (msg.role === "assistant" && isLocalStatusMessage(msg)) continue

    const priorCheckpointChunks: string[] = []
    const textChunks: string[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "compaction" && typeof part.text === "string") {
        const stripped = stripLocalCompactionBoilerplate(part.text)
        if (stripped) priorCheckpointChunks.push(stripped)
      } else if (part.type === "text" && typeof part.text === "string") {
        const trimmed = part.text.trim()
        if (!trimmed) continue
        if (msg.role === "user" && !legacy && trimmed.startsWith(CHECKPOINT_OPEN) &&
          (source === "summary" || (!source && trimmed.includes(CHECKPOINT_CLOSE) && checkpointBody(trimmed).startsWith(SUMMARY_OPEN)))) {
          const summary = visibleCheckpointSummary(trimmed, prior?.id === msg.id ? prior?.summary : undefined)
          // The summary itself can start with a user's literal checkpoint example.
          // Only peel our own header; never parse roles or wrappers in its body.
          if (summary && summary !== LOCAL_COMPACTION_EMPTY_HEADER) {
            priorCheckpointChunks.push(summary.startsWith(LOCAL_COMPACTION_HEADER)
              ? summary.slice(LOCAL_COMPACTION_HEADER.length).trim() : summary)
          }
          const end = trimmed.lastIndexOf(CHECKPOINT_CLOSE)
          if (end >= 0) textChunks.push(trimmed.slice(end + CHECKPOINT_CLOSE.length).trim())
          continue
        }
        const cp = msg.role === "user" && legacy && parseOpenCodeCheckpoint(trimmed)
        if (cp) {
          const unwrappedSummary = cp.summary ? stripLocalCompactionBoilerplate(cp.summary) : ""
          if (unwrappedSummary) priorCheckpointChunks.push(unwrappedSummary)
          // V2 regenerates `recent` from stored rows, bypassing draft filters.
          // Only legacy, unstructured callers rely on it for prior history.
          if (cp.recentContext && !unwrappedSummary.endsWith(cp.recentContext)) priorCheckpointChunks.push(cp.recentContext)
          if (cp.trailing) textChunks.push(cp.trailing)
        } else {
          textChunks.push(trimmed)
        }
      }
    }

    if (priorCheckpointChunks.length > 0) {
      const cleanedPrior = sanitizeHistoryText(priorCheckpointChunks.join("\n\n").trim())
      if (cleanedPrior) {
        const text = cleanedPrior.startsWith("[Prior summary]\n") ? cleanedPrior : `[Prior summary]\n${cleanedPrior}`
        turns.push({ group: "summary", text, legacyTail: legacy })
      }
    }

    const cleaned = sanitizeHistoryText(textChunks.join("\n").trim())
    if (!cleaned) continue

    const group = historyGroup(msg.role, source)
    const label = group === "assistant" ? "Assistant" : group === "user" && source !== "attached" ? "User" : "Context"
    turns.push({ group, text: `[${label}]\n${cleaned}` })
  }

  const header = LOCAL_COMPACTION_HEADER
  const kept = fitHistory(turns, maxChars - header.length)
  return kept.length ? `${header}\n\n${kept.join("\n\n")}` : LOCAL_COMPACTION_EMPTY_HEADER.slice(0, Math.max(0, maxChars))
}

export const COMPACTED_INPUT_ERROR =
  "Antigravity ACP could not restore the input hidden by compaction. Please resend the message and any attachments."

const NON_RETRYABLE_MEDIA_ERROR_PATTERN =
  /\bINVALID_ARGUMENT\b|invalid[- ]media|zero[- ]duration\b|empty\s+(?:video|mp4|mov|media)\b|unsupported\s+(?:media|image|audio|video|file)(?:\s+(?:format|type|mime))?|(?:media|image|audio|video|attachment)\s+(?:too\s+large|exceeds\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:size|limit)|is\s+not\s+supported)|\(code 400\)/i

const NON_RETRYABLE_UPSTREAM_ERROR_PATTERN =
  /\bblocked by content[- ]safety filters?\b|\bnot available in your (?:location|region|country)\b|\bno model configuration is available for this account\b|\b(?:model|feature)\b(?:[^.\n]|\.(?=\S)){0,120}\b(?:not available|unavailable|not enabled|not permitted|ineligible)\b(?:[^.\n]|\.(?=\S)){0,80}\b(?:for|on|under|in)\s+(?:your|this)\s+(?:account|licen[cs]e|plan|subscription|tier|organization|workspace)\b|\bx509:\s*certificate\b|\btls:\s*failed to verify certificate\b|\bcertificate (?:signed by unknown authority|has expired|is not yet valid|is valid for|is not trusted|verify failed)\b|\b(?:UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|CERT_UNTRUSTED)\b/i

/**
 * Identifies Antigravity ACP errors that must not be automatically retried by
 * OpenCode's outer retry loop (quota/rate limits, auth/permission denials,
 * content-safety blocks, location/account/license model ineligibility, TLS
 * certificate verification errors, invalid/unsupported media payloads, missing
 * `agy` binary, or disposed plugin).
 */
export function isNonRetryableAcpError(error: unknown): boolean {
  if (!error) return false
  if (isAcpSessionNotFound(error) || isAcpInvalidParams(error)) return true
  const parts: string[] = []
  if (typeof error === "string") {
    parts.push(error)
  } else if (error instanceof Error) {
    parts.push(error.name, error.message)
  }
  if (typeof error === "object") {
    const obj = error as Record<string, unknown>
    for (const key of ["name", "message", "code", "type", "reason"]) {
      if (typeof obj[key] === "string") parts.push(obj[key] as string)
    }
    for (const payload of [obj.data, obj.acpData]) {
      if (typeof payload === "string") {
        parts.push(payload)
      } else if (payload && typeof payload === "object") {
        const data = payload as Record<string, unknown>
        for (const key of ["message", "details", "detail", "code", "reason", "statusCode"]) {
          const val = data[key]
          if (typeof val === "string" || typeof val === "number") parts.push(String(val))
        }
      }
    }
    if (typeof obj.statusCode === "number" || typeof obj.status === "number") {
      const code = Number(obj.statusCode ?? obj.status)
      if (code === 429 || code === 403 || code === 401 || code === 400) return true
    }
  }
  const combined = parts.join(" ")
  if (!combined) return false
  return (
    combined.includes(COMPACTED_INPUT_ERROR) ||
    API_ERROR_ABORT_PATTERN.test(combined) ||
    NON_RETRYABLE_MEDIA_ERROR_PATTERN.test(combined) ||
    NON_RETRYABLE_UPSTREAM_ERROR_PATTERN.test(combined) ||
    /\(ACP code -(?:32002|32602)\)/.test(combined) ||
    /AgyNotFoundError|PluginDisposedError|not found.*agy|ENOENT|quota|rate.?limit|usage.?limit|\b429\b|\b403\b|unauthorized|unauthenticated/i.test(
      combined,
    )
  )
}
