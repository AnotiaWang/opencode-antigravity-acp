function compactNativeUsageGroupName(raw: string): string {
  const cleaned = raw.replace(/\*\*/g, "").trim()
  if (/^gemini\s+models?$/i.test(cleaned)) return "Gemini"
  if (/^claude\s+and\s+gpt\s+models?$/i.test(cleaned)) return "Claude/GPT"
  return cleaned.replace(/\s+models?$/i, "").trim() || cleaned
}

function compactNativeUsageBucket(line: string): string | null {
  const trimmed = line.replace(/^[-*]\s*/, "").trim()
  const match = /^([^:]+):\s*([^(]+?)(?:\s*\([^)]*\))?$/.exec(trimmed)
  if (!match) return null
  const label = match[1].trim()
  const value = match[2].trim()
  if (!value) return null
  if (/five\s+hour|5h/i.test(label)) return `5h ${value}`
  if (/weekly|7d|1w/i.test(label)) return `wk ${value}`
  if (/daily|24h|1d/i.test(label)) return `1d ${value}`
  return `${label.replace(/\s+Limit\s+Remaining$/i, "").trim()} ${value}`
}

export function formatNativeUsageMarkdown(rawMarkdown: string, planTier?: string | null): string {
  const body = rawMarkdown.trim()
  const tier = planTier?.trim()
  const sections: string[] = []
  if (tier && !body.toLowerCase().includes(tier.toLowerCase())) {
    sections.push(`### Antigravity Usage (${tier})`)
  }
  sections.push(body)
  sections.push("_Live via `agy acp /usage` · `/agy-usage refresh` to refresh._")
  return sections.join("\n\n")
}

export function formatNativeUsageSummary(rawMarkdown: string, planTier?: string | null): string {
  const tier = planTier?.trim()
  const prefix = tier ? `Antigravity Usage (${tier})` : "Antigravity Usage"
  const parts: string[] = []
  const lines = rawMarkdown.split(/\r?\n/)

  let inQuota = false
  let currentGroup: { name: string; buckets: string[] } | null = null
  const groups: Array<{ name: string; buckets: string[] }> = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^#{1,6}\s+quota\b/i.test(trimmed)) {
      inQuota = true
      continue
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      inQuota = false
      continue
    }
    if (!inQuota) {
      const ctxMatch = /^[-*]\s*Context:\s*(.+)$/i.exec(trimmed)
      if (ctxMatch) {
        parts.push(`Context ${ctxMatch[1].trim()}`)
        continue
      }
      const totalMatch = /^[-*]\s*Total\s+tokens:\s*(.+)$/i.exec(trimmed)
      if (totalMatch && totalMatch[1].trim() !== "0") {
        parts.push(`Total ${totalMatch[1].trim()}`)
        continue
      }
      continue
    }

    const groupMatch = /^[-*]\s*\*\*(.+?)\*\*\s*$/.exec(trimmed)
    if (groupMatch) {
      currentGroup = { name: compactNativeUsageGroupName(groupMatch[1]), buckets: [] }
      groups.push(currentGroup)
      continue
    }
    if (currentGroup && /^\s{2,}[-*]\s*/.test(rawLine)) {
      const bucket = compactNativeUsageBucket(trimmed)
      if (bucket) currentGroup.buckets.push(bucket)
    }
  }

  for (const group of groups) {
    if (group.buckets.length > 0) {
      parts.push(`${group.name} ${group.buckets.join(", ")}`)
    } else {
      parts.push(group.name)
    }
  }

  if (parts.length === 0) {
    const fallback = lines
      .map((l) => l.replace(/^#{1,6}\s*/, "").replace(/^[-*]\s*/, "").replace(/\*\*/g, "").trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(" · ")
    return fallback ? `${prefix}: ${fallback.replace(/\s+/g, " ")}` : prefix
  }

  return `${prefix}: ${parts.join(" · ").replace(/\s+/g, " ")}`
}
