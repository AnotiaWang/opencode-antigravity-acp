import { createHash } from "node:crypto"
import { stripUnsafeInternalLines, UNSAFE_INTERNAL_SIGNATURE } from "./history-sanitizer.js"

export const API_INSTRUCTION_KEY_PREFIX = "api/"

export type ApiInstructionHashes = Readonly<Record<string, string>>

const API_INSTRUCTION_CLOSE = "\n</context>"

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function apiInstructionOpening(key: string): string {
  return `<context key="${key}">\n`
}

function sanitizeApiInstructionText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  return UNSAFE_INTERNAL_SIGNATURE.test(trimmed)
    ? stripUnsafeInternalLines(trimmed)
    : trimmed
}

/**
 * Formats an API instruction entry value using OpenCode's exact serialization:
 * strings verbatim, structured JSON pretty-printed with 2-space indent.
 */
export function formatApiInstructionValue(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/**
 * Renders one API-managed instruction entry in OpenCode's exact `<context>`
 * envelope so snapshots from `input.system` and live reads from
 * `session.instructions.entry.list` compare identically with zero false diffs.
 */
export function renderApiInstructionBlock(key: string, value: unknown): string {
  if (UNSAFE_INTERNAL_SIGNATURE.test(key)) return ""
  const text = formatApiInstructionValue(value)
  if (!text?.trim()) return ""
  const body = UNSAFE_INTERNAL_SIGNATURE.test(text) ? sanitizeApiInstructionText(text) : text
  return body ? `${apiInstructionOpening(key)}${body}${API_INSTRUCTION_CLOSE}` : ""
}

/**
 * Extracts ONLY `api/*` session instruction entries from OpenCode's
 * `input.system` parts (`metadata.experimental.instructions`), keyed by the
 * logical entry key (without the `"api/"` prefix). Every `core/*` key is
 * ignored so Thin ACP stays free of OpenCode's built-in harness prompts.
 */
export function extractApiInstructionsFromSystem(
  system: readonly unknown[],
): ReadonlyMap<string, string> {
  const entries = new Map<string, string>()
  if (!Array.isArray(system)) return entries

  for (const part of system) {
    if (!part || typeof part !== "object") continue
    const instructions = (
      part as { readonly metadata?: { readonly experimental?: { readonly instructions?: unknown } } }
    ).metadata?.experimental?.instructions
    if (!Array.isArray(instructions)) continue
    for (const entry of instructions) {
      if (!entry || typeof entry !== "object") continue
      const rec = entry as { readonly key?: unknown; readonly text?: unknown }
      if (typeof rec.key !== "string" || !rec.key.startsWith(API_INSTRUCTION_KEY_PREFIX)) continue
      const logicalKey = rec.key.slice(API_INSTRUCTION_KEY_PREFIX.length).trim()
      if (!logicalKey || UNSAFE_INTERNAL_SIGNATURE.test(logicalKey)) continue
      if (typeof rec.text !== "string") continue
      const text = rec.text.trim()
      const opening = apiInstructionOpening(logicalKey)
      const sanitized = text.startsWith(opening) && text.endsWith(API_INSTRUCTION_CLOSE)
        ? renderApiInstructionBlock(logicalKey, text.slice(opening.length, -API_INSTRUCTION_CLOSE.length))
        : sanitizeApiInstructionText(text)
      if (!sanitized) continue
      entries.set(logicalKey, sanitized)
    }
  }

  return sortApiInstructionMap(entries)
}

/**
 * Normalizes the response payload of `ctx.session.instructions.entry.list`
 * (`{ key, value }[]`) into a sorted `Map<key, renderedContextBlock>`.
 */
export function normalizeApiInstructionEntries(
  rawEntries: readonly unknown[],
): ReadonlyMap<string, string> {
  const entries = new Map<string, string>()
  if (!Array.isArray(rawEntries)) return entries

  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue
    const rec = item as { readonly key?: unknown; readonly value?: unknown }
    if (typeof rec.key !== "string") continue
    const rawKey = rec.key.trim()
    const logicalKey = rawKey.startsWith(API_INSTRUCTION_KEY_PREFIX)
      ? rawKey.slice(API_INSTRUCTION_KEY_PREFIX.length).trim()
      : rawKey
    if (!logicalKey) continue
    if (rec.value === null || rec.value === undefined) continue
    const rendered = renderApiInstructionBlock(logicalKey, rec.value)
    if (!rendered) continue
    entries.set(logicalKey, rendered)
  }

  return sortApiInstructionMap(entries)
}

function sortApiInstructionMap(entries: ReadonlyMap<string, string>): Map<string, string> {
  const sorted = new Map<string, string>()
  for (const key of [...entries.keys()].sort()) {
    const value = entries.get(key)
    if (value !== undefined) sorted.set(key, value)
  }
  return sorted
}

/** Canonical deterministic fingerprint for a map of `api/*` instruction entries. */
export function apiInstructionsSignature(
  entries: ReadonlyMap<string, string> | undefined,
): string {
  if (!entries || entries.size === 0) return ""
  return [...entries.keys()]
    .sort()
    .map((key) => `${key}\0${entries.get(key) ?? ""}`)
    .join("\0")
}

/** Computes canonical per-key SHA-256 hashes for a normalized `api/*` map. */
export function hashApiInstructionEntries(
  entries: ReadonlyMap<string, string> | undefined,
): ApiInstructionHashes {
  if (!entries || entries.size === 0) return {}
  const hashes: Record<string, string> = {}
  for (const key of [...entries.keys()].sort()) {
    const text = entries.get(key)
    if (text) hashes[key] = sha256Hex(text)
  }
  return hashes
}

