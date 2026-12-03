# gemini-web-media

Agent Skill + CLI for generating **images, videos, and music** through the real Gemini web UI (`https://gemini.google.com/app`) in a user-owned browser session.

It always opens a fresh chat, selects the target tool from the `+` menu (`制作图片` / `制作视频` / `制作音乐`), sends the prompt it is given **verbatim** (the calling agent may author a richer prompt beforehand), waits for the completed turn, and downloads the native media file.

## Requirements

- Node.js 22+ (tested on Node 24)
- Google Chrome
- `npm install` for the Playwright backend
- Optional: `npm install -g @playwright/mcp` for the `chrome-mcp` backend

## Quick Start

```bash
npm install

# One-time manual login (opens stock Chrome; sign in and close the window)
node scripts/gemini-web-media.mjs auth login --account personal

# Generate media
node scripts/gemini-web-media.mjs generate \
  --target image \
  --prompt "a minimal watercolor cat" \
  --output-dir ~/Downloads/gemini-web-media
```

Every run prints exactly one JSON object on stdout:

```json
{
  "status": "ok",
  "backend": "playwright",
  "account": "personal",
  "target": "image",
  "prompt": "a minimal watercolor cat",
  "chatUrl": "https://gemini.google.com/app/<chatId>",
  "files": [
    {
      "path": "/Users/you/Downloads/gemini-web-media/Gemini_Generated_Image_xxx.jpeg",
      "filename": "Gemini_Generated_Image_xxx.jpeg",
      "mimeType": "image/jpeg",
      "sizeBytes": 2094199
    }
  ],
  "replyText": "",
  "actionRequired": null,
  "error": null
}
```

With `--verify`, each `files[]` entry also carries `verification: { ok, format, width, height, error }` (`width`/`height` are pixel dimensions for images and `null` for non-images). `generate` results add an `attempts` array (`{ attempt, status, chatUrl, error }`) once a prompt was submitted; `recover` never includes one.

## CLI

```bash
node scripts/gemini-web-media.mjs auth login|list|use|status|remove ...

node scripts/gemini-web-media.mjs generate \
  --target <image|video|music> \
  (--prompt <text> | --prompt-file <path> | --prompt -) \
  [--account <name>] [--output-dir <dir>] [--output <file>] \
  [--timeout <sec>] [--max-attempts <n>] [--verify] [--headed] [--backend <auto|playwright>]

node scripts/gemini-web-media.mjs recover \
  --chat-url <https://gemini.google.com/app/<id>> --target <image|video|music> \
  [--output-dir <dir> | --output <file>] [--verify]

node scripts/gemini-web-media.mjs downloads snapshot|collect ...
```

- Use `--prompt-file` or `--prompt -` for multiline text so the shell cannot alter the prompt.
- Default timeouts: `image` 180s, `music` 300s, `video` 480s.
- Transient Gemini errors are retried once in a fresh chat (`--max-attempts 1..5`, default 2); policy, quota, and timeout failures are never retried.
- `--verify` detects each file's type from its content headers (it does not decode the whole file) and adds `verification` to every `files[]` entry; a mismatch returns `status: "error"` but keeps the downloaded files listed and on disk. Music may arrive as an MP4/MOV/WebM video with a cover and still verifies.
- `generate` reports every submitted attempt in `attempts[]` with that attempt's own `chatUrl`, so media that appears later in an earlier chat can still be fetched with `recover --chat-url`.
- State lives in `${GEMINI_WEB_MEDIA_HOME:-~/.gemini-web-media}`; account profiles never leave the machine.

## Backends

| Backend | How it runs | Entry |
| :--- | :--- | :--- |
| `playwright` | Local headless Chrome through the Playwright CLI | `node scripts/gemini-web-media.mjs generate ...` |
| `t3-preview` | T3 Code `preview_*` tools drive a dedicated preview tab | [references/backend-t3-preview.md](references/backend-t3-preview.md) |
| `chrome-mcp` | `@playwright/mcp` `browser_*` tools attached over CDP | [references/backend-chrome-mcp.md](references/backend-chrome-mcp.md) |

`auto` routing prefers a signed-in local Playwright account, then T3 preview, then Chrome MCP.

### Chrome MCP Setup

Mount `scripts/chrome-mcp-server.mjs` as an MCP server. It launches stock Chrome with the account profile and `--remote-debugging-port`, then starts `@playwright/mcp --cdp-endpoint`:

```bash
node scripts/chrome-mcp-server.mjs
```

Environment variables:

- `GEMINI_WEB_MEDIA_ACCOUNT` (default `personal`) or `GEMINI_CHROME_PROFILE_DIR`
- `GEMINI_CHROME_CDP_PORT` (default `9333`)
- `GEMINI_PLAYWRIGHT_MCP_CLI` (absolute path to `@playwright/mcp/cli.js` when it is not on `PATH`)
- `GEMINI_MCP_ACTION_TIMEOUT_MS` (default `15000`; Gemini's animated controls exceed MCP's 5s default)
- `GEMINI_CHROME_CLOSE_ON_EXIT` (`1` closes a Chrome the wrapper launched when the MCP server exits; default keeps it alive)
- `GEMINI_CDP_LEASE_IDLE_MS` (default `180000`, minimum `5000`; how long an idle session keeps the browser driver lease before another session may take over)

