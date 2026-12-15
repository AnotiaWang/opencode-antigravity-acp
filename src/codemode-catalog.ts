import { createHash } from "node:crypto"

export const CODEMODE_BRIDGE_HEADER =
  "Note: In the `# Code Mode` section below, `execute` refers to the `oc` MCP server's `execute` tool, and `search(...)` is a global helper function called inside `execute`."

export interface CodeModeCatalogNamespaceFingerprint {
  readonly name: string
  readonly hash: string
}

export interface CodeModeCatalogFingerprint {
  readonly hash: string
  readonly namespaces: Readonly<Record<string, CodeModeCatalogNamespaceFingerprint>>
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

const SESSION_MOVE_LINE_RE = /\bsession[._]move\b/i
const STANDALONE_SESSION_MOVE_RE = /\bsession_move\b|\btools\.opencode\.session[._]move\b/i
const NAMESPACE_COUNT_HEADER_RE = /^- ([A-Za-z0-9_@./-]+)\s+\((\d+)(?:\s+tools?)?[^)]*\)/
const NAMESPACE_COLON_HEADER_RE = /^- ([A-Za-z0-9_@./-]+):(?:\s|$)/
const TOOLS_HEADING_RE = /^##\s+.*\b(?:tools?|namespaces?)\b/i
const MARKDOWN_HEADING_RE = /^#{1,6}\s/
const TOOL_BULLET_LINE_RE = /^(?:[ \t]+)-\s+/
const UNINDENTED_SIGNATURE_CLOSER_RE = /^[}\])]/
const MAX_SUMMARY_NAMESPACES = 20

/**
 * Normalizes a Code Mode namespace or MCP server name for case- and
 * separator-insensitive matching (e.g. `my-mcp` vs `my_mcp` vs `My.MCP`).
 */
export function normalizeCodeModeNamespace(name: string): string {
  const collapsed = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
  const stripped = collapsed.replace(/^-+|-+$/g, "")
  return stripped || name.trim().toLowerCase()
}

/**
 * Extracts ONLY the `core/codemode` dynamic catalog text from OpenCode's
 * `input.system` parts (before `input.system = []`), ignoring every other
 * instruction key (`core/agent`, `core/instructions`, `core/environment`, etc.)
 * so Thin ACP stays completely free of outer-harness prompt injection.
 */
export function extractCoreCodeModeCatalog(system: readonly unknown[]): string | undefined {
  if (!Array.isArray(system)) return undefined
  const chunks: string[] = []
  for (const part of system) {
    if (!part || typeof part !== "object") continue
    const instructions = (
      part as { readonly metadata?: { readonly experimental?: { readonly instructions?: unknown } } }
    ).metadata?.experimental?.instructions
    if (!Array.isArray(instructions)) continue
    for (const entry of instructions) {
      if (!entry || typeof entry !== "object") continue
      const rec = entry as { readonly key?: unknown; readonly text?: unknown }
      if (rec.key !== "core/codemode") continue
      if (typeof rec.text !== "string") continue
      const trimmed = rec.text.trim()
      if (trimmed.length > 0) chunks.push(trimmed)
    }
  }
  if (chunks.length === 0) return undefined
  return chunks.join("\n\n")
}

interface ParsedNamespaceHeader {
  readonly name: string
  readonly normalizedName: string
  readonly count?: number
}

function parseNamespaceHeader(
  line: string,
  inToolsSection: boolean,
  hasToolsHeading: boolean,
): ParsedNamespaceHeader | undefined {
  if (hasToolsHeading && !inToolsSection) return undefined
  const countMatch = NAMESPACE_COUNT_HEADER_RE.exec(line)
  if (countMatch) {
    return {
      name: countMatch[1],
      normalizedName: normalizeCodeModeNamespace(countMatch[1]),
      count: Number.parseInt(countMatch[2], 10),
    }
  }
  const colonMatch = NAMESPACE_COLON_HEADER_RE.exec(line)
  if (colonMatch) {
    return {
      name: colonMatch[1],
      normalizedName: normalizeCodeModeNamespace(colonMatch[1]),
    }
  }
  return undefined
}

