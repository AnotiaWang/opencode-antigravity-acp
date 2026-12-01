export const CODEMODE_BRIDGE_HEADER =
  "Note: In the `# Code Mode` section below, `execute` refers to the `oc` MCP server's `execute` tool, and `search(...)` is a global helper function called inside `execute`."

const SESSION_MOVE_LINE_RE = /\bsession[._]move\b/i
const STANDALONE_SESSION_MOVE_RE = /\bsession_move\b|\btools\.opencode\.session[._]move\b/i
const NAMESPACE_COUNT_HEADER_RE = /^- ([A-Za-z0-9_@./-]+)\s+\((\d+)(?:\s+tools?)?[^)]*\)/
const NAMESPACE_COLON_HEADER_RE = /^- ([A-Za-z0-9_@./-]+):(?:\s|$)/
const TOOLS_HEADING_RE = /^##\s+.*\b(?:tools?|namespaces?)\b/i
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

function leadingIndent(line: string): number {
  let width = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === " ") width += 1
    else if (ch === "\t") width += 2
    else break
  }
  return width
}

function isIndentedChildLine(line: string): boolean {
  return line.startsWith("  ") || line.startsWith("\t")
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
    shownPart = `${commaSep}${nextShown}${shownWord}`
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
      i++
      while (i < lines.length && isIndentedChildLine(lines[i])) {
        children.push(lines[i])
        i++
      }

      if (excluded.has(ns.normalizedName)) {
        continue
      }

      if (stripSessionMove && ns.normalizedName === "opencode") {
        const keptChildren: string[] = []
        let strippedTools = 0
        let skippingContinuationIndent: number | undefined

        for (const child of children) {
          const indent = leadingIndent(child)
          if (skippingContinuationIndent !== undefined) {
            if (indent > skippingContinuationIndent) {
              continue
            }
            skippingContinuationIndent = undefined
          }
          if (SESSION_MOVE_LINE_RE.test(child)) {
            strippedTools++
            skippingContinuationIndent = indent
            continue
          }
          keptChildren.push(child)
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
      i++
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
