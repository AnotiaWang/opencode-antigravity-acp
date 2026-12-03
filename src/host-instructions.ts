import { stripUnsafeInternalLines, UNSAFE_INTERNAL_SIGNATURE } from "./history-sanitizer.js"

export const API_INSTRUCTION_KEY_PREFIX = "api/"

const API_INSTRUCTION_CLOSE = "\n</context>"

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

/**
 * Renders the full `api/*` instruction set for `_meta.antigravity.systemPrompt.append`.
 * Returns `undefined` when empty.
 */
export function renderApiInstructionsAppend(
  entries: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (!entries || entries.size === 0) return undefined
  const chunks: string[] = []
  for (const key of [...entries.keys()].sort()) {
    const text = entries.get(key)?.trim()
    if (text) chunks.push(text)
  }
  return chunks.length > 0 ? chunks.join("\n\n") : undefined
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
    if (nextText === undefined) {
      chunks.push(`The context under "${key}" no longer applies. Disregard it.`)
    } else if (prevText === undefined) {
      chunks.push(nextText)
    } else {
      chunks.push(
        `The context under "${key}" changed and supersedes the previous value:\n${nextText}`,
      )
    }
  }

  return chunks.length > 0 ? chunks.join("\n\n") : undefined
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
