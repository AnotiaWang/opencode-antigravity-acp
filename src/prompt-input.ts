import { createHash } from "node:crypto"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { isWaitingForHost, type ActiveTurn, type BridgeSession } from "./bridge-types.js"
import {
  ACP_NOTICE_METADATA_SOURCE,
  ACP_PROVIDER_ID,
  checkpointHandoffText,
  COMPACTED_INPUT_ERROR,
  historySources,
  type HistorySource,
  isSyntheticRestartAfterError,
  isSyntheticSystemUpdateMessage,
  isSyntheticToolResultMediaMessage,
  mediaCandidates,
  parseOpenCodeCheckpoint,
  type ToolMediaOrigins,
} from "./history-sanitizer.js"

type User = Extract<LanguageModelV3Prompt[number], { role: "user" }>
type Context = readonly SessionMessage.Info[]
type Checkpoint = { id?: string; completed?: SessionMessage.CompactionCompleted; message?: User; replyID?: string }
type Origin = { id: string; hash: string; beforeTools?: true }
type Origins = { sessionID: string; users: Origin[]; media: Origin[]; toolResultIds: string[]; assistantHint?: Origin; checkpointReplyID?: string }
const OPEN = "<conversation-checkpoint>"
const CLOSE = "</conversation-checkpoint>"
const PRIOR_SUMMARY = "[Prior conversation summary]"
const PRIOR_CHECKPOINT = "[Prior conversation checkpoint]"

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function fileHash(data: string | Uint8Array | URL): string {
  if (data instanceof Uint8Array) return digest(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"))
  return digest(String(data).replace(/^data:[^,]*;base64,/i, ""))
}

/** Match the hook's expanded skill/text/media parts to the SDK's final user message. */
function userHash(message: User): string {
  // Only the host wrapper is eligible for removal. Later hooks can append text,
  // additional parts or files to that message without losing the association.
  const first = message.content[0]
  if (first?.type === "text" && first.text.trimStart().startsWith(OPEN)) {
    const end = first.text.lastIndexOf(CLOSE)
    if (end >= 0) return digest(first.text.slice(0, end + CLOSE.length))
  }
  const hash = createHash("sha256")
  for (const part of message.content) {
    if (part.type === "text") hash.update(`t${part.text.length}:`).update(part.text)
    else hash.update(`f${part.mediaType}:`).update(fileHash(part.data))
  }
  return hash.digest("hex")
}

function toUser(message: SessionRequestMessage): User {
  if (message.role !== "user") return { role: "user", content: [] }
  const content: User["content"] = []
  for (const part of message.content) {
    if (part.type === "text") content.push({ type: "text", text: part.text })
    if (part.type !== "media") continue
    const source = part.media.source
    if (source.type === "ref") continue
    content.push({
      type: "file", data: source.type === "url" ? new URL(source.url) : source.data,
      mediaType: part.media.mediaType, filename: part.filename,
    })
  }
  return { role: "user", content }
}

/** Request-local JSON only. The AI SDK discards user IDs and moves tool files into a new user message. */
export function capturePromptOrigins(messages: readonly SessionRequestMessage[], sessionID: string, includeHistory = true): Origins {
  const users: Origin[] = []
  const media: Origin[] = []
  const toolResultIds = new Set<string>()
  // V2 appends a text-only, ID-less assistant at the step limit. Capture
  // the preceding persisted ID and verify it against the window at dispatch.
  const last = messages.at(-1)
  const prev = messages.at(-2)
  const anchor = prev?.role === "tool" ? prev.content.findLast(p => p.type === "tool-result")?.id : prev?.id
  const assistantHint = anchor && last?.role === "assistant" && !last.id && last.content.length === 1 &&
    last.content[0].type === "text" ? { id: anchor, hash: digest(last.content[0].text) } : undefined
  if (assistantHint) messages = messages.slice(0, -1)
  const tail = messages.findLastIndex(m => m.role === "assistant" || m.role === "tool")
  const lastAssistant = messages.findLastIndex(m => m.role === "assistant")
  // A later hook can remove the entire relay step, exposing its already-sent
  // user prefix. Older groups only matter for a queue or possible handoff.
  let start = tail + 1
  while (start && (messages[start - 1].role === "tool" || messages[start - 1].role === "assistant")) start--
  if (start <= tail) {
    while (start && messages[start - 1].role === "user") start--
  }
  for (const [i, msg] of messages.entries()) {
    if (msg.role === "user") {
      const wrapper = msg.content[0]?.type === "text" && msg.content[0].text.trimStart().startsWith(OPEN)
      if (includeHistory || i >= start || wrapper) users.push({
        id: msg.id ?? "", hash: userHash(toUser(msg)), ...(i < tail && !wrapper && { beforeTools: true as const }),
      })
    }
    if (i < lastAssistant || (msg.role !== "tool" && msg.role !== "assistant")) continue
    for (const part of msg.content) {
      if (part.type !== "tool-result" || !part.id) continue
      toolResultIds.add(part.id)
      if (msg.role !== "tool" || part.result.type !== "content") continue
      for (const item of part.result.value) {
        if (item.type === "file" && /^(?:(?:image|audio|video)\/|application\/pdf$)/.test(item.mime)) {
          media.push({ id: part.id, hash: fileHash(item.uri) })
        }
      }
    }
  }
  const checkpointReplyID = messages[0]?.role === "user" && messages[0].content[0]?.type === "text" &&
    messages[0].content[0].text.trimStart().startsWith(OPEN) && messages[1]?.role === "assistant" && messages[1].id
  return { sessionID, users, media, toolResultIds: [...toolResultIds], ...(assistantHint && { assistantHint }),
    ...(checkpointReplyID && { checkpointReplyID }) }
}

// A later plugin may replace the whole draft array, not just edit an element.
const drafts = new WeakMap<readonly unknown[], { messages: SessionRequestMessage[] }>()
export function compactionDraft(draft: { messages: SessionRequestMessage[] }) {
  drafts.set(draft.messages, draft)
  return draft.messages
}

/** A later hook can replace the draft array. Losing the weak reference simply
 * disables summary reuse; never retain a transcript to support this check. */
export function watchCompactionDraft(messages: readonly unknown[]) {
  const holder = drafts.get(messages)
  const ref = new WeakRef(holder ?? messages)
  const hash = draftHash(messages)
  return () => {
    const current = ref.deref()
    return !!hash && !!current && hash === draftHash("messages" in current ? current.messages : current)
  }
}

function draftHash(messages: readonly unknown[]) {
  try {
    const hash = createHash("sha256")
    for (const message of messages) hash.update(JSON.stringify(message)).update("\n")
    return hash.digest("hex")
  } catch { return undefined }
}

type Promoted = Extract<SessionMessage.Info, { type: "user" | "synthetic" | "skill" }>
type PendingInputs = {
  token: symbol
  previousID?: string
  checkpointID?: string
  generation: number
  interrupt?: number
  inputs: Map<string, Promoted>
  draft?: { messages: readonly unknown[] }
  timeout: ReturnType<typeof setTimeout>
}
const pending = new WeakMap<BridgeSession, PendingInputs>()
const dispatched = new WeakMap<BridgeSession, ReadonlySet<string>>()
// SDK-only callers can omit both message IDs and an empty steered assistant.
// Keep only the ordered fingerprints of the acknowledged prefix on this live turn.
type SentPrefix = { offset: number; hashes: string[] }
const sentPrefix = new WeakMap<ActiveTurn, SentPrefix>()
type PrimaryRead = {
  generation: number
  interrupt?: number
  loading?: Promise<void>
  checkpointID?: string
  window?: WeakRef<Context>
}
const preparing = new WeakMap<BridgeSession, PrimaryRead>()

function discardPending(session: BridgeSession) {
  const batch = pending.get(session)
  if (batch) clearTimeout(batch.timeout)
  pending.delete(session)
}

export function clearPromptInputs(session: BridgeSession) {
  preparing.delete(session)
  discardPending(session)
  dispatched.delete(session)
}

function currentBatch(session: BridgeSession) {
  const batch = pending.get(session)
  if (batch && batch.generation === session.startGeneration && batch.interrupt === session.interruptGeneration) return batch
}

function rememberTail(session: BridgeSession, context: Context, end: number, draft?: PendingInputs["draft"]) {
  const tail: Promoted[] = []
  const sent = dispatched.get(session)
  const previous = currentBatch(session)
  for (let i = end - 1; i >= 0; i--) {
    const msg = context[i]
    if (previous && msg.type === "assistant" && msg.rawFinish === "steered" && !msg.content.some(p =>
      p.type === "tool" || (p.type === "text" && p.text.trim()))) continue
    if (msg.type === "assistant" || msg.type === "idle" || (msg.type === "compaction" && msg.status === "failed")) {
      if (!tail.length && previous && !previous.checkpointID) discardPending(session)
      break
    }
    if (msg.type === "compaction" || sent?.has(msg.id)) break
    if (msg.id && (msg.type === "user" || msg.type === "synthetic" || msg.type === "skill") &&
      msg.metadata?.source !== ACP_NOTICE_METADATA_SOURCE && msg.metadata?.notice !== "instructions") tail.push(msg)
  }
  if (!tail.length || (!draft && previous?.inputs.size === tail.length && tail.every(m => previous.inputs.has(m.id)))) return
  discardPending(session)
  const timeout = setTimeout(() => pending.delete(session), 120_000)
  timeout.unref?.()
  const inputs = new Map<string, Promoted>(tail.reverse().map(m => [m.id, m]))
  pending.set(session, {
    token: Symbol(), generation: session.startGeneration, interrupt: session.interruptGeneration, timeout,
    previousID: context[0]?.type === "compaction" ? context[0].id : session.compaction?.observedID,
    checkpointID: draft && context[end].id, draft, inputs,
  })
  return inputs
}

/** The active window begins at the latest completed checkpoint. A precomputed
 * summary skips the foreground hook; bind once to the next auto installation. */
function bindAdoption(batch: PendingInputs, context: Context) {
  const first = context[0]
  if (batch.checkpointID || first?.type !== "compaction" || first.status !== "completed" ||
    first.reason !== "auto" || first.native?.messages !== undefined || first.id === batch.previousID) return
  for (const input of batch.inputs.values()) {
    if (input.time?.created.epochMilliseconds > first.time?.created.epochMilliseconds) return
  }
  if (context.some(m => batch.inputs.has(m.id) || m.type === "idle" ||
    (m.type === "assistant" && (m.finish || m.content?.length)))) return
  batch.checkpointID = first.id
}

/** V2 waits here after inbox promotion and before auto-compaction. Its public
 * context API reads one active window; retain only the unacknowledged tail. */
export function preparePromptInputs(session: BridgeSession, readContext: () => Promise<Context | undefined>) {
  const running = preparing.get(session)
  if (running?.loading && running.generation === session.startGeneration &&
    running.interrupt === session.interruptGeneration) return running.loading
  const read: PrimaryRead = { generation: session.startGeneration, interrupt: session.interruptGeneration }
  preparing.set(session, read)
  const previous = currentBatch(session)
  read.loading = readContext().catch(() => undefined).then(context => {
    if (!context?.length || preparing.get(session) !== read || session.startGeneration !== read.generation ||
      session.interruptGeneration !== read.interrupt || currentBatch(session) !== previous) return
    // One use at the matching primary request. Do not pin the transcript or
    // its tool payloads while OpenCode decides whether to compact instead.
    const first = context[0]
    if (first.type === "compaction" && first.status === "completed" && first.native?.messages === undefined) read.checkpointID = first.id
    read.window = new WeakRef(context)
    if (previous) {
      bindAdoption(previous, context)
      if (first.type === "compaction" && first.status === "completed" && first.id !== previous.previousID &&
        first.id !== previous.checkpointID) discardPending(session)
      else if (previous.checkpointID) return
    }
    rememberTail(session, context, context.length)
  }).finally(() => { read.loading = undefined })
  return read.loading
}

/** Foreground compaction has a stronger ID and a live, plugin-editable draft. */
export function rememberCompactionInputs(
  session: BridgeSession, context: Context | undefined, inputMessages: readonly unknown[] | undefined,
): ReadonlyMap<string, unknown> | undefined {
  if (!context || !inputMessages) return
  const index = context.findLastIndex(m => m.type === "compaction" && m.status === "running")
  if (context[index]?.id) return rememberTail(session, context, index, drafts.get(inputMessages) ?? { messages: inputMessages })
}

export interface PromptInput {
  prompt: LanguageModelV3Prompt
  active: User[]
  activeUserCount: number
  hasHistory: boolean
  canSteer: boolean
  /** References to `active` messages whose provenance authorizes mid-turn steer. */
  steerable?: ReadonlySet<User>
  historyOrigins?: readonly Origin[]
  /** Count before the active user group, retained when the queue drops history. */
  historyUserCount?: number
  sent?: SentPrefix
  ambiguousPrefix?: boolean
  syntheticRestart: boolean
  checkpoint?: Checkpoint
  context?: Context
  media?: ToolMediaOrigins
  /** Present at the context hook, even if a later plugin removed the whole result. */
  toolResultIds?: ReadonlySet<string>
  /** IDs covered by this request. Edited/deleted inputs have no linked wire
   * part. The final SDK array alone determines message order. */
  inputsById: ReadonlyMap<string, User | "dispatched" | undefined>
  batch?: symbol
}

/** Only run on a text handoff. SDK user IDs were stripped; the same body can
 * occur as both a real request and a notification. Ambiguous copies stay plain
 * history. No stored content can replace a removed or rewritten SDK message. */
export function handoffSources(input: PromptInput, context = input.context) {
  const result = new Map<LanguageModelV3Prompt[number], HistorySource>()
  const checkpoint = input.checkpoint?.message
  if (checkpoint) result.set(checkpoint, "summary")
  if (!context || !input.historyOrigins?.length) return result
  const sources = historySources(context)
  const byHash = new Map<string, { source: HistorySource; count: number; messages: User[] }>()
  for (const { id, hash } of input.historyOrigins) {
    const source = sources.get(id) ?? "context"
    const group = byHash.get(hash)
    if (!group) byHash.set(hash, { source, count: 1, messages: [] })
    else {
      group.count++
      if (group.source !== source) group.source = "context"
    }
  }
  for (let i = 0; i < input.prompt.length - input.activeUserCount; i++) {
    const msg = input.prompt[i]
    if (msg.role !== "user" || msg === checkpoint) continue
    const group = byHash.get(userHash(msg))
    if (group) group.messages.push(msg)
    else result.set(msg, "context")
  }
  for (const { source, count, messages } of byHash.values()) {
    const label = count === messages.length && source !== "summary" ? source : "context"
    for (const msg of messages) result.set(msg, label)
  }
  return result
}

/** Only acknowledge at dispatch, so quota/startup yields and same-request retries keep the same input. */
export function acknowledgePromptInput(session: BridgeSession, input: PromptInput) {
  releasePromptBatch(session, input)
  if (input.inputsById.size) dispatched.set(session, new Set(input.inputsById.keys()))
  if (session.activeTurn && input.active.length) {
    const offset = input.historyUserCount ?? 0
    const previous = sentPrefix.get(session.activeTurn)
    const hashes = input.active.map(userHash)
    if (previous && previous.offset + previous.hashes.length === offset) previous.hashes.push(...hashes)
    else sentPrefix.set(session.activeTurn, { offset, hashes })
  }
}

/** A rejected oversized batch must not be prepended to the user's shorter resend. */
export function releasePromptBatch(session: BridgeSession, input: PromptInput) {
  if (input.batch && pending.get(session)?.token === input.batch) discardPending(session)
}

/** Match only queued IDs, in final SDK order. Earlier groups may have been
 * trimmed, so absolute positions cannot prove or disprove a match. */
export function queuedPrefix(input: PromptInput, prior: PromptInput): Map<User, User> {
  const prefix = new Map<User, User>()
  const history = input.prompt.slice(0, input.prompt.length - input.activeUserCount)
  const end = history.findLastIndex(m => m.role === "assistant" || m.role === "tool")
  if (end < 0) return prefix
  const queued = new Map(prior.active.map(m => [m, userHash(m)]))
  const wanted = new Set(queued.values())
  const users = history.slice(0, end).filter((m): m is User => m.role === "user")
  const candidates = users.map((item, index) => ({ item, index, hash: userHash(item) })).filter(m => wanted.has(m.hash))
  const origins = input.historyOrigins
  const covered = new Set([...prior.inputsById].filter(([id]) => input.inputsById.has(id)).map(([, msg]) => msg))
  for (const { item, index, hash } of candidates) {
    if (origins) {
      const copies = origins.filter(o => o.hash === hash)
      const final = candidates.filter(m => m.hash === hash)
      // A filtered duplicate cannot authorize replay of its surviving sibling.
      if (copies.length !== final.length) continue
      const id = copies[final.findIndex(m => m.index === index)].id
      const original = prior.inputsById.get(id)
      if (original && original !== "dispatched" && !covered.has(original) && queued.get(original) === hash) prefix.set(original, item)
    } else {
      if (index < (prior.historyUserCount ?? 0) && prior.sent?.hashes.includes(hash)) continue
      const matches = prior.active.filter(m => !covered.has(m) && queued.get(m) === hash)
      if (matches.length === 1) prefix.set(matches[0], item)
    }
  }
  return prefix
}

/** Called only on a successful startup yielding to a steer before proc.prompt.
 * A hard reset or revert clears the token; an interruption invalidates it. */
export function retainHandoffInputs(session: BridgeSession, input: PromptInput): void {
  const batch = pending.get(session)
  if (batch?.checkpointID && batch.token === input.batch && batch.checkpointID === input.checkpoint?.id &&
    batch.generation + 1 === session.startGeneration && batch.interrupt === session.interruptGeneration &&
    session.pendingFreshHandoff && session.startupSteers?.size && !session.resetLock) {
    batch.generation = session.startGeneration
  }
}

/** Same part order as V2's userContent: expanded skills, text, then hydrated attachments. */
function promotedUser(msg: Promoted): User {
  const content: User["content"] = []
  if (msg.type !== "user") return { role: "user", content: [{ type: "text", text: msg.text }] }
  for (const skill of msg.skills ?? []) {
    if (skill.text) content.push({ type: "text", text: skill.text })
  }
  if (msg.text) content.push({ type: "text", text: msg.text })
  for (const file of msg.files ?? []) {
    if (typeof file.data !== "string") throw new Error(COMPACTED_INPUT_ERROR)
    if (file.mime === "text/plain" || file.mime === "application/x-directory") {
      const label = file.mime === "text/plain" ? "file" : "directory"
      const name = file.name ?? (file.source?.type === "uri" ? file.source.uri : "inline attachment")
      const description = file.description ? `\nDescription: ${file.description}` : ""
      const text = Buffer.from(file.data, "base64").toString("utf8")
      content.push({ type: "text", text: `\n\nAttached ${label}: ${name}${description}\n\n${text}` })
    } else content.push({ type: "file", mediaType: file.mime, filename: file.name, data: `data:${file.mime};base64,${file.data}` })
  }
  return { role: "user", content }
}

function matchMedia(prompt: LanguageModelV3Prompt, origins: Origins): ToolMediaOrigins {
  const carriers = new Map<number, (string | undefined)[]>()
  const known = new Set(origins.media.map(f => f.hash))
  const lastAssistant = prompt.findLastIndex(m => m.role === "assistant")
  for (let i = 1; i < prompt.length; i++) {
    const msg = prompt[i]
    if (msg.role !== "user" || prompt[i - 1].role !== "tool" || !isSyntheticToolResultMediaMessage(msg)) continue
    if (i <= lastAssistant) {
      carriers.set(i, []) // historical tool files are never included in a text handoff
      continue
    }
    if (!origins.media.length) continue
    if (origins.users.length) {
      const hash = userHash(msg)
      const matchingUsers = origins.users.filter(u => !u.beforeTools && u.hash === hash).length
      if (matchingUsers && prompt.slice(i).filter(m => m.role === "user" && userHash(m) === hash).length <= matchingUsers) continue
    }
    const eligible = new Set(mediaCandidates(prompt, i))
    const lifted = origins.media.filter(f => eligible.has(f.id))
    const hashes = msg.content.slice(1).map(p => p.type === "file" ? fileHash(p.data) : "")
    if (!lifted.length && !hashes.some(hash => known.has(hash))) continue
    const owners = hashes.map((hash, index) => {
      const matches = lifted.filter(f => f.hash === hash)
      if (!matches.length) return
      // A partial set of identical copies cannot distinguish their calls.
      if (matches.some(f => f.id !== matches[0].id) &&
        matches.length > hashes.slice(index).filter(h => h === hash).length) return
      return lifted.splice(lifted.indexOf(matches[0]), 1)[0].id
    })
    // A file from a filtered call is never a replacement for a sibling's file.
    const replacements = hashes.flatMap((hash, k) => known.has(hash) ? [] : [k])
    if (lifted.length && lifted.length === replacements.length && lifted.every(f => f.id === lifted[0].id)) {
      for (const k of replacements) owners[k] = lifted[0].id
    }
    carriers.set(i, owners)
  }
  return carriers
}

function legacyCheckpoint(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === PRIOR_CHECKPOINT || trimmed === PRIOR_SUMMARY || trimmed.startsWith(`${PRIOR_SUMMARY}\n`) ||
    parseOpenCodeCheckpoint(text) !== undefined
}

function validOrigins(value: unknown): value is Origin[] {
  return Array.isArray(value) && value.every(v => typeof v?.id === "string" && typeof v.hash === "string")
}

/** Match from the end: if a later hook drops a checkpoint while keeping a user's
 * verbatim copy, the sole remaining copy still belongs to the user. */
function matchUsers(
  messages: LanguageModelV3Prompt, origins: Origins, boundary: number, checkpointID?: string,
  sentBeforeTools?: ReadonlySet<string>,
) {
  const users = origins.users.filter(u => !u.beforeTools)
  const matches = new Map<number, Origin>()
  for (let i = messages.length - 1; i >= 0 && (users.length || sentBeforeTools); i--) {
    const msg = messages[i]
    if (msg.role !== "user") continue
    const first = msg.content[0]
    if (i < boundary && !(first?.type === "text" && first.text.trimStart().startsWith(OPEN))) continue
    const hash = userHash(msg)
    const match = users.findLastIndex(u => u.hash === hash)
    if (match >= 0) matches.set(i, users.splice(match, 1)[0])
    else if (sentBeforeTools && i >= boundary) {
      const sent = origins.users.find(u => u.beforeTools && u.hash === hash && sentBeforeTools.has(u.id))
      if (sent) matches.set(i, sent)
    }
  }
  // A later plugin may edit the wrapper. Infer its position only when all
  // other origins already match; a user's verbatim copy keeps its own ID.
  if (checkpointID && users.some(u => u.id === checkpointID)) {
    const unmatched = messages.filter((m, i) => m.role === "user" && !matches.has(i) &&
      m.content[0]?.type === "text" && m.content[0].text.trimStart().startsWith(OPEN))
    if (unmatched.length) {
      if (unmatched.length !== 1 || unmatched[0] !== messages[0] || users.length !== 1 ||
        origins.users[0].id !== checkpointID) throw new Error(COMPACTED_INPUT_ERROR)
      matches.set(0, users[0])
    }
  }
  // Fewer copies survived than there are sources with this body. Preserve
  // the SDK content, but no particular user ID can authorize cancellation.
  const ambiguous = new Set(users.filter(u => u.id !== checkpointID).map(u => u.hash))
  for (const [i, origin] of matches) {
    if (origin.id !== checkpointID && ambiguous.has(origin.hash)) matches.delete(i)
  }
  return matches
}

function hasAssistantHint(prompt: LanguageModelV3Prompt, hint: Origin, context: Context | undefined) {
  const last = prompt.at(-1)
  if (last?.role !== "assistant" || last.content.length !== 1 || last.content[0].type !== "text" ||
    digest(last.content[0].text) !== hint.hash) return false
  const anchor = context?.findLast(m => m.type === "user" || m.type === "skill" || m.type === "synthetic" ||
    m.type === "compaction" || (m.type === "assistant" && (m.content?.length || m.finish)))
  return anchor && (anchor.id === hint.id || (anchor.type === "assistant" &&
    anchor.content?.some(p => p.type === "tool" && p.id === hint.id)))
}

/** Final SDK parts win. Only a confirmed checkpoint can hide a previously admitted batch. */
export async function resolvePromptInput(
  options: LanguageModelV3CallOptions, sessionID: string, readContext: () => Promise<Context | undefined>,
  session?: BridgeSession,
): Promise<PromptInput> {
  const raw = options.providerOptions?.[ACP_PROVIDER_ID]?.antigravityAcpInput as Origins | undefined
  const origins = raw?.sessionID === sessionID && validOrigins(raw.users) && validOrigins(raw.media) ? raw : undefined
  const ids = origins?.toolResultIds
  const toolResultIds = Array.isArray(ids) && ids.every(id => typeof id === "string" && id.length > 0)
    ? new Set(ids) : undefined
  const restart = isSyntheticRestartAfterError(options.prompt)
  const batch = session?.sessionID === sessionID ? currentBatch(session) : undefined
  const possibleCheckpoint = options.prompt.some(m => {
    const first = m.role === "user" && m.content[0]
    return first && first.type === "text" && [OPEN, PRIOR_SUMMARY, PRIOR_CHECKPOINT].some(
      prefix => first.text.trimStart().startsWith(prefix))
  })
  const read = session?.sessionID === sessionID && origins ? preparing.get(session) : undefined
  const prepared = session && read && !read.loading && read.generation === session.startGeneration &&
    read.interrupt === session.interruptGeneration ? read : undefined
  if (prepared && session) preparing.delete(session)
  const preparedID = prepared?.checkpointID && origins?.users.some(u => u.id === prepared.checkpointID)
    ? prepared.checkpointID : undefined
  const needsContext = possibleCheckpoint || restart || origins?.assistantHint || session?.activeTurn?.awaitingSteer ||
    (!batch && origins?.users.length && (!session || session.activeTurn) && options.prompt.at(-1)?.role === "user")
  const cached = !possibleCheckpoint || preparedID ? prepared?.window?.deref() : undefined
  const tailID = origins?.users.at(-1)?.id
  const sameWindow = !tailID || tailID === preparedID || cached?.findLast(m => m.id === tailID)
  const snapshot = sameWindow ? cached : undefined
  const context = snapshot ?? (needsContext ? await readContext().catch(() => undefined) : undefined)
  options.abortSignal?.throwIfAborted()
  const completed = context?.findLast((m): m is SessionMessage.CompactionCompleted =>
    m.type === "compaction" && m.status === "completed" && m.native?.messages === undefined)
  if (preparedID && completed && preparedID !== completed.id) throw new Error(COMPACTED_INPUT_ERROR)
  const prompt = origins?.assistantHint && hasAssistantHint(options.prompt, origins.assistantHint,
    context ?? (batch && !batch.checkpointID ? [...batch.inputs.values()] : undefined))
    ? options.prompt.slice(0, -1) : options.prompt
  const media = origins && matchMedia(prompt, origins)
  const messages = prompt.filter((m, i) => {
    if (m.role === "system") return false
    if (media) return !media.has(i)
    return !(isSyntheticToolResultMediaMessage(m) && mediaCandidates(prompt, i).length)
  })
  const active: User[] = []
  const boundary = messages.findLastIndex(m => m.role !== "user") + 1
  const history: LanguageModelV3Prompt = messages.slice(0, boundary)
  let historyUserCount = history.filter(m => m.role === "user").length
  const historyOrigins = origins?.users.filter(o => o.beforeTools)
  const checkpointID = completed?.id ?? preparedID ?? (!context ? session?.compaction?.observedID : undefined)
  const prior = session && dispatched.get(session)
  const paused = isWaitingForHost(session?.activeTurn)
  const sent = session?.activeTurn && sentPrefix.get(session.activeTurn)
  const prefix = sent && session?.activeTurn?.awaitingSteer && !origins?.users.some(u => u.id) &&
    !possibleCheckpoint && historyUserCount >= sent.offset ? sent.hashes.slice(historyUserCount - sent.offset) : undefined
  let matched = 0
  let ambiguousPrefix = false
  if (prefix?.length && boundary < messages.length) {
    while (matched < prefix.length && boundary + matched < messages.length &&
      userHash(messages[boundary + matched] as User) === prefix[matched]) matched++
    ambiguousPrefix = matched > 0 && (matched < prefix.length || boundary + matched === messages.length)
  }
  const users = origins && matchUsers(messages, origins, boundary, checkpointID, paused ? prior : undefined)
  // OpenCode may omit an empty steered assistant. A paused host step is
  // still the original turn; only a separate turn can retry the same ID.
  const hasNewId = prior && users && [...users].some(([i, { id }]) =>
    i >= boundary && id && !prior.has(id) && id !== checkpointID)
  const inputsById = new Map<string, User | "dispatched" | undefined>()
  for (const origin of origins?.users ?? []) {
    if (!origin.beforeTools && origin.id && origin.id !== checkpointID) inputsById.set(origin.id, undefined)
  }
  let checkpoint: Checkpoint | undefined
  let canSteer = false
  const steerable = new Set<User>()
  let syntheticRestart = false
  const add = (msg: User, id?: string, type?: string) => {
    if (!msg.content.some(p => p.type === "file" || p.text.trim())) return
    active.push(msg)
    if (id) inputsById.set(id, msg)
    if (type === "user" || (!type && !raw)) {
      canSteer = true
      steerable.add(msg)
    }
  }

  for (const [i, msg] of messages.entries()) {
    if (msg.role !== "user" || (i < boundary && !possibleCheckpoint)) continue
    const first = msg.content[0]
    const text = first?.type === "text" ? first.text : undefined
    const wrapper = text?.trimStart().startsWith(OPEN)
    if (i < boundary && !wrapper) continue
    const id = users?.get(i)?.id
    const source = id === completed?.id && completed ? completed :
      id ? context?.findLast(m => m.id === id) ?? batch?.inputs.get(id) : undefined
    if (text && possibleCheckpoint && !checkpoint && (!source || source === completed)) {
      // A complete legacy wrapper may delimit history. Only an exact stored
      // message ID can signal adoption or recover hidden input.
      const literal = !source && context?.some(m =>
        (m.type === "user" || m.type === "synthetic" || m.type === "skill") && m.text === text)
      const end = wrapper ? text.lastIndexOf(CLOSE) : -1
      if (wrapper && ((origins && i === 0 && id !== "" && !source && completed && !literal) ||
        (id && id === checkpointID && end < 0))) {
        throw new Error(COMPACTED_INPUT_ERROR)
      }
      const known = end >= 0 && source === completed ? completed : undefined
      const observed = end >= 0 && id && !context && (id === checkpointID ||
        (!batch?.draft && id === batch?.checkpointID))
      const legacy = !known && !observed && !literal && i === 0 && (!raw
        ? legacyCheckpoint(text)
        : id === "" && completed && parseOpenCodeCheckpoint(text)?.summary === completed.summary.trim())
      if (known || observed || legacy) {
        checkpoint = known ? { id: known.id, completed: known } : observed ? { id } : {}
        const cutoff = end < 0 ? text.length : end + CLOSE.length
        const historyText = wrapper ? checkpointHandoffText(text, known?.summary) : text.slice(0, cutoff)
        const entry: User = { role: "user", content: [{ type: "text", text: historyText }] }
        checkpoint.message = entry
        if (known && i === 0 && msg.content.length === 1 && cutoff === text.length &&
          origins?.users[0]?.id === known.id && origins.users[0].hash === userHash(msg)) {
          checkpoint.replyID = origins.checkpointReplyID
        }
        if (i < boundary) history[i] = entry
        else {
          history.push(entry)
          const content = msg.content.slice(1)
          if (text.slice(cutoff).trim()) content.unshift({ type: "text", text: text.slice(cutoff).trimStart() })
          add({ role: "user", content })
        }
        continue
      }
    }
    if (i < boundary) continue
    if (ambiguousPrefix || i < boundary + matched) {
      historyUserCount++
      history.push(msg)
      continue
    }
    if ((paused || hasNewId) && id && prior?.has(id)) {
      historyUserCount++
      history.push(msg)
      inputsById.set(id, "dispatched")
      continue
    }
    if (!raw && (boundary > 0 || checkpoint) && isSyntheticSystemUpdateMessage(msg) &&
      !context?.some(m => m.type === "user" && m.text === text)) continue
    if (restart && i === messages.length - 1) syntheticRestart = source?.type === "synthetic" || (!origins && !context)
    add(msg, id, source?.type)
  }

  // Unescaped role labels in the transcript never supply input. A normal
  // dispatch consumes the snapshot too, including messages a later hook removed.
  const current = batch && session && currentBatch(session) === batch
  if (current && possibleCheckpoint && context) bindAdoption(batch, context)
  if (current && batch.checkpointID && batch.checkpointID === completed?.id &&
    possibleCheckpoint && !checkpoint?.id && !boundary) throw new Error(COMPACTED_INPUT_ERROR)
  const recover = current && batch.checkpointID && batch.checkpointID === checkpoint?.id && boundary === 0
  if (recover) {
    const recovered: User[] = []
    const draft = (batch.draft?.messages as SessionRequestMessage[] | undefined)?.filter(msg =>
      msg?.role === "user" && msg.id && batch.inputs.has(msg.id) &&
      msg.metadata?.source !== ACP_NOTICE_METADATA_SOURCE && msg.metadata?.notice !== "instructions")
    if (draft) batch.draft = { messages: draft }
    for (const msg of draft ?? batch.inputs.values()) {
      if (!msg.id || prior?.has(msg.id) || inputsById.has(msg.id)) continue
      const user = "role" in msg ? toUser(msg) : promotedUser(msg)
      if (!user.content.some(p => p.type === "file" || p.text.trim())) continue
      recovered.push(user)
      inputsById.set(msg.id, user)
      if (batch.inputs.get(msg.id)?.type === "user") {
        canSteer = true
        steerable.add(user)
      }
    }
    active.unshift(...recovered)
  }
  const consume = current && (recover || (!batch.checkpointID && (!checkpoint || checkpoint.id === batch.previousID)))
  if (consume) for (const id of batch.inputs.keys()) if (!inputsById.has(id)) inputsById.set(id, undefined)
  return {
    prompt: [...history, ...active], active, canSteer, steerable, activeUserCount: active.length,
    hasHistory: history.length > 0, inputsById, syntheticRestart: syntheticRestart && active.length === 1,
    media, toolResultIds, checkpoint, context, historyOrigins, historyUserCount, sent, ambiguousPrefix,
    batch: consume ? batch.token : undefined,
  }
}