function isIndentedChildLine(line: string): boolean {
  return line.startsWith("  ") || line.startsWith("\t")
}

interface SignatureScanState {
  depth: number
  inBlockComment: boolean
}

/**
 * Tracks unbalanced TypeScript signature delimiters (`{`, `(`, `[`) and block
 * comments across multi-line tool signatures emitted by OpenCode Code Mode
 * (where nested property lines share the 2-space indent of `  - tools.ns.fn({`
 * and closing `}): Promise<...>` / `}>` lines sit at column 0).
 */
function advanceSignatureScan(line: string, state: SignatureScanState): void {
  let quote: string | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    const next = line[i + 1]
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false
        i++
      }
      continue
    }
    if (quote) {
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === quote) {
        quote = undefined
      }
      continue
    }
    if (ch === "/" && next === "/") {
      break
    }
    if (ch === "/" && next === "*") {
      state.inBlockComment = true
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      continue
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      state.depth++
    } else if (ch === "}" || ch === ")" || ch === "]") {
      if (state.depth > 0) state.depth--
    }
  }
}

function splitNamespaceToolEntries(children: readonly string[]): string[][] {
  const entries: string[][] = []
  let current: string[] | undefined
  const scan: SignatureScanState = { depth: 0, inBlockComment: false }

  for (const child of children) {
    const startsNewBullet =
      !scan.inBlockComment && scan.depth === 0 && TOOL_BULLET_LINE_RE.test(child)
    if (startsNewBullet || !current) {
      current = [child]
      entries.push(current)
      scan.depth = 0
      scan.inBlockComment = false
    } else {
      current.push(child)
    }
    advanceSignatureScan(child, scan)
  }

  return entries
}

