#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

function usage() {
  console.error("Usage: extract-release-notes.mjs <tag-or-version> [--changelog <path>]")
  process.exit(1)
}

const args = process.argv.slice(2)
if (args.length === 0) usage()

let rawTag = ""
let changelogPath = "CHANGELOG.md"

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--changelog") {
    changelogPath = args[++i] || ""
    if (!changelogPath) usage()
  } else if (!rawTag) {
    rawTag = args[i]
  } else {
    usage()
  }
}

if (!rawTag) usage()

const normalized = rawTag.replace(/^v/i, "")
const absPath = path.resolve(changelogPath)
if (!fs.existsSync(absPath)) {
  console.error(`Changelog file not found: ${absPath}`)
  process.exit(2)
}

const content = fs.readFileSync(absPath, "utf8").replace(/\r\n/g, "\n")
const lines = content.split("\n")

const escapedVersion = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// Matches:
//   ## [v0.5.0] - 2026-12-02
//   ## v0.5.0 - 2026-12-02
//   ## [0.5.0]
//   ## 0.5.0
const headingRe = new RegExp(
  `^##\\s+\\[?v?${escapedVersion}\\]?(?:\\s*[-–—]\\s*.*|\\s+.*)?$`,
)

let startIdx = -1
let endIdx = lines.length

for (let i = 0; i < lines.length; i++) {
  if (startIdx === -1) {
    if (headingRe.test(lines[i].trim())) {
      startIdx = i + 1
    }
  } else if (/^##\s+/.test(lines[i])) {
    endIdx = i
    break
  }
}

if (startIdx === -1) {
  console.error(`Version ${rawTag} not found in ${changelogPath}`)
  process.exit(2)
}

const bodyLines = lines.slice(startIdx, endIdx)

// Promote ### headings to ## (and #### to ###) so GitHub Release body renders
// cleanly under the H1 release title, while leaving fenced code blocks untouched.
let inFence = false
const promoted = bodyLines.map((line) => {
  if (/^\s*```/.test(line)) {
    inFence = !inFence
    return line
  }
  if (!inFence && /^###(#*\s+)/.test(line)) {
    return line.replace(/^#/, "")
  }
  return line
})

const result = promoted.join("\n").trim()
if (!result) {
  console.error(`Version ${rawTag} section in ${changelogPath} is empty`)
  process.exit(2)
}

process.stdout.write(`${result}\n`)
