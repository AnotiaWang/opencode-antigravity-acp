# Contributing to `opencode-antigravity-acp`

Thanks for your interest in contributing!

## Development Setup

1. Clone the repository and install dependencies with [Bun](https://bun.sh):

   ```bash
   git clone https://github.com/system1970/opencode-antigravity-acp.git
   cd opencode-antigravity-acp
   bun install
   ```

2. Run checks:

   ```bash
   bun run typecheck
   bun test
   ```

3. Test locally in OpenCode by placing or symlinking the repo into `~/.config/opencode/plugins/opencode-antigravity-acp`, then running:

   ```bash
   opencode service restart
   ```

   The Desktop GUI part lives in `gui/` as a Psychoscript plugin (`gui/plugin.toml` + `gui/init.js`, contract 1.22) and is loaded directly by OpenCode Desktop 2.6+ without a build step. After editing `gui/*.js`, reload the plugin from **Settings › Extensions › Plugins** or restart OpenCode.

## Non-Negotiable Architecture & Safety Rules

Pull requests **must** preserve these core invariants:

- **Official ACP only:** Never extract OAuth tokens from Antigravity storage, spoof client headers, or call private Cloud Code HTTP endpoints directly.
- **Strict context allowlist:** Keep `tools.opencode.*` / `session_move` stripped before prompts or MCP tool descriptions reach `agy acp`.
- **Fail-fast on upstream errors:** Do not add automatic retry loops on `429` / quota / permission errors, and never emit retryable stream errors on plugin unload.
- **Zero overhead for non-ACP models:** Do not eagerly spawn `agy acp`, bind `McpRelayServer`, or attach global SSE event streams when other OpenCode providers are in use.
- **Keep `gui/` loadable without a build step:** OpenCode Desktop 2.6+ loads the Psychoscript GUI folder (`gui/plugin.toml` + CommonJS `gui/*.js`, contract 1.22) directly; do not reintroduce a legacy Electron `.cjs` bundle.

## Submitting Changes

1. Fork the repository and create a topic branch (`git checkout -b fix/my-change`).
2. Add or update unit tests in `test/` for your changes.
3. Ensure `bun run typecheck` and `bun test` both pass.
4. Open a pull request with a clear summary of what changed and how it was tested.

## Releasing

Releases publish to npm and create a GitHub Release automatically — no tokens, no 2FA prompts:

1. Bump `"version"` in `package.json` (`src/acp-client.ts` and `src/mcp-relay.ts` read it automatically via `src/version.ts`).
2. Add a bilingual (Chinese + English) `## vX.Y.Z - YYYY-MM-DD` section to `CHANGELOG.md` (and update the `agy CLI` badge in `README.md` / `README.zh-CN.md` if the tested `agy` version changed).
3. Commit, then tag and push: `git tag vX.Y.Z && git push origin main vX.Y.Z` (the tag must equal `package.json` `version`, or CI fails loudly).
4. The `publish` workflow runs `typecheck` + `test` + `build`, publishes to npm via OIDC trusted publishing (`npm publish --provenance`), and automatically extracts the `## vX.Y.Z` section from `CHANGELOG.md` to create the GitHub Release (falling back to `--generate-notes` with a warning if the section is missing).

One-time setup (repo owner only): on npmjs.com, open the package Settings → Trusted Publisher and add this GitHub repository. After that, publishing needs no stored secrets.