function adjustNamespaceHeaderCounts(
  header: string,
  removedCount: number,
): { readonly line: string; readonly remainingTotal?: number } {
  if (removedCount <= 0) return { line: header }
  const match =
    /^(- [^\s(:]+\s+\()(\d+)(\s+tools?)?(?:(,\s*)(\d+)(\s+shown))?(\).*)$/i.exec(header)
  if (!match) return { line: header }
  const [, prefix, totalStr, toolWord, commaSep, shownStr, shownWord, suffix] = match
  const nextTotal = Math.max(0, Number.parseInt(totalStr, 10) - removedCount)
  let nextToolWord = ""
  if (toolWord) {
    const idx = toolWord.search(/tool/i)
    nextToolWord = `${toolWord.slice(0, idx)}${nextTotal === 1 ? "tool" : "tools"}`
  }
  let shownPart = ""
  if (commaSep && shownStr && shownWord) {
    const nextShown = Math.max(0, Number.parseInt(shownStr, 10) - removedCount)
    shownPart = `${commaSep}${nextShown === 0 ? "none" : nextShown}${shownWord}`
  }
  return {
    line: `${prefix}${nextTotal}${nextToolWord}${shownPart}${suffix}`,
    remainingTotal: nextTotal,
  }
}

export interface FilterCodeModeCatalogOptions {
  readonly excludedNamespaces: ReadonlySet<string>
  /** Strips `session.move` / `session_move` inside `opencode` so `agy`'s cwd cannot desync. Defaults to `true`. */
  readonly stripSessionMove?: boolean
}

/**
 * Filters a raw `core/codemode` catalog for forwarding to `agy acp`:
 * - Drops `- <ns> (...)` + indented `  - ...` blocks whose normalized name is in `excludedNamespaces`.
 * - Within the `opencode` namespace, strips ONLY `session.move` / `session_move` lines
 *   (preserving `session.search`, `session.read`, `session.rename`, `worktree_*`, `models`, `*_mcp_resource`).
 * - Prepends a crisp 1-line bridge header clarifying that `` `execute` `` maps to `oc`'s `execute` tool.
 * - Returns `""` when the catalog is empty or all parsed namespaces were filtered out.
 */
export function filterCodeModeCatalog(
  rawCatalog: string,
  opts: FilterCodeModeCatalogOptions,
): string {
  const trimmed = rawCatalog.trim()
  if (!trimmed) return ""

  const stripSessionMove = opts.stripSessionMove ?? true
  const excluded = new Set<string>()
  for (const name of opts.excludedNamespaces) {
    const norm = normalizeCodeModeNamespace(name)
    if (norm) excluded.add(norm)
  }

  const lines = trimmed.split(/\r?\n/)
  const hasToolsHeading = lines.some((l) => TOOLS_HEADING_RE.test(l))
  let inToolsSection = !hasToolsHeading

  let totalNamespacesSeen = 0
  let keptNamespaces = 0
  const outputLines: string[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith("## ")) {
      inToolsSection = TOOLS_HEADING_RE.test(line)
      outputLines.push(line)
      i++
      continue
    }

    const ns = parseNamespaceHeader(line, inToolsSection, hasToolsHeading)
    if (ns) {
      totalNamespacesSeen++
      const children: string[] = []
      const scan: SignatureScanState = { depth: 0, inBlockComment: false }
      i++
      while (i < lines.length) {
        const candidate = lines[i]
        if (scan.depth === 0 && !scan.inBlockComment) {
          if (MARKDOWN_HEADING_RE.test(candidate)) break
          if (parseNamespaceHeader(candidate, inToolsSection, hasToolsHeading)) break
        }
        if (candidate.trim() === "") {
          if (scan.depth === 0 && !scan.inBlockComment) break
          children.push(candidate)
          i++
          continue
        }
        const belongs =
          isIndentedChildLine(candidate) ||
          (children.length > 0 &&
            (scan.depth > 0 ||
              scan.inBlockComment ||
              UNINDENTED_SIGNATURE_CLOSER_RE.test(candidate)))
        if (!belongs) break
        children.push(candidate)
        advanceSignatureScan(candidate, scan)
        i++
      }

      if (excluded.has(ns.normalizedName)) {
        continue
      }

      if (stripSessionMove && ns.normalizedName === "opencode") {
        const entries = splitNamespaceToolEntries(children)
        const keptChildren: string[] = []
        let strippedTools = 0

        for (const entry of entries) {
          if (entry.length > 0 && SESSION_MOVE_LINE_RE.test(entry[0])) {
            strippedTools++
            continue
          }
          keptChildren.push(...entry)
        }

        if (strippedTools > 0) {
          const adjusted = adjustNamespaceHeaderCounts(line, strippedTools)
          const allChildrenRemoved = children.length > 0 && keptChildren.length === 0
          if (
            adjusted.remainingTotal === 0 ||
            (adjusted.remainingTotal === undefined && allChildrenRemoved)
          ) {
            continue
          }
          keptNamespaces++
          outputLines.push(adjusted.line, ...keptChildren)
          continue
        }
      }

      keptNamespaces++
      outputLines.push(line, ...children)
      continue
    }

    if (stripSessionMove && STANDALONE_SESSION_MOVE_RE.test(line)) {
      const scan: SignatureScanState = { depth: 0, inBlockComment: false }
      advanceSignatureScan(line, scan)
      i++
      while (i < lines.length && (scan.depth > 0 || scan.inBlockComment)) {
        advanceSignatureScan(lines[i], scan)
        i++
      }
      continue
    }

    outputLines.push(line)
    i++
  }

  if (totalNamespacesSeen > 0 && keptNamespaces === 0) {
    return ""
  }

  const body = outputLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  if (!body) return ""
  if (body.startsWith(CODEMODE_BRIDGE_HEADER)) return body
  return `${CODEMODE_BRIDGE_HEADER}\n\n${body}`
}

