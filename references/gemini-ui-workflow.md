# Canonical Gemini Web UI Workflow

All three backends (`playwright`, `t3-preview`, `chrome-mcp`) MUST follow these exact 7 steps using standard read-only UI / accessibility interactions only.

## The 7 Canonical Steps

1. **Navigate to Gemini Web:** Open `https://gemini.google.com/app`.
2. **Check Auth & Challenge Gates:**
   - If redirected off `gemini.google.com` (e.g., `accounts.google.com`) or a prominent Sign in / 登录 control appears → stop immediately and return `auth_required`.
   - A visible composer does not prove the user is signed in: signed-out Gemini renders one too, before the 登录 / Sign in button appears. Wait for the account avatar or a sign-in control.
   - If CAPTCHA, `/challenge`, `google.com/sorry`, `Verify you are human`, or 2-step verification appears → stop immediately and return `challenge_required`.
   - When signed in, optionally inspect the top-right Google Account avatar `aria-label` (display name / email hint) to verify the expected account without reading cookies or storage secrets.
3. **Ensure a Fresh New Chat:**
   - If the URL contains an existing conversation ID (`/app/<chatId>`) or conversation turns are already visible, click **New chat** / **发起新对话** (or navigate back to clean `https://gemini.google.com/app`) and confirm an empty conversation state.
4. **Open `+` Tools Menu & Select Target Tool:**
   - Click the composer's **上传和工具** / `+` / **Tools** / **工具** / **打开工具菜单** / **添加工具** button.
   - Match the tool item for `target`:
     - `image`: `制作图片` / `生成图片` / `Create image` / `Create images` / `Generate image`
     - `video`: `制作视频` / `生成视频` / `Create video` / `Create videos` / `Generate video`
     - `music`: `制作音乐` / `生成音乐` / `Create music` / `Generate music`
   - If not visible in the top-level menu, hover **更多工具** / **More tools** and search the expanded submenu. Click it only if hovering did not expand it (`aria-expanded`): clicking an expanded item closes it.
   - If every tool is greyed out and a 登录 / Sign in control is visible, the page is signed out: return `auth_required`.
   - If the tool item is missing or disabled, stop immediately and return `tool_unavailable` (NEVER fall back to plain chat or switch model/mode selectors).
   - First use of `制作视频` can open a **创作视频 / 立即体验** promo dialog whose dark backdrop blocks the composer. Click its primary button (`立即体验` / `Try it now` / `Get started`) and wait for the backdrop to disappear before submitting.
   - **Mandatory Selection Verification:** After clicking the tool item, verify the tool menu closes and an active tool chip/indicator for that tool appears near the composer before entering the prompt.
5. **Submit the Prompt Verbatim:**
   - Focus the rich-text composer (`问问 Gemini` / `在此处输入提示词` / `Ask Gemini` / `Enter a prompt here` / `Enter a prompt for Gemini`).
   - Enter `prompt` **character-for-character verbatim** (preserving newlines, punctuation, quotes, and emoji). Verify the composer text matches `prompt` before sending.
   - Click **发送** / **Send** / **Submit** (or press `Enter`).
6. **Wait for Generation Completion (Read-Only Polling):**
   - Poll UI state without injecting page scripts until one of the following occurs:
     - **Ready (`ok` candidate):** The latest model response is complete (`message-actions` / completed response footer) or the Stop control (`停止生成` / `停止回答` / `Stop generating` / `Stop response` / `Stop`) has disappeared, AND the response contains the target media (`image` img, `<video>`, or `<audio>`/music player) PLUS an enabled download button. A finished error turn can leave the Stop button visible, so completion wins.
     - **Lazy media:** Gemini can finish the caption before the image loads. The `<img>` may exist with zero height and an empty `src` until its turn is scrolled into view. Scroll the latest turn into view and re-check before concluding the reply is text-only; do not wait for a full timeout or start a new chat.
     - **Policy Refusal (`policy_refused`):** Generation finishes with explicit policy phrasing (`违反`, `安全政策`, `内容政策`, `safety policy`, `content policy`, `violates`, `against our policy`, etc.). Copy `replyText` verbatim.
     - **Capability Refusal (`error`):** Replies such as `I can't generate or play audio files directly here` or `the music generation tool is unavailable` are not safety refusals; report `error` with the verbatim `replyText` (do not claim policy violation).
     - **Transient retry:** A completed transient error may be retried in a fresh chat (CLI default: one retry, `--max-attempts 1..5`). Never retry policy refusals, quota limits, or timeouts.
     - **Abandoned conversation (`error`, retryable):** If the page was on `/app/<chatId>` and Gemini returns to the bare `/app` tool page without media, the generation was abandoned. Return `error` immediately with the preserved `chatUrl` instead of polling until timeout; a retry starts a fresh chat.
     - **Prompt never started (`error`, retryable):** If no chat URL was ever observed and the prompt is still sitting in the composer with no user/model turn after ~5s, the send did not start a generation. Fail fast so the retry can resubmit.
     - **Quota Exceeded (`quota_exceeded`):** Generation finishes with quota/rate limit phrasing (`配额`, `已达上限`, `次数已用完`, `quota`, `daily limit`, `rate limit`, `limit reached`, etc.).
     - **Text-only without media:** Never treat a plain-text reply as `ok`; if generation finishes without media or refusal/quota cues, report `tool_unavailable` or `ui_changed` / `error` per inspection.
     - **Timeout (`timeout`):** Default budgets are `image: 180s`, `music: 300s`, `video: 480s`. Record `chatUrl` and return `timeout`.
