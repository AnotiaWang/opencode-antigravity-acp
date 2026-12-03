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
  const deadline = Date.now() + 100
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

    const remaining = deadline - Date.now()
    const patch = remaining > 0
      ? createPatch(path, oldText ?? "", newText, undefined, undefined, { context: 3, timeout: remaining })
      : undefined
    diffs.push({ file: path, before: oldText ?? "", after: newText, patch })
  }
  return diffs
}