/**
 * Builds a compact 1-line fallback summary of available Code Mode namespaces
 * (e.g. `Available Code Mode namespaces: figma (50), openchamber (1), opencode (6)`)
 * for older `agy` binaries that do not advertise `systemPrompt.append: true`.
 */
export function summarizeCodeModeNamespaces(filteredCatalog: string): string | undefined {
  const trimmed = filteredCatalog.trim()
  if (!trimmed) return undefined

  const lines = trimmed.split(/\r?\n/)
  const hasToolsHeading = lines.some((l) => TOOLS_HEADING_RE.test(l))
  let inToolsSection = !hasToolsHeading

  const items: string[] = []
  for (const line of lines) {
    if (line.startsWith("## ")) {
      inToolsSection = TOOLS_HEADING_RE.test(line)
      continue
    }
    const ns = parseNamespaceHeader(line, inToolsSection, hasToolsHeading)
    if (!ns) continue
    items.push(ns.count !== undefined ? `${ns.name} (${ns.count})` : ns.name)
  }

  if (items.length === 0) return undefined
  if (items.length <= MAX_SUMMARY_NAMESPACES) {
    return `Available Code Mode namespaces: ${items.join(", ")}`
  }
  const shown = items.slice(0, MAX_SUMMARY_NAMESPACES).join(", ")
  const remaining = items.length - MAX_SUMMARY_NAMESPACES
  return `Available Code Mode namespaces: ${shown}, +${remaining} more`
}

interface ParsedCodeModeNamespaceBlock {
  readonly name: string
  readonly text: string
}

function parseCodeModeNamespaceBlocks(catalog: string): Map<string, ParsedCodeModeNamespaceBlock> {
  const blocks = new Map<string, ParsedCodeModeNamespaceBlock>()
  const lines = catalog.split(/\r?\n/)
  const hasToolsHeading = lines.some((line) => TOOLS_HEADING_RE.test(line))
  let inToolsSection = !hasToolsHeading
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith("## ")) {
      inToolsSection = TOOLS_HEADING_RE.test(line)
      i++
      continue
    }
    const ns = parseNamespaceHeader(line, inToolsSection, hasToolsHeading)
    if (!ns) {
      i++
      continue
    }
    const blockLines = [line]
    const scan: SignatureScanState = { depth: 0, inBlockComment: false }
    i++
    while (i < lines.length) {
      const candidate = lines[i]
      if (scan.depth === 0 && !scan.inBlockComment) {
        if (MARKDOWN_HEADING_RE.test(candidate)) break
        if (parseNamespaceHeader(candidate, inToolsSection, hasToolsHeading)) break
      }
      if (candidate.trim() === "") {
        if (scan.depth === 0 && !scan.inBlockComment) break
        blockLines.push(candidate)
        i++
        continue
      }
      const belongs =
        isIndentedChildLine(candidate) ||
        (blockLines.length > 1 &&
          (scan.depth > 0 ||
            scan.inBlockComment ||
            UNINDENTED_SIGNATURE_CLOSER_RE.test(candidate)))
      if (!belongs) break
      blockLines.push(candidate)
      advanceSignatureScan(candidate, scan)
      i++
    }
    blocks.set(ns.normalizedName, { name: ns.name, text: blockLines.join("\n") })
  }
  return blocks
}

function formatCodeModeCatalogDeltaChunks(
  added: readonly string[],
  updated: readonly string[],
  removed: readonly string[],
  fullNext: string,
): string {
  const chunks: string[] = []
  const additions = [...added, ...updated]
  if (additions.length > 0) {
    chunks.push(
      [
        "The Code Mode tool catalog has changed. The following namespaces are now available (call them inside `execute`):",
        "",
        additions.join("\n\n"),
      ].join("\n"),
    )
  }
  if (removed.length > 0) {
    chunks.push(
      `The following Code Mode namespaces are no longer available: ${removed.join(", ")}. Disregard their previous tool signatures.`,
    )
  }
  if (chunks.length === 0) {
    return `The Code Mode tool catalog has changed and supersedes the previous catalog:\n\n${fullNext}`
  }
  return chunks.join("\n\n")
}

