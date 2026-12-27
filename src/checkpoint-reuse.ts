import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { BridgeCompactionHost } from "./bridge-compaction.js"
import { readForkCheckpoint } from "./bridge-types.js"
import { ACP_NOTICE_METADATA_SOURCE, ACP_PROVIDER_ID, checkpointHandoffText, UNSAFE_INTERNAL_SIGNATURE } from "./history-sanitizer.js"
import type { PromptInput } from "./prompt-input.js"

export const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex")

/** An adopted local checkpoint and the end of the one native turn which
 * continued across it. No checkpoint text or transcript is cached here. */
export interface DeferredSummary {
  readonly owner: string
  readonly id: string
  readonly localHash: string
  native?: { readonly step: number; readonly hash: string; readonly reply: string }
}

type Context = readonly SessionMessage.Info[]
type Part = { type: string; text?: string | null }
const text = (parts: readonly Part[]) => parts.filter(p => p.type === "text").map(p => p.text).join("\n")

/** A compaction hook can already have filtered the host window. Verify the
 * ordered text and tool identities before considering a later native summary. */
export function coversCompactionDraft(context: Context, messages: readonly unknown[]): boolean {
  const draft = messages as readonly SessionRequestMessage[]
  const visible = draft.filter(m => (m?.role === "user" || m?.role === "assistant") &&
    m.metadata?.source !== ACP_NOTICE_METADATA_SOURCE && m.metadata?.notice !== "instructions")
  const results = new Map<string, unknown>()
  for (const item of draft) {
    if (!item || !Array.isArray(item.content)) return false
    if (item?.role !== "assistant" && item?.role !== "tool") continue
    for (const p of item.content) {
      if (p.type !== "tool-result") continue
      if (!p.id || results.has(p.id) || p.result?.type !== "text") return false
      results.set(p.id, p.result.value)
    }
  }
  let index = 0
  for (const m of context) {
    if (m.metadata?.source === ACP_NOTICE_METADATA_SOURCE || m.metadata?.notice === "instructions") continue
    if (m.type === "compaction" && m.status === "completed") {
      const item = visible[index++]
      if (item?.id !== m.id || item.role !== "user" || !matchesWrapper(item.content, m.summary)) return false
    } else if (m.type === "user" || m.type === "synthetic" || m.type === "skill") {
      if (m.type === "user" && (m.files?.length || m.skills?.length)) return false
      if (!m.text && visible[index]?.id !== m.id) continue
      const item = visible[index++]
      if (item?.id !== m.id || item.role !== "user" || text(item.content) !== m.text) return false
    } else if (m.type === "assistant" && m.content?.length) {
      const item = visible[index++]
      if (m.error || m.model?.providerID !== ACP_PROVIDER_ID || item?.id !== m.id || item.role !== "assistant" ||
        text(item.content) !== text(m.content)) return false
      const calls = item.content.filter(p => p.type === "tool-call")
      const tools = m.content.filter(p => p.type === "tool")
      if (tools.length !== calls.length) return false
      for (const [i, tool] of tools.entries()) {
        const call = calls[i]
        if (tool.state?.status !== "completed" || tool.id !== call.id || tool.name !== call.name ||
          !isDeepStrictEqual(tool.state.input, call.input) || tool.state.content?.length !== 1 || tool.state.content[0].type !== "text" ||
          tool.state.content[0].text !== results.get(tool.id)) return false
        results.delete(tool.id)
      }
    }
  }
  return index > 0 && index === visible.length && results.size === 0
}

function matchesWrapper(content: readonly Part[], summary: string) {
  const value = content[0]?.text
  return content.length === 1 && content[0]?.type === "text" && !!value &&
    value.trimStart().startsWith("<conversation-checkpoint>") && value.trimEnd().endsWith("</conversation-checkpoint>") &&
    checkpointHandoffText(value, summary) === `<conversation-checkpoint>\n<summary>${summary}</summary>\n</conversation-checkpoint>`
}

/** The only reusable span is exactly [installed checkpoint, finishing reply].
 * An intervening steer, tool batch, edited text or missing identity leaves the
 * final draft alone. Read the original trajectory only after these checks. */
export function readDeferredSummary(
  host: BridgeCompactionHost, link: DeferredSummary | undefined, context: Context | undefined,
  messages: readonly unknown[], checkpoint?: PromptInput["checkpoint"],
): string | undefined {
  if (!link?.native || !context || messages.length < 2) return
  const [old, reply] = context
  const [wrapper, tail] = messages as readonly SessionRequestMessage[]
  if (old?.type !== "compaction" || old.status !== "completed" || old.id !== link.id ||
    fingerprint(old.summary) !== link.localHash || reply?.type !== "assistant" || !reply.id ||
    reply.model?.providerID !== ACP_PROVIDER_ID || readForkCheckpoint(reply)?.checkpoint !== link.native.reply ||
    wrapper?.role !== "user" || tail?.role !== "assistant" || !matchesWrapper(wrapper.content, old.summary)) return
  const body = text(reply.content)
  if (checkpoint) {
    if (checkpoint.id !== old.id || checkpoint.message !== messages[0] || checkpoint.replyID !== reply.id) return
    // SDK lowering strips assistant IDs. A surviving identical sibling cannot
    // establish which copy another hook removed.
    if (context.slice(2).some(m => m.type === "assistant" && m.content?.length && text(m.content) === body)) return
  } else if (wrapper.id !== old.id || tail.id !== reply.id) return
  if (reply.content.some(p => p.type !== "text" && p.type !== "reasoning") ||
    tail.content.some(p => p.type !== "text" && p.type !== "reasoning") ||
    !body || body !== text(tail.content)) return
  try {
    if (host.safeReadCheckpointStepBaseline(link.owner) !== link.native.step) return
    const summary = host.readLatestCheckpointSummary?.(link.owner, link.native.step - 1)
    if (summary && !UNSAFE_INTERNAL_SIGNATURE.test(summary) && fingerprint(summary) === link.native.hash) return summary
  } catch { /* Unreadable or replaced trajectory: retain the visible draft. */ }
}
