# Playwright Backend Manual

Local Node.js ESM CLI (`scripts/gemini-web-media.mjs`) driving system-installed Google Chrome via official `playwright` (`channel: 'chrome'`). Always invoke via `node scripts/gemini-web-media.mjs`.

## CLI Commands

### Account Management

```bash
node scripts/gemini-web-media.mjs auth login [--account <name>] [--label <text>] [--timeout <sec>] [--headed]
node scripts/gemini-web-media.mjs auth list [--json]
node scripts/gemini-web-media.mjs auth use <account>
node scripts/gemini-web-media.mjs auth status [--account <name>] [--headed]
node scripts/gemini-web-media.mjs auth remove <account> [--yes]
```

### Media Generation

```bash
node scripts/gemini-web-media.mjs generate \
  --target <image|video|music> \
  (--prompt <text> | --prompt-file <path> | --prompt -) \
  [--account <name>] [--output-dir <dir>] [--output <file>] \
  [--timeout <sec>] [--max-attempts <n>] [--verify] [--headed] [--backend <auto|playwright>]
```

- Use `--prompt-file <path>` or `--prompt -` (stdin) for multiline prompts, quotes, or special characters so the shell never alters the verbatim prompt.
- `--headed` runs Playwright with a visible Chrome window against the same `profileDir` if headless behavior needs visual inspection.
- `--verify` detects each file's type from its content headers (not its extension, and without decoding the whole file), adds `verification: { ok, format, width, height, error }` to every `files[]` entry, and reports pixel dimensions for PNG, JPEG (walking EXIF/ICC/C2PA segments to the SOF), WebP, and GIF. MP4/MOV/WebM and MP3/WAV/OGG/FLAC/M4A are recognized without loading whole videos. A mismatch returns `status: "error"` but keeps the files on disk and listed; generation is never retried because of verification. `music` accepts an MP4/MOV/WebM container because Gemini may deliver music with a cover as video.
- `generate` results include `attempts[]` (`{ attempt, status, chatUrl, error }`) once a prompt was submitted. Each entry keeps that attempt's own `chatUrl` (or `null` for a bare `/app`), so a chat that produced media only after a retry can be fetched with `recover --chat-url`.
- Environment overrides: `GEMINI_WEB_MEDIA_HOME` (state home), `GEMINI_CHROME_PATH` (Chrome binary path).

### Recover an existing chat

```bash
node scripts/gemini-web-media.mjs recover \
  --chat-url <https://gemini.google.com/app/<id>> \
  --target <image|video|music> \
  [--account <name>] [--output-dir <dir> | --output <file>] \
  [--timeout <sec>] [--verify] [--headed]
```

- Downloads media that already exists in a chat without selecting a tool, typing, or submitting a prompt. It also waits for a generation that is still running in that chat (`--timeout` matches the `generate` defaults).
- `--chat-url` must be an `https://gemini.google.com/app/<id>` or `/u/<n>/app/<id>` URL for the selected account; a bare `/app` is rejected. If Gemini drops the chat, the result is `status: "error"` suggesting `--account`.
- When the profile is free, it launches Playwright like `generate` (`backend: "playwright"`). When a Chrome already owns the profile, it attaches over CDP instead (`backend: "chrome-mcp"`), but only after proving that the port belongs to the same profile and account.
- Attached mode opens its own tab in the running Chrome and closes only that tab. It never navigates, closes, or otherwise touches existing tabs, and it disconnects without terminating Chrome. If that Chrome was not started with `--remote-debugging-port`, the result is `status: "error"` with an `actionRequired` naming the PID; close that Chrome window and retry.
- The result is the usual 10-field contract with `prompt: ""` and `chatUrl` set to the requested chat. The command exits `0` only for `status: "ok"`.

## User-Owned Login Handoff & Account Switching

