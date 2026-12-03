---
name: gemini-web-media
description: Use when an upstream agent or user wants to generate images, videos, or music through the Gemini web app in a real browser, manage user-owned Gemini web accounts, or return downloaded media artifacts to the calling session.
---

# Gemini Web Media

Generate media through `https://gemini.google.com/app` in a real browser, download native files, and return JSON.

## Contract

- **Inputs:** `target` (`image` | `video` | `music`), `prompt` (sent verbatim), optional `backend` (`auto` | `playwright` | `t3-preview` | `chrome-mcp`), `account`, `outputDir` / `output`, `timeoutSeconds` (defaults: `image: 180`, `music: 300`, `video: 480`), `maxAttempts` (1–5, default 2), `verify` (boolean).
- **Outputs:** JSON object with `status`, `backend`, `account`, `target`, `prompt`, `chatUrl`, `files` (`path`, `filename`, `mimeType`, `sizeBytes`), `replyText`, `actionRequired`, `error`; `generate` adds `attempts[]` and `--verify` adds per-file `verification`.
- **Allowed `status` values (exact 9):** `ok`, `auth_required`, `challenge_required`, `quota_exceeded`, `policy_refused`, `tool_unavailable`, `ui_changed`, `timeout`, `error`.

## Backend Routing

1. First inspect local Playwright accounts: `node scripts/gemini-web-media.mjs auth list --json`.
2. When `backend` is `auto`, route strictly in order `1. playwright -> 2. t3-preview -> 3. chrome-mcp`:
   - `1. playwright` when Playwright + Chrome are ready and at least one saved account exists
   - `2. t3-preview` when `preview_*` tools are available in the harness
   - `3. chrome-mcp` when Chrome MCP tools are available
   - Fallback to `playwright` (`auth login` handoff) when Playwright + Chrome are ready with zero saved accounts
3. When `backend` is explicit, use it strictly and **never silently fall back**.

## Non-Negotiable Red Lines

- **Verbatim prompt only:** Send the final `prompt` unchanged; never rewrite, expand, polish, translate, or wrap it. Callers may author a richer prompt beforehand, but never alter exact wording the user supplied.
- **No plain-text fallback:** Always start a New Chat and pick the target tool via `+` (and `More tools` / `更多工具` if needed). Never fall back to plain chat or model/mode switching.
- **No script mutation or private RPCs:** Never inject JS, hook `fetch`/`XHR`, spoof `navigator.webdriver`, or replay private endpoints.
- **User-owned auth:** Never probe `storageState`, export cookies/Keychain secrets, auto-fill passwords, or bypass CAPTCHA/2FA. Return `auth_required` or `challenge_required` for user handoff.
- **Verified downloads only:** Never return `ok` without at least one downloaded file (`sizeBytes > 0`).
- **Transient retry only:** Retry only transient Gemini errors (`Something went wrong`) or an abandoned chat (returns to bare `/app`). Never retry `policy_refused`, `quota_exceeded`, `timeout`, or `tool_unavailable`.

## Anti-Rationalization Table

| Rationalization | Required Action |
| :--- | :--- |
| "Prompt is terse" | Send `prompt` verbatim; the caller owns authoring. |
| "Download failed, so regenerate" | Run `node scripts/gemini-web-media.mjs recover --chat-url <url> --target <target>` first. |
| "Target tool missing on top-level `+` menu" | Check `More tools` / `更多工具`; if absent or disabled, return `tool_unavailable`. |
| "Hit login or CAPTCHA / user said hurry" | Stop, keep login visible, return `auth_required` or `challenge_required`. |
| "Need a clearer status like `blocked`" | Emit only the 9 contract `status` values. |
| "Probe `storageState` or switch model selector" | Follow the canonical UI flow and routing rules. |

## References

- Canonical 7-step Gemini Web UI flow & zh-CN/en locators: [references/gemini-ui-workflow.md](references/gemini-ui-workflow.md)
- Playwright CLI & account management: [references/backend-playwright.md](references/backend-playwright.md)
- T3 Code `preview_*` workflow: [references/backend-t3-preview.md](references/backend-t3-preview.md)
- Chrome MCP (`chrome-devtools-mcp` / `@playwright/mcp`) workflow: [references/backend-chrome-mcp.md](references/backend-chrome-mcp.md)
