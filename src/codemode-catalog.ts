import { createHash } from "node:crypto"

export const CODEMODE_BRIDGE_HEADER =
  "Note: In the `# Code Mode` section below, `execute` refers to the `oc` MCP server's `execute` tool, and `search(...)` is a global helper function called inside `execute`."

export interface CodeModeCatalogNamespaceFingerprint {
  readonly name: string
  readonly hash: string
}

export interface CodeModeCatalogFingerprint {
  readonly hash: string
  /**
   * SHA-256 of the non-namespace prose/header/footer skeleton. Optional for
   * backward compatibility with pre-canonicalized persisted v2 sync records.
   */
  readonly preambleHash?: string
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
const CODEMODE_UPDATE_MARKER_RE = /(?:^|\r?\n)The Code Mode tool catalog has changed\./
const CODEMODE_SUPERSEDE_MARKER =
  "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog."
const CODEMODE_REMOVED_NAMESPACES_RE =
  /^The following tool namespaces are no longer available(?:\s+and must not be used)?:\s*(.+?)\.?$/gm
const CODEMODE_NEW_TOOLS_HEADING_RE =
  /^(?:New tools are available:|Updated tools are available:|The following tools are now available:)\s*$/
const NON_CODEMODE_NOTICE_BOUNDARY_RE =
  /\r?\n(?:New MCP server instructions are available|Instructions for the following MCP servers are no longer available|The following MCP server instructions have changed|The instructions from |The environment you are running in is now:|Today's date is now:|The context under "|<context key="|<\/system-update>)/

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

function collectNamespaceChildren(
  lines: readonly string[],
  headerIdx: number,
  inToolsSection: boolean,
  hasToolsHeading: boolean,
): { readonly children: string[]; readonly nextIdx: number } {
  const children: string[] = []
  const scan: SignatureScanState = { depth: 0, inBlockComment: false }
  let i = headerIdx + 1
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
  return { children, nextIdx: i }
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
      const { children, nextIdx } = collectNamespaceChildren(lines, i, inToolsSection, hasToolsHeading)
      i = nextIdx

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

const NAMESPACES_SENTINEL = "\0__CODEMODE_NAMESPACES__\0"

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isBlankGapBeforeNamespace(
  lines: readonly string[],
  idx: number,
  inToolsSection: boolean,
  hasToolsHeading: boolean,
): boolean {
  if (lines[idx]?.trim() !== "") return false
  let next = idx + 1
  while (next < lines.length && lines[next].trim() === "") next++
  return (
    next < lines.length &&
    parseNamespaceHeader(lines[next], inToolsSection, hasToolsHeading) !== undefined
  )
}

interface DecomposedCodeModeCatalog {
  readonly blocks: Map<string, ParsedCodeModeNamespaceBlock>
  readonly preamble: string
  readonly canonical: string
}

function decomposeCodeModeCatalog(catalog: string): DecomposedCodeModeCatalog {
  const trimmed = catalog.trim()
  const blocks = new Map<string, ParsedCodeModeNamespaceBlock>()
  const lines = trimmed.split(/\r?\n/)
  const hasToolsHeading = lines.some((line) => TOOLS_HEADING_RE.test(line))
  let inToolsSection = !hasToolsHeading
  const skeletonLines: string[] = []
  let insertedSentinel = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith("## ")) {
      inToolsSection = TOOLS_HEADING_RE.test(line)
      skeletonLines.push(line)
      i++
      continue
    }
    const ns = parseNamespaceHeader(line, inToolsSection, hasToolsHeading)
    if (!ns) {
      // Skip blank lines sitting strictly between two namespace blocks so
      // reordered/patched blocks canonicalize identically.
      if (
        insertedSentinel &&
        isBlankGapBeforeNamespace(lines, i, inToolsSection, hasToolsHeading)
      ) {
        i++
        continue
      }
      skeletonLines.push(line)
      i++
      continue
    }
    const { children, nextIdx } = collectNamespaceChildren(lines, i, inToolsSection, hasToolsHeading)
    i = nextIdx
    blocks.set(ns.normalizedName, { name: ns.name, text: [line, ...children].join("\n") })
    if (!insertedSentinel) {
      skeletonLines.push(NAMESPACES_SENTINEL)
      insertedSentinel = true
    }
  }

  const preamble = skeletonLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  if (!insertedSentinel || blocks.size === 0) {
    return { blocks, preamble, canonical: preamble }
  }

  const sortedNamespaceText = [...blocks.entries()]
    .sort(([a], [b]) => compareCodePoint(a, b))
    .map(([, block]) => block.text)
    .join("\n")
  const canonical = preamble
    .replace(NAMESPACES_SENTINEL, sortedNamespaceText)
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  return { blocks, preamble, canonical }
}

function parseCodeModeNamespaceBlocks(catalog: string): Map<string, ParsedCodeModeNamespaceBlock> {
  return decomposeCodeModeCatalog(catalog).blocks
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
 * Computes a compact, plaintext-free, namespace-order-invariant SHA-256
 * fingerprint of a filtered Code Mode catalog (canonical overall hash,
 * non-namespace preamble hash, and per-namespace block hashes) for durable sync.
 */
export function fingerprintCodeModeCatalog(
  catalog: string | undefined,
): CodeModeCatalogFingerprint | undefined {
  const trimmed = catalog?.trim()
  if (!trimmed) return undefined
  const { blocks, preamble, canonical } = decomposeCodeModeCatalog(trimmed)
  const namespaces: Record<string, CodeModeCatalogNamespaceFingerprint> = {}
  for (const key of [...blocks.keys()].sort()) {
    const block = blocks.get(key)!
    namespaces[key] = { name: block.name, hash: sha256Hex(block.text) }
  }
  return {
    hash: sha256Hex(canonical),
    preambleHash: sha256Hex(preamble),
    namespaces,
  }
}

export function codeModeCatalogFingerprintsEqual(
  a: CodeModeCatalogFingerprint | undefined,
  b: CodeModeCatalogFingerprint | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.hash === b.hash && a.preambleHash === b.preambleHash
}

/**
 * Builds a concise mid-session prompt delta when the effective Code Mode
 * catalog changes for a live ACP session. Catalog updates are delivered as
 * prompt text instead of tearing down the native ACP trajectory (which would
 * drop the whole conversation context).
 *
 * Pure namespace reordering (with identical namespace entries and identical
 * surrounding prose) returns `undefined` so mid-epoch updates and post-compact
 * alphabetical catalogs never trigger spurious full-catalog re-injection.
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

  const prevDecomp = decomposeCodeModeCatalog(prev)
  const nextDecomp = decomposeCodeModeCatalog(next)
  if (prevDecomp.canonical === nextDecomp.canonical) return undefined

  const added: string[] = []
  const updated: string[] = []
  const removed: string[] = []
  for (const [key, block] of nextDecomp.blocks) {
    const old = prevDecomp.blocks.get(key)
    if (!old) added.push(block.text)
    else if (old.text !== block.text) updated.push(block.text)
  }
  for (const [key, block] of prevDecomp.blocks) {
    if (!nextDecomp.blocks.has(key)) removed.push(block.name)
  }
  if (added.length === 0 && updated.length === 0 && removed.length === 0) {
    if (prevDecomp.preamble === nextDecomp.preamble) return undefined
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
  const nextDecomp = decomposeCodeModeCatalog(next)
  const nextHash = sha256Hex(nextDecomp.canonical)
  if (previous.hash === nextHash) return undefined

  const added: string[] = []
  const updated: string[] = []
  const removed: string[] = []
  for (const [key, block] of nextDecomp.blocks) {
    const old = Object.hasOwn(previous.namespaces, key) ? previous.namespaces[key] : undefined
    if (!old) added.push(block.text)
    else if (old.hash !== sha256Hex(block.text)) updated.push(block.text)
  }
  for (const [key, old] of Object.entries(previous.namespaces)) {
    if (!nextDecomp.blocks.has(key)) removed.push(old.name)
  }

  if (added.length === 0 && updated.length === 0 && removed.length === 0) {
    if (previous.preambleHash !== undefined) {
      if (previous.preambleHash === sha256Hex(nextDecomp.preamble)) return undefined
    } else if (Object.keys(previous.namespaces).length > 0 && nextDecomp.blocks.size > 0) {
      // Legacy persisted v2 fingerprint (pre-canonical hash): all parsed
      // namespaces match identically, so a raw-hash mismatch is pure namespace
      // reordering (e.g. a mid-epoch appended namespace returning to sorted
      // order after compaction) and must not re-inject the full catalog.
      return undefined
    }
  }

  return formatCodeModeCatalogDeltaChunks(added, updated, removed, next)
}

function extractMessageTextForCatalogUpdate(msg: unknown): string {
  if (!msg || typeof msg !== "object") return ""
  const rec = msg as { readonly content?: unknown; readonly text?: unknown }
  if (typeof rec.content === "string") return rec.content
  if (Array.isArray(rec.content)) {
    const parts: string[] = []
    for (const part of rec.content) {
      if (typeof part === "string") {
        parts.push(part)
      } else if (
        part &&
        typeof part === "object" &&
        (part as { readonly type?: unknown }).type === "text" &&
        typeof (part as { readonly text?: unknown }).text === "string"
      ) {
        parts.push((part as { readonly text: string }).text)
      }
    }
    return parts.join("\n")
  }
  if (typeof rec.text === "string") return rec.text
  return ""
}

function patchCodeModeCatalogNamespaces(
  catalog: string,
  upserts: ReadonlyMap<string, ParsedCodeModeNamespaceBlock>,
  removals: ReadonlySet<string>,
): string {
  if (upserts.size === 0 && removals.size === 0) return catalog

  const lines = catalog.split(/\r?\n/)
  const hasToolsHeading = lines.some((line) => TOOLS_HEADING_RE.test(line))
  let inToolsSection = !hasToolsHeading
  const remainingUpserts = new Map(upserts)
  const survivingBlocks = new Map<string, string[]>()
  const outputLines: string[] = []
  let namespaceSlotIdx = -1
  let toolsSectionEndIdx = -1

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith("## ")) {
      if (inToolsSection && toolsSectionEndIdx < 0) {
        toolsSectionEndIdx = outputLines.length
      }
      inToolsSection = TOOLS_HEADING_RE.test(line)
      outputLines.push(line)
      i++
      continue
    }

    const ns = parseNamespaceHeader(line, inToolsSection, hasToolsHeading)
    if (!ns) {
      if (
        namespaceSlotIdx >= 0 &&
        isBlankGapBeforeNamespace(lines, i, inToolsSection, hasToolsHeading)
      ) {
        i++
        continue
      }
      outputLines.push(line)
      i++
      continue
    }

    const { children, nextIdx } = collectNamespaceChildren(lines, i, inToolsSection, hasToolsHeading)
    const blockLines = [line, ...children]
    i = nextIdx

    if (namespaceSlotIdx < 0) {
      namespaceSlotIdx = outputLines.length
    }

    if (removals.has(ns.normalizedName)) {
      remainingUpserts.delete(ns.normalizedName)
      continue
    }
    const replacement = remainingUpserts.get(ns.normalizedName)
    if (replacement) {
      survivingBlocks.set(ns.normalizedName, replacement.text.split(/\r?\n/))
      remainingUpserts.delete(ns.normalizedName)
    } else {
      survivingBlocks.set(ns.normalizedName, blockLines)
    }
  }

  for (const [key, block] of remainingUpserts) {
    survivingBlocks.set(key, block.text.split(/\r?\n/))
  }

  if (survivingBlocks.size > 0) {
    const sortedLines = [...survivingBlocks.entries()]
      .sort(([a], [b]) => compareCodePoint(a, b))
      .flatMap(([, blockLines]) => blockLines)
    if (namespaceSlotIdx >= 0) {
      outputLines.splice(namespaceSlotIdx, 0, ...sortedLines)
    } else if (toolsSectionEndIdx >= 0) {
      let insertAt = toolsSectionEndIdx
      while (insertAt > 0 && outputLines[insertAt - 1].trim() === "") {
        insertAt--
      }
      outputLines.splice(insertAt, 0, ...sortedLines)
    } else {
      while (outputLines.length > 0 && outputLines[outputLines.length - 1].trim() === "") {
        outputLines.pop()
      }
      outputLines.push(...sortedLines)
    }
  }

  return outputLines.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

function extractAddedNamespaceBlocksFromUpdate(chunk: string): Map<string, ParsedCodeModeNamespaceBlock> {
  const lines = chunk.split(/\r?\n/)
  const added = new Map<string, ParsedCodeModeNamespaceBlock>()
  for (let i = 0; i < lines.length; i++) {
    if (!CODEMODE_NEW_TOOLS_HEADING_RE.test(lines[i].trim())) continue
    const sectionLines: string[] = []
    const scan: SignatureScanState = { depth: 0, inBlockComment: false }
    let j = i + 1
    while (j < lines.length) {
      const candidate = lines[j]
      if (scan.depth === 0 && !scan.inBlockComment) {
        if (
          candidate.trim() === "" &&
          sectionLines.length > 0 &&
          (j + 1 >= lines.length || !parseNamespaceHeader(lines[j + 1], true, false))
        ) {
          break
        }
        if (
          candidate.startsWith("The following ") ||
          CODEMODE_NEW_TOOLS_HEADING_RE.test(candidate.trim())
        ) {
          break
        }
      }
      sectionLines.push(candidate)
      advanceSignatureScan(candidate, scan)
      j++
    }
    if (sectionLines.length > 0) {
      const parsed = parseCodeModeNamespaceBlocks(sectionLines.join("\n"))
      for (const [key, block] of parsed) {
        added.set(key, block)
      }
    }
    i = j - 1
  }
  return added
}

/**
 * Replays mid-epoch OpenCode `core/codemode` system update notices present in
 * `messages` onto the epoch-initial `core/codemode` catalog from `input.system`.
 *
 * OpenCode freezes `input.system` within an epoch for prompt-cache stability
 * and appends chronological `role: "system"` delta notices whenever MCP servers
 * connect or disconnect. Reconstructing the live catalog before stripping
 * `role: "system"` notices ensures the bridge's own delta sync stays accurate
 * and never resurrects removed namespaces after `agy` internal compaction.
 */
export function applyCodeModeCatalogUpdates(
  epochCatalog: string | undefined,
  messages: readonly unknown[],
): string | undefined {
  let current = epochCatalog?.trim()
  if (!current || !Array.isArray(messages) || messages.length === 0) {
    return current || undefined
  }

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
    const rec = msg as { readonly role?: unknown; readonly metadata?: Record<string, unknown> }
    if (rec.role !== "system" && rec.metadata?.notice !== "instructions") continue

    const text = extractMessageTextForCatalogUpdate(msg)
    const markerMatch = CODEMODE_UPDATE_MARKER_RE.exec(text)
    if (!markerMatch) continue

    const markerStart =
      markerMatch.index +
      (markerMatch[0].startsWith("\r\n") ? 2 : markerMatch[0].startsWith("\n") ? 1 : 0)
    let chunk = text.slice(markerStart)
    const boundary = NON_CODEMODE_NOTICE_BOUNDARY_RE.exec(chunk)
    if (boundary) {
      chunk = chunk.slice(0, boundary.index)
    }
    chunk = chunk.replace(/\s*<\/system-update>\s*$/, "").trim()

    if (chunk.startsWith(CODEMODE_SUPERSEDE_MARKER)) {
      const replacement = chunk.slice(CODEMODE_SUPERSEDE_MARKER.length).trim()
      if (replacement) current = replacement
      continue
    }

    const removals = new Set<string>()
    CODEMODE_REMOVED_NAMESPACES_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CODEMODE_REMOVED_NAMESPACES_RE.exec(chunk)) !== null) {
      for (const rawName of match[1].split(",")) {
        const cleaned = rawName.trim().replace(/^`|`$/g, "").replace(/\.$/, "").trim()
        const norm = normalizeCodeModeNamespace(cleaned)
        if (norm) removals.add(norm)
      }
    }

    const upserts = extractAddedNamespaceBlocksFromUpdate(chunk)
    for (const key of upserts.keys()) {
      removals.delete(key)
    }
    if (upserts.size > 0 || removals.size > 0) {
      current = patchCodeModeCatalogNamespaces(current, upserts, removals)
    }
  }

  return current
}