1. `auth login` acquires the per-account lock and launches **100% stock native Google Chrome** (`--user-data-dir=<profileDir> --no-first-run --no-default-browser-check https://gemini.google.com/app`) with NO Playwright automation flags or CDP debugging flags.
2. The user signs in manually (password, Passkey, Touch ID, 2FA, or Google account switch) and closes that Chrome window when Gemini loads.
3. Upon window exit, `auth login` launches Playwright headless with `channel: 'chrome'` and `ignoreDefaultArgs: ['--use-mock-keychain']` so macOS Keychain cookies persist and match stock Chrome, verifies `inspectAuthState`, and updates `config.json`.
4. To switch accounts, run `node scripts/gemini-web-media.mjs auth use <account>` or pass `--account <name>` directly to `generate`.
5. Transient Gemini errors (`Something went wrong`, capability refusals) are retried once by default in a fresh chat; set `--max-attempts 1` to disable or up to `5`. Policy/quota/timeout failures are never retried.
6. Playwright cannot share a Chrome profile with another running browser. If `~/.gemini-web-media/profiles/<account>/SingletonLock` points at a live PID, the CLI fails immediately with `error` and an `actionRequired` that describes the holder; it never returns a raw `ProcessSingleton` failure.
   - Verified as this account's Chrome on a CDP port (for example an open `chrome-mcp` session): the message names the PID and port and offers `backend=chrome-mcp` (set `GEMINI_CHROME_CDP_PORT` when the port is not `9333`), `recover --chat-url <url> --target <target>` for media already generated in a chat, or closing that window and retrying. `auth login` / `auth status` suggest signing in directly in that window instead.
   - Ordinary Chrome window, or an endpoint that cannot be verified: the message names the PID if known and says to close that window and retry; do not delete `SingletonLock` or kill a browser that may still be generating.

## State Directory Layout (`${GEMINI_WEB_MEDIA_HOME:-~/.gemini-web-media}`)

Directory mode `0700` outside git version control:

- `config.json` (`0600`): `activeAccount` and per-account metadata (`label`, `emailHint`, `createdAt`, `lastLoginAt`) — **never stores passwords, cookies, or tokens**.
- `profiles/<account>/`: Isolated Chrome `userDataDir` per account alias (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`).
- `locks/<account>.lock`: Per-account mutex lock preventing concurrent Chrome `SingletonLock` corruption, with stale-PID cleanup.
- `diagnostics/`: Credential-free accessibility tree snapshots and screenshots captured on `ui_changed` / failure.

## Smoke Test Checklist

Run these manual end-to-end checks on a machine with Google Chrome installed before shipping changes to real accounts:

1. **Unauthenticated `auth_required` handoff:** Run `node scripts/gemini-web-media.mjs generate --target image --prompt "a red apple" --account fresh-smoke` against an unauthenticated profile; verify it returns `status: "auth_required"` with `auth login` handoff instructions and does not fall back to another account or backend.
2. **Multi-account login & switching:** Run `node scripts/gemini-web-media.mjs auth login --account personal` and `--account work`, verify `auth list --json`, `auth use work`, and `auth status` all report `ready` with distinct `emailHint` values in headless mode (confirming macOS Keychain interoperability).
3. **`image` target:** Run `node scripts/gemini-web-media.mjs generate --target image --prompt "a minimal blue geometric cube"` and confirm `status: "ok"`, `+` -> `Create image` / `制作图片` selection, and saved PNG/JPG with `sizeBytes > 0`.
4. **`video` target:** Run `node scripts/gemini-web-media.mjs generate --target video --prompt "a paper boat floating on calm water" --timeout 480` and confirm `status: "ok"`, video download saved with `sizeBytes > 0`, and `chatUrl` populated.
5. **`music` target:** Run `node scripts/gemini-web-media.mjs generate --target music --prompt "upbeat acoustic guitar loop" --timeout 300` and confirm `status: "ok"`, audio download saved with `sizeBytes > 0`, and `chatUrl` populated.
