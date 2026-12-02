# T3 Code Browser Backend (`t3-preview`)

Use T3 Code's built-in `preview_*` tools when selected by `auto` routing (no saved Playwright accounts and `preview_*` tools mounted) or when `backend: "t3-preview"` is explicitly requested.

## Tool Sequence

1. **Inspect Tabs & Profiles (`preview_status`):**
   - Call `preview_status()` to read open `tabs` and saved browser `profiles`.
   - If `account` is provided, match `profiles` by `id` or `name` (exact, then case-insensitive) to resolve `profileId`. If no match exists, report available `profiles` or guide the user to switch accounts in the preview panel.
2. **Open Dedicated Tab (`preview_open`):**
   - Call `preview_open({ url: "https://gemini.google.com/app", open: true, reuseExistingTab: false, profileId })` (omit `profileId` if none resolved).
   - Record the returned `tabId` so user tabs remain undisturbed.
3. **Check Auth & Challenge State (`preview_snapshot`):**
   - Call `preview_snapshot({ tabId })`.
   - If redirected to sign-in, showing a Sign in / 登录 prompt, showing a CAPTCHA/2FA challenge, or signed into the wrong Google account:
     - **Keep the `preview_open` tab open and visible — do NOT call `t3_preview_close`.**
     - Stop immediately and return `status: "auth_required"` or `status: "challenge_required"` with `actionRequired` instructing the user to complete login or account switching in the T3 preview panel.
   - A first-visit dialog (`Gemini Feature Information`, `解锁最适合你的 Gemini`) can cover the page. Dismiss it with `不关联内容应用，直接使用` / `继续` (`Not now` / `Continue`) before opening the tools menu.
4. **Execute the 7-Step UI Workflow (`preview_snapshot`, `preview_act`, `preview_wait_for`):**
   - Follow [references/gemini-ui-workflow.md](gemini-ui-workflow.md) strictly using `preview_snapshot`, `preview_act` (`click`, `type`, `press`), and `preview_wait_for`.
   - Verify the active tool chip appears after clicking the target tool under `+` (or `More tools` / `更多工具`) before typing `prompt` verbatim.
   - The creation tools are `menuitemcheckbox` entries. The active chip is labelled `取消选择“图片”` / `取消选择“视频”` / `取消选择“音乐”`, not `制作图片`; the composer placeholder also changes (e.g. `描述你的图片`).
   - A lock icon next to `制作视频` / `Create video` means the signed-in account has no video access: return `tool_unavailable` (do not click it or fall back to plain chat).
   - `preview_wait_for` matches visible text only. ARIA labels such as `下载完整尺寸的图片` are not matched by `text`; wait by polling `preview_snapshot` for the generated image plus the download button, or use a `locator` condition.
   - **Prohibition:** NEVER call `preview_evaluate` to mutate page DOM/scripts, hook `fetch`/`XHR`, spoof browser properties, or intercept private RPCs.
5. **Trigger Native Download & Collect Output:**
   - T3 preview downloads are stored under `~/.t3/userdata/server-browser/downloads/<hash>/` with a UUID filename. After clicking Download, call `preview_status({ tabId })` and read `downloads[]`:
     - `fileName` preserves the real name and extension (e.g. `Gemini_Generated_Image_xxx.jpeg`).
     - `path` is the local file path; `sizeBytes` verifies the download is non-empty.
   - Before clicking the native Download button, capture a baseline snapshot of that directory:
     ```bash
     node scripts/gemini-web-media.mjs downloads snapshot \
       --download-dir ~/.t3/userdata/server-browser/downloads/<hash> \
       --output /tmp/gwm-snap.json
     ```
   - Click the Download control via `preview_act`.
   - Collect the newly settled file(s) to the task destination:
     ```bash
     node scripts/gemini-web-media.mjs downloads collect \
       --download-dir ~/.t3/userdata/server-browser/downloads/<hash> \
       --snapshot /tmp/gwm-snap.json --target <image|video|music> \
       [--output-dir <dir> | --output <file>]
     ```
   - The collected file keeps the UUID name, so rename/copy it to `fileName` from `preview_status.downloads[]` (preserving the extension) before returning it.
   - If T3's preview download directory is on another machine or inaccessible from local disk, report the triggered download, `chatUrl`, and honest status rather than fabricating local file paths.
6. **Clean Up Tab (`t3_preview_close`):**
   - On completion (when no `auth_required` or `challenge_required` UI needs to stay open for the user), close the dedicated tab via `t3_preview_close({ tabId })`.
