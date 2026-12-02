# Chrome MCP Backend (`chrome-mcp`)

Use mounted Chrome MCP tools (`chrome-devtools-mcp` or `@playwright/mcp`) when selected by `auto` routing (no saved Playwright accounts and no T3 `preview_*` tools) or when `backend: "chrome-mcp"` is explicitly requested.

## Availability Check

Before starting, confirm one of the MCP servers is actually mounted in the current harness (its tools should be callable, e.g. `new_page` / `browser_navigate`). If neither is mounted, do not simulate one with shell scripts or silently fall back to another backend: return `status: "error"` with `actionRequired` asking the user to mount `chrome-devtools-mcp` or `@playwright/mcp`.

## Tool Mapping (`chrome-devtools-mcp` vs `@playwright/mcp`)

| Action | `chrome-devtools-mcp` | `@playwright/mcp` |
| :--- | :--- | :--- |
| Open / switch tab | `new_page`, `select_page`, `list_pages` | `browser_tabs` |
| Navigate URL | `navigate_page` | `browser_navigate` |
| Read-only accessibility snapshot | `take_snapshot` | `browser_snapshot` |
| Click / type / key press | `click`, `fill`, `press_key` | `browser_click`, `browser_type`, `browser_press_key` |
| Wait for UI text/state | `wait_for` | `browser_wait_for` |
| Close dedicated tab | `close_page` | `browser_close` / `browser_tabs` |

## Session & Login Handoff

- Chrome MCP runs inside the user's real Chrome session or persistent Chrome profile, preserving existing Google sign-in state.
- Open a new tab to `https://gemini.google.com/app` rather than hijacking the user's active tab.
- Take a read-only accessibility snapshot first. If signed out, redirected to `accounts.google.com`, mismatched with requested `account` avatar hint, or challenged by CAPTCHA/2FA:
  - Keep the Chrome tab open.
  - Stop automation immediately and return `status: "auth_required"` or `status: "challenge_required"` so the user can manually log in or switch accounts in Chrome.

## Strict Prohibitions

- **NEVER** call `evaluate_script`, `browser_evaluate`, or any JS-execution tool to modify page scripts/DOM, hook `fetch`/`XHR`, spoof `navigator.webdriver`, or extract cookies/tokens.
- **NEVER** intercept network responses or replay private RPC endpoints; always download via Gemini's native UI button.

## Download Snapshot & Collection

Chrome MCP does not stream Playwright download events directly, so capture downloads via the CLI helpers:

1. Determine Chrome's download directory (`~/Downloads` by default, or set `GEMINI_CHROME_DOWNLOAD_DIR` if customized).
2. Capture a pre-click baseline snapshot:
   ```bash
   node scripts/gemini-web-media.mjs downloads snapshot [--download-dir <dir>] --output /tmp/gwm-snap.json
   ```
3. Click Gemini's native Download button via the MCP click tool.
4. Wait for temporary files (`.crdownload`, `.part`, `.tmp`) to settle and move/copy the completed artifact(s) into `outputDir` or `output`:
   ```bash
   node scripts/gemini-web-media.mjs downloads collect \
     --snapshot /tmp/gwm-snap.json \
     --target <image|video|music> \
     [--output-dir <dir> | --output <file>] \
     [--mode <copy|move>] [--min-files <n>] [--timeout <sec>]
   ```
5. Return the unified contract JSON with `backend: "chrome-mcp"`, `chatUrl`, `files`, `replyText`, and `status: "ok"`.