> Do **not** start `@playwright/mcp --user-data-dir` against a signed-in profile. Playwright's default mock keychain cannot decrypt those cookies and can clear them. Always attach over CDP to a normally launched Chrome.

Chrome stays alive after the MCP server exits, so before attaching to an existing CDP port the wrapper resolves the PID listening on `127.0.0.1` and requires it to match the profile's own `SingletonLock` owner, cross-checked against the listener's `--user-data-dir` when that is readable. Windows Chrome has no `SingletonLock`, so there the quoted command line is authoritative. Anything the wrapper cannot prove is refused instead of silently using another account. The same check runs again after launching Chrome, so a concurrent start that loses the loopback port is refused instead of sharing the winner's browser. Switch accounts by closing the old Chrome window or by giving each account its own `GEMINI_CHROME_CDP_PORT`.

## Status Values

`ok`, `auth_required`, `challenge_required`, `quota_exceeded`, `policy_refused`, `tool_unavailable`, `ui_changed`, `timeout`, `error`

`ok` is only returned after at least one downloaded file exists with `sizeBytes > 0`.

## Known Limitations

- Gemini video generation is intermittent; a failed turn can surface as `Something went wrong` or as an abandoned chat that returns to `/app`.
- Generated images are lazy-loaded: the caption can finish before the bitmap. The CLI scrolls the turn into view and re-checks before reporting a text-only reply.
- Gemini can temporarily report that image/video/music generation is unavailable even when the tool chip is active; these replies are classified as transient errors and retried once instead of being reported as text-only.
- Playwright refuses to launch if another Chrome is using the same profile. The CLI diagnoses the holder before failing: a verified same-account Chrome (for example an open `chrome-mcp` session) is reported with its PID and CDP port, and `actionRequired` offers `backend=chrome-mcp` (set `GEMINI_CHROME_CDP_PORT` when the port is not `9333`) or `recover --chat-url ...` for media already generated; an ordinary or unverifiable window is reported with its PID and a close-and-retry instruction. A raw `ProcessSingleton` failure is never returned.
- A stale `SingletonLock` whose PID was reused by an unrelated process is ignored; only a live process whose `--user-data-dir` still names the profile blocks generation.
- T3 preview downloads land in `~/.t3/userdata/server-browser/downloads/<hash>/` with UUID names; rename using `preview_status.downloads[].fileName`.
- Chrome MCP over CDP downloads through Chrome's own download directory (`~/Downloads` by default) and does not emit MCP download events. Use `recover --chat-url` to save finished media directly to a chosen path.
- `@playwright/mcp` writes page snapshots to `.playwright-mcp/` in the calling project; add it to that project's `.gitignore`.
- A signed-in account may lack a creation tool entirely (e.g. a lock icon on `制作视频` that opens an upgrade paywall on free accounts); the CLI reports `tool_unavailable` instead of falling back to plain chat.

## As an Agent Skill

The repository root is the skill directory (`SKILL.md` + `references/`). Symlink or copy it into your harness skill path, for example:

```bash
ln -s "$PWD" ~/.agents/skills/gemini-web-media
```

## Using From a Harness Agent

1. **Mount the skill once** (symlink keeps it in sync with this repo):

   ```bash
   ln -sfn /Users/fuliang/Workspace/gemini-web-media ~/.agents/skills/gemini-web-media
   ln -sfn /Users/fuliang/Workspace/gemini-web-media ~/.claude/skills/gemini-web-media
   ```

   Codex reads `~/.agents/skills` in this setup. Only add `~/.codex/skills/gemini-web-media` if your Codex build does not.

2. **Start a new agent session** after mounting; skills are discovered at session start.

3. **Ask in natural language.** The `description` field is the trigger:

   - `用 gemini-web-media 生成一张图片：a minimal watercolor cat`
   - `Generate a 10-second video of a paper boat and save it to /tmp/assets`
   - `帮我用 Gemini 做一段 60 秒的轻松钢琴音乐`

4. **The agent runs the CLI from the repo root.** If its working directory is another project, it must `cd` first:

   ```bash
   cd /Users/fuliang/Workspace/gemini-web-media && \
     node scripts/gemini-web-media.mjs generate --target image --prompt "a cat" --output-dir /tmp/assets
   ```

5. **First run may hand login back to you.** `status: "auth_required"` means the agent must stop and ask you to run `auth login`; it must not guess credentials or switch accounts.

6. **Backends follow `auto` routing.** `playwright` needs a saved account, `t3-preview` needs `preview_*` tools, `chrome-mcp` needs this repo's `chrome-mcp-server.mjs` mounted as an MCP server.

### Minimal Upstream Prompt

Give the agent the target, the verbatim prompt, and an absolute output directory:

```text
Use the gemini-web-media skill.
target: image
prompt: "a 16:9 hero illustration of a paper boat on a calm pond"
outputDir: /Users/you/project/assets/generated
backend: auto

Return the JSON result, and list every file path with sizeBytes.
Do not rewrite the prompt.
```

The agent should return the contract JSON (`status`, `chatUrl`, `files[]`) and never report `ok` without a non-empty downloaded file.

## Tests

```bash
npm test
```
