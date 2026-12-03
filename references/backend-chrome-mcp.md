# Chrome MCP Backend (`chrome-mcp`)

Use mounted Chrome MCP tools (`chrome-devtools-mcp` or `@playwright/mcp`) when selected by `auto` routing (no saved Playwright accounts and no T3 `preview_*` tools) or when `backend: "chrome-mcp"` is explicitly requested.

## Availability Check

Before starting, confirm one of the MCP servers is actually mounted in the current harness (its tools should be callable, e.g. `new_page` / `browser_navigate`). If neither is mounted, do not simulate one with shell scripts or silently fall back to another backend: return `status: "error"` with `actionRequired` asking the user to mount `chrome-devtools-mcp` or `@playwright/mcp`.

## Mounting `@playwright/mcp` Safely (`scripts/chrome-mcp-server.mjs`)

Use the bundled wrapper as the MCP server command (or the equivalent manual steps):

```bash
node scripts/chrome-mcp-server.mjs
```

It launches **stock Google Chrome** with the signed-in profile and `--remote-debugging-port`, then starts `@playwright/mcp --cdp-endpoint http://127.0.0.1:9333`. Environment variables:

- `GEMINI_WEB_MEDIA_ACCOUNT` (default `personal`) or `GEMINI_CHROME_PROFILE_DIR` for an explicit profile.
- `GEMINI_CHROME_CDP_PORT` (default `9333`).
- `GEMINI_PLAYWRIGHT_MCP_CLI` — absolute path to `@playwright/mcp/cli.js` when `playwright-mcp` is not on the agent's `PATH`.
- `GEMINI_MCP_ACTION_TIMEOUT_MS` (default `15000`). Gemini's animated composer controls can exceed Playwright MCP's default 5s actionability window, producing `Timeout ... waiting for element to be visible, enabled and stable`; the wrapper passes this as `--timeout-action`.
- `GEMINI_CHROME_CLOSE_ON_EXIT=1` closes a Chrome launched by the wrapper when the MCP server exits; a Chrome the wrapper only attached to is never closed, and a spawn that handed off to an already-running Chrome does not count as launched. Default is to **keep Chrome alive**: MCP clients reconnect and restart servers between turns, and closing mid-generation aborts the turn.

**Critical:** never start `@playwright/mcp --user-data-dir <signed-in profile>` directly. Playwright's default mock keychain cannot decrypt the profile's cookies and a real run cleared the whole cookie DB (signing the account out). Always attach over CDP to a normally launched Chrome, as the wrapper does.

Chrome is kept alive after the MCP server exits. Before attaching to an already-open CDP port, the wrapper resolves the PID listening on `127.0.0.1` and requires it to equal the owner recorded in the profile's `SingletonLock`, then confirms that the listener's `--user-data-dir` names the same profile. That comparison reads the raw `ps` text, so profile paths containing spaces or non-ASCII characters still match. A copied or stale lock that names another profile's Chrome is refused. Windows Chrome writes no `SingletonLock`, so there the quoted command line alone decides ownership. The check runs again after launching Chrome, because a Chrome that loses `127.0.0.1` to a concurrent wrapper falls back to `[::1]` and would otherwise be mistaken for the winner. Switch accounts by closing the old Chrome window, or give each account its own `GEMINI_CHROME_CDP_PORT`.

`lsof` is looked up on `PATH` and then at `/usr/sbin/lsof` and `/usr/bin/lsof`, because MCP hosts often start servers with a minimal `PATH`. Linux falls back to `ss`; if neither tool exists, the wrapper refuses to attach rather than guess.

Newly added MCP servers are mounted when the agent session starts; an already-running conversation may need a new session before its `browser_*` tools appear.
Some harnesses preload only a subset of `browser_*` tools. If `browser_type`, `browser_press_key`, or `browser_wait_for` is missing, run tool search once instead of assuming the backend is unavailable.

## One driver per account

Several agent sessions normally attach their own wrapper to the same Chrome. To stop them navigating each other's tabs, only one session at a time may drive an account:

- The wrapper takes a **driver lease lazily on the first `tools/call`**. Mounting, `initialize`, `ping`, `tools/list`, notifications, resources, and prompts never need it, so idle sessions always mount.
- The lease is heartbeat while a forwarded tool call is in flight. Without activity it expires after 180s (`GEMINI_CDP_LEASE_IDLE_MS`, integer ≥ 5000), and the next session's `tools/call` takes over. Leases are released on a completed `browser_close`, MCP server exit, client stdin close, and SIGINT/SIGTERM.
- A refused `tools/call` returns `isError: true` naming the holding PID, its working directory, and how long until the lease goes idle. **No browser action was performed.** Wait a few seconds and retry, or ask the user which session should drive. Do **not** kill the other process: it may be mid-generation, and killing it aborts that turn.
- Media that already finished can be fetched without the driver lease: `node scripts/gemini-web-media.mjs recover --chat-url <url> --target <image|video|music>`.

Lease files live under `<state>/locks/cdp-<sha256-prefix>.lease` (directory `0700`, file `0600`) and contain no secrets. They are separate from the CLI's `<account>.lock`.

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

## Files Left in the Calling Project

`@playwright/mcp` writes snapshots and console logs to `.playwright-mcp/` in the working directory of the session that mounted it, which is the calling project rather than this skill. They can contain account details and chat content, so suggest adding `.playwright-mcp/` to that project's `.gitignore`, and never commit them.

## Strict Prohibitions

- **NEVER** call `evaluate_script`, `browser_evaluate`, or any JS-execution tool to modify page scripts/DOM, hook `fetch`/`XHR`, spoof `navigator.webdriver`, or extract cookies/tokens.
- **NEVER** intercept network responses or replay private RPC endpoints; always download via Gemini's native UI button.

## Downloading the Result

### Preferred: `recover`

Once the turn has finished, copy the chat URL (`https://gemini.google.com/app/<id>`) and run:

```bash
node scripts/gemini-web-media.mjs recover \
  --chat-url <url> --target <image|video|music> \
  [--account <name>] [--output-dir <dir> | --output <file>] [--verify]
```

It attaches to the same open Chrome over CDP, opens the chat in its own tab, clicks Gemini's native Download button, and saves straight to the requested path. It needs no driver lease, submits nothing, and leaves your tab and Chrome open. It downloads only the latest model turn.

Do not write a one-off CDP download script. If you maintain code that does this, the measured behaviour is:

- `browser.close()` on a Playwright `connectOverCDP` browser only disconnects; Chrome stays alive.
- Several CDP clients usually share this Chrome (one per mounted session), and the last `Browser.setDownloadBehavior` call wins for all of them. A plain Playwright `download` event is therefore unreliable here. `recover` sets `allowAndName` with events enabled on its own session, accepts only downloads started by its own page's frames, and restores `default` afterwards. See `scripts/lib/cdp-session.mjs`.

### Fallback: snapshot and collect

If `recover` cannot attach (for example with `chrome-devtools-mcp` on a Chrome that is not the account profile), capture the download through the CLI helpers:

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

With CDP-attached Chrome, the download uses Chrome's own download directory (`~/Downloads` by default); `@playwright/mcp` does not emit its own download event or `Downloaded file ... to ...` line in this mode. Do not wait for MCP download output — use the snapshot/collect helpers above.
