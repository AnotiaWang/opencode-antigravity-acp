import { createPatch } from "diff"

interface AcpEditDiff {
  readonly file: string
  readonly before: string
  readonly after: string
  readonly patch: string | undefined
}

/**
 * ACP sends separate replacement snippets at approval time and a whole-file
 * before/after pair when the edit completes. Keep the supplied order: snippets
 * have no file line offsets and must not be treated as adjacent.
 */
export function acpEditDiffs(content: unknown): AcpEditDiff[] {
  if (!Array.isArray(content)) return []
  const diffs: AcpEditDiff[] = []
  for (const item of content) {
    if (!item || typeof item !== "object") continue
    const { type, path, oldText, newText } = item as Record<string, unknown>
    if (
      type !== "diff" ||
      typeof path !== "string" ||
      !path ||
      (typeof oldText !== "string" && oldText !== null && oldText !== undefined) ||
      typeof newText !== "string"
    ) continue

    // Bound diff computation when a completion contains a large file.
    const patch = createPatch(path, oldText ?? "", newText, undefined, undefined, {
      context: 3,
      timeout: 100,
    })
    diffs.push({ file: path, before: oldText ?? "", after: newText, patch })
  }
  return diffs
}