7. **Download Native Media & Return Contract JSON:**
   - Click the native media download button (`下载完整尺寸` / `下载` / `Download full size` / `Download`) for each generated artifact (sequentially if multiple images).
   - Music and video downloads open a format menu instead of downloading immediately. For `music`, choose the audio-only item (`纯音频` / `MP3 音轨` / `Audio only`); for `video`, choose `视频` / `Video`. Then wait for the Playwright `download` event.
   - Confirm each downloaded file completes on disk with `sizeBytes > 0`, move/copy to `outputDir` or `output`, record `chatUrl` and optional `replyText`, and return `status: "ok"`.

## Bilingual (zh-CN / en) Locator Reference

| UI Element | zh-CN Labels | en Labels |
| :--- | :--- | :--- |
| New Chat | `发起新对话`, `新对话` | `New chat`, `Start new chat` |
| Tools Menu (`+`) | `上传和工具`, `工具`, `打开工具菜单`, `添加工具`, `+` | `Upload and tools`, `Tools`, `Open tools menu`, `Add tools`, `+` |
| More Tools | `更多工具` | `More tools` |
| Image Tool | `制作图片`, `生成图片` | `Create image`, `Create images`, `Generate image` |
| Video Tool | `制作视频`, `生成视频` | `Create video`, `Create videos`, `Generate video` |
| Music Tool | `制作音乐`, `生成音乐` | `Create music`, `Generate music` |
| Active Tool Chip | `制作图片`, `制作视频`, `制作音乐`, `取消选择` | `Create image`, `Create video`, `Create music`, `Deselect`, `Remove tool` |
| Composer | `问问 Gemini`, `在此处输入提示词` | `Ask Gemini`, `Enter a prompt here`, `Enter a prompt for Gemini` |
| Send | `发送` | `Send`, `Submit` |
| Stop Generating | `停止生成`, `停止回答` | `Stop generating`, `Stop response`, `Stop` |
| Download | `下载完整尺寸`, `下载` | `Download full size`, `Download` |
| Download Format Menu | `视频`, `纯音频`, `MP3 音轨` | `Video`, `Audio only`, `MP3 track` |
| Account Avatar | `Google 账号`, `账号信息` | `Google Account`, `Account` |
| Sign In Gate | `登录`, `立即登录` | `Sign in`, `Log in` |

## Status Classification Rules

- `ok`: Media generated, native download completed, at least 1 file saved with `sizeBytes > 0`.
- `auth_required`: Redirected off `gemini.google.com`, sign-in gate visible, or composer absent when unauthenticated.
- `challenge_required`: `/challenge`, `google.com/sorry`, `recaptcha`, `verify you are human`, `人机身份验证`, `进行人机验证`, `two-step verification`, `两步验证`, or `unusual traffic`.
- `tool_unavailable`: Requested creation tool absent or disabled in `+` and `More tools` / `更多工具`.
- `policy_refused`: Refusal phrasing present in latest model reply (checked before generic quota retry phrasing).
- `quota_exceeded`: Quota or rate-limit phrasing present in latest model reply.
- `ui_changed`: Critical UI controls missing or structurally incompatible while authenticated (save credential-free diagnostics under `${GEMINI_WEB_MEDIA_HOME:-~/.gemini-web-media}/diagnostics/`).
- `timeout`: `timeoutSeconds` elapsed before generation and download finished (`chatUrl` preserved).
- `error`: Invalid inputs, lock conflict, missing dependency, or download failure.