export function apiInstructionHashesEqual(
  a: ApiInstructionHashes | undefined,
  b: ApiInstructionHashes | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false
  }
  return true
}

/** Renders trimmed `api/*` entries in canonical key order, joined for prompt use. */
function renderSortedApiInstructionChunks(
  entries: ReadonlyMap<string, string> | undefined,
): string[] {
  if (!entries || entries.size === 0) return []
  const chunks: string[] = []
  for (const key of [...entries.keys()].sort()) {
    const text = entries.get(key)?.trim()
    if (text) chunks.push(text)
  }
  return chunks
}

/**
 * Renders the full `api/*` instruction set for `_meta.antigravity.systemPrompt.append`.
 * Returns `undefined` when empty.
 */
export function renderApiInstructionsAppend(
  entries: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const chunks = renderSortedApiInstructionChunks(entries)
  return chunks.length > 0 ? chunks.join("\n\n") : undefined
}

/**
 * Conservative fallback that renders all current `api/*` entries as a
 * superseding refresh ONLY when a legacy session without a recorded `S0`
 * `systemPrompt.append` baseline goes through compaction. Normal sessions with
 * a recorded `S0` baseline use `buildApiInstructionsDeltaFromHashes(S0, live)`
 * instead so unchanged entries already in `agy`'s system prompt are never
 * duplicated.
 */
export function buildApiInstructionsBaseline(
  entries: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const chunks = renderSortedApiInstructionChunks(entries)
  if (chunks.length === 0) return undefined
  return [
    "The following host context was restored after compaction and supersedes any earlier copies:",
    "",
    chunks.join("\n\n"),
  ].join("\n")
}

function formatApiInstructionEntryDelta(
  key: string,
  hadPrevious: boolean,
  nextText: string | undefined,
): string {
  if (nextText === undefined) {
    return `The context under "${key}" no longer applies. Disregard it.`
  }
  if (!hadPrevious) {
    return nextText
  }
  return `The context under "${key}" changed and supersedes the previous value:\n${nextText}`
}

/**
 * Computes a concise mid-session delta message describing only added, changed,
 * or removed `api/*` entries since `previous`, using OpenCode's native update
 * wording so live ACP sessions stay aligned without tearing down the session.
 */
export function buildApiInstructionsDelta(
  previous: ReadonlyMap<string, string> | undefined,
  current: ReadonlyMap<string, string>,
): string | undefined {
  const prev = previous ?? new Map<string, string>()
  const allKeys = new Set<string>([...prev.keys(), ...current.keys()])
  const chunks: string[] = []

  for (const key of [...allKeys].sort()) {
    const prevText = prev.get(key)
    const nextText = current.get(key)
    if (prevText === nextText) continue
    chunks.push(formatApiInstructionEntryDelta(key, prevText !== undefined, nextText))
  }

  return chunks.length > 0 ? chunks.join("\n\n") : undefined
}

/**
 * Computes the exact same concise delta message as `buildApiInstructionsDelta`,
 * comparing `current` against previously delivered per-key SHA-256 hashes so
 * callers can persist minimal fingerprints without storing instruction bodies.
 */
export function buildApiInstructionsDeltaFromHashes(
  previousHashes: ApiInstructionHashes | undefined,
  current: ReadonlyMap<string, string>,
): string | undefined {
  const prev = previousHashes ?? {}
  const allKeys = new Set<string>([...Object.keys(prev), ...current.keys()])
  const chunks: string[] = []

  for (const key of [...allKeys].sort()) {
    const prevHash = Object.hasOwn(prev, key) ? prev[key] : undefined
    const nextText = current.get(key)
    const nextHash = nextText ? sha256Hex(nextText) : undefined
    if (prevHash === nextHash) continue
    chunks.push(formatApiInstructionEntryDelta(key, prevHash !== undefined, nextText))
  }

  return chunks.length > 0 ? chunks.join("\n\n") : undefined
}

/**
 * Builds a concise, host-agnostic post-compaction reminder for `api/*` keys
 * that were already delivered in `S0` (`systemPrompt.append`) and remained
 * unchanged across compaction. Avoids duplicating full `<context>` bodies
 * while prompting models to re-check host instructions that require re-reading
 * after summarization.
 */
export function buildPostCompactionApiReminder(
  previousHashes: ApiInstructionHashes | undefined,
  current: ReadonlyMap<string, string>,
): string | undefined {
  if (!previousHashes || current.size === 0) return undefined
  const unchangedKeys: string[] = []
  for (const key of [...current.keys()].sort()) {
    const prevHash = Object.hasOwn(previousHashes, key) ? previousHashes[key] : undefined
    if (!prevHash) continue
    const nextText = current.get(key)
    if (nextText && sha256Hex(nextText) === prevHash) {
      unchangedKeys.push(key)
    }
  }
  if (unchangedKeys.length === 0) return undefined
  const listed = unchangedKeys.map((key) => `"${key}"`).join(", ")
  return `Context was compacted. Earlier host <context> instructions in your system prompt (${listed}) still apply—re-read any referenced entries or tools required after summarization.`
}

/**
 * Returns true when a `session.instructions.updated` event's `delta` object
 * contains at least one `api/*` instruction key.
 */
export function hasApiInstructionDelta(delta: unknown): boolean {
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) return false
  for (const key of Object.keys(delta as Record<string, unknown>)) {
    if (key.startsWith(API_INSTRUCTION_KEY_PREFIX)) return true
  }
  return false
}
