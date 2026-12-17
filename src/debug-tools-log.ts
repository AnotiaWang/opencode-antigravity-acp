import { appendFileSync, closeSync, constants as fsConstants, fstatSync, openSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const seenNativeToolPairs = new Set<string>()
let warnedDebugLog = false

/** Resets process-wide dedup/warning state (used by tests for cross-file isolation). */
export function resetDebugToolsLogState(): void {
  seenNativeToolPairs.clear()
  warnedDebugLog = false
}

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s"'<>\\]+@/gi
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const BEARER_RE = /Bearer\s+\S+/gi
const AUTH_HEADER_RE = /(\bAuthorization:[ \t]*)(?:Basic|Token)[ \t]+[^\s"',;<>]+/gi
const AUTH_VALUE_RE = /^[ \t]*(?:Basic|Token)[ \t]+\S+/i
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{16,}/g
const GH_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}/g
const AIZA_TOKEN_RE = /\bAIza[0-9A-Za-z_-]{20,}/g
const YA29_TOKEN_RE = /\bya29\.[0-9A-Za-z_-]+/g
const AWS_ACCESS_KEY_RE = /\bAKIA[A-Z0-9]{16}\b/g
// Require the whole token, plus padding or the 40-character AWS secret form.
const BASE64_TOKEN_RE =
  /(?<![\w./+\\-])(?=[A-Za-z0-9+/]*[+/])(?:[A-Za-z0-9+/]{32,}={1,2}|[A-Za-z0-9+/]{40})(?![\w./+\\=-])/g
const BARE_TOKEN_RE = /[A-Za-z0-9_-]{32,}/g

function redactString(value: string): string {
  const home = homedir()
  const result = home && home !== "/" ? value.replaceAll(home, "~") : value
  return result
    .replace(AUTH_HEADER_RE, "$1<redacted>")
    .replace(URL_USERINFO_RE, "$1<redacted>@")
    .replace(EMAIL_RE, "<email>")
    .replace(BEARER_RE, "<redacted>")
    .replace(BASE64_TOKEN_RE, "<redacted>")
    .replace(SK_TOKEN_RE, "<redacted>")
    .replace(GH_TOKEN_RE, "<redacted>")
    .replace(AIZA_TOKEN_RE, "<redacted>")
    .replace(YA29_TOKEN_RE, "<redacted>")
    .replace(AWS_ACCESS_KEY_RE, "<redacted>")
    .replace(BARE_TOKEN_RE, "<redacted>")
}

/** Recursively redact sensitive strings (home paths, emails, tokens) in a debug value. */
export function redactDebugValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value)
  if (Array.isArray(value)) return value.map((item) => redactDebugValue(item))
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const rawValue = typeof item === "string" && key.toLowerCase() === "authorization"
          ? item.replace(AUTH_VALUE_RE, "<redacted>")
          : item
        return [redactString(key), redactDebugValue(rawValue)]
      }),
    )
  }
  return value
}

/** Append one redacted tool-shape diagnostic line when ANTIGRAVITY_ACP_DEBUG_TOOLS=1. */
export function logNativeTool(
  name: string,
  kind: string | undefined,
  rawInput: unknown,
  mappedTo: string,
  warn: (message: string) => void = (msg) => console.warn(msg),
): void {
  if (process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS !== "1") return
  const key = JSON.stringify([name, kind])
  if (seenNativeToolPairs.has(key)) return
  seenNativeToolPairs.add(key)
  try {
    const redacted = redactDebugValue({ name, kind: kind ?? null, rawInput, mappedTo })
    const entry = JSON.stringify(redacted,
      (_key, value) => typeof value === "string" ? value.slice(0, 300) : value)
    const file = process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE || join(tmpdir(), "antigravity-acp-toolcalls.jsonl")
    const fd = openSync(file,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT |
        fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK, 0o600)
    try {
      const stat = fstatSync(fd)
      if (stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && (stat.mode & 0o077) === 0) {
        if (!warnedDebugLog) {
          warnedDebugLog = true
          warn(`antigravity-acp: tool debug log enabled -> ${file}; it may contain command and file snippets`)
        }
        appendFileSync(fd, `${entry}\n`)
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    // Diagnostics must not interrupt the tool stream.
  }
}
