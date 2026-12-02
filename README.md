# gemini-web-media

Agent Skill + CLI for generating **images, videos, and music** through the real Gemini web UI (`https://gemini.google.com/app`) in a user-owned browser session.

It always opens a fresh chat, selects the target tool from the `+` menu (`制作图片` / `制作视频` / `制作音乐`), sends the prompt **verbatim**, waits for the completed turn, and downloads the native media file.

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

## CLI

```bash
node scripts/gemini-web-media.mjs auth login|list|use|status|remove ...

node scripts/gemini-web-media.mjs generate \
  --target <image|video|music> \
  (--prompt <text> | --prompt-file <path> | --prompt -) \
  [--account <name>] [--output-dir <dir>] [--output <file>] \
  [--timeout <sec>] [--max-attempts <n>] [--headed] [--backend <auto|playwright>]

node scripts/gemini-web-media.mjs downloads snapshot|collect ...
```

- Use `--prompt-file` or `--prompt -` for multiline text so the shell cannot alter the prompt.
- Default timeouts: `image` 180s, `music` 300s, `video` 480s.
- Transient Gemini errors are retried once in a fresh chat (`--max-attempts 1..5`, default 2); policy, quota, and timeout failures are never retried.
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

> Do **not** start `@playwright/mcp --user-data-dir` against a signed-in profile. Playwright's default mock keychain cannot decrypt those cookies and can clear them. Always attach over CDP to a normally launched Chrome.

## Status Values

`ok`, `auth_required`, `challenge_required`, `quota_exceeded`, `policy_refused`, `tool_unavailable`, `ui_changed`, `timeout`, `error`

`ok` is only returned after at least one downloaded file exists with `sizeBytes > 0`.

## Known Limitations

- Gemini video generation is intermittent; a failed turn can surface as `Something went wrong` or as an abandoned chat that returns to `/app`.
- T3 preview downloads land in `~/.t3/userdata/server-browser/downloads/<hash>/` with UUID names; rename using `preview_status.downloads[].fileName`.
- Chrome MCP over CDP downloads through Chrome's own download directory (`~/Downloads` by default) and does not emit MCP download events.
- A signed-in account may lack a creation tool entirely (e.g. a lock icon on `制作视频` that opens an upgrade paywall on free accounts); the CLI reports `tool_unavailable` instead of falling back to plain chat.

## As an Agent Skill

The repository root is the skill directory (`SKILL.md` + `references/`). Symlink or copy it into your harness skill path, for example:

```bash
ln -s "$PWD" ~/.agents/skills/gemini-web-media
```

## Tests

```bash
npm test
```