/**
 * Computes a compact, plaintext-free SHA-256 fingerprint of a filtered Code
 * Mode catalog (overall hash + per-namespace block hashes) for durable sync.
 */
export function fingerprintCodeModeCatalog(
  catalog: string | undefined,
): CodeModeCatalogFingerprint | undefined {
  const trimmed = catalog?.trim()
  if (!trimmed) return undefined
  const blocks = parseCodeModeNamespaceBlocks(trimmed)
  const namespaces: Record<string, CodeModeCatalogNamespaceFingerprint> = {}
  for (const key of [...blocks.keys()].sort()) {
    const block = blocks.get(key)!
    namespaces[key] = { name: block.name, hash: sha256Hex(block.text) }
  }
  return { hash: sha256Hex(trimmed), namespaces }
}

export function codeModeCatalogFingerprintsEqual(
  a: CodeModeCatalogFingerprint | undefined,
  b: CodeModeCatalogFingerprint | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.hash === b.hash
}

/**
 * Builds a concise mid-session prompt delta when the effective Code Mode
 * catalog changes for a live ACP session. Catalog updates are delivered as
 * prompt text instead of tearing down the native ACP trajectory (which would
 * drop the whole conversation context).
 */
export function buildCodeModeCatalogDelta(
  previous: string | undefined,
  current: string | undefined,
): string | undefined {
  const next = current?.trim()
  const prev = previous?.trim()
  if (!next || next === prev) return undefined
  if (!prev) {
    return `The Code Mode tool catalog is now available and supersedes any earlier catalog:\n\n${next}`
  }

  const prevBlocks = parseCodeModeNamespaceBlocks(prev)
  const nextBlocks = parseCodeModeNamespaceBlocks(next)
  const added: string[] = []
  const updated: string[] = []
  const removed: string[] = []
  for (const [key, block] of nextBlocks) {
    const old = prevBlocks.get(key)
    if (!old) added.push(block.text)
    else if (old.text !== block.text) updated.push(block.text)
  }
  for (const [key, block] of prevBlocks) {
    if (!nextBlocks.has(key)) removed.push(block.name)
  }

  return formatCodeModeCatalogDeltaChunks(added, updated, removed, next)
}

/**
 * Computes the same namespace-level delta as `buildCodeModeCatalogDelta`
 * (with removed namespace names normalized into sorted order), comparing
 * `current` against a persisted `CodeModeCatalogFingerprint` so reloads and
 * post-compaction diffs need not store plaintext catalog bodies.
 */
export function buildCodeModeCatalogDeltaFromFingerprint(
  previous: CodeModeCatalogFingerprint | undefined,
  current: string | undefined,
): string | undefined {
  const next = current?.trim()
  if (!next) return undefined
  if (!previous) {
    return `The Code Mode tool catalog is now available and supersedes any earlier catalog:\n\n${next}`
  }
  const nextHash = sha256Hex(next)
  if (previous.hash === nextHash) return undefined

  const nextBlocks = parseCodeModeNamespaceBlocks(next)
  const added: string[] = []
  const updated: string[] = []
  const removed: string[] = []
  for (const [key, block] of nextBlocks) {
    const old = Object.hasOwn(previous.namespaces, key) ? previous.namespaces[key] : undefined
    if (!old) added.push(block.text)
    else if (old.hash !== sha256Hex(block.text)) updated.push(block.text)
  }
  for (const [key, old] of Object.entries(previous.namespaces)) {
    if (!nextBlocks.has(key)) removed.push(old.name)
  }

  return formatCodeModeCatalogDeltaChunks(added, updated, removed, next)
}
