# gemini-web-media 设计文档

- **Date**: `2026-12-01`
- **Status**: `Draft — 待用户审阅`

---

## 1. 背景与目标（Intent & Why）

本项目旨在构建一个面向各类 harness agent（如 Claude Code、Codex、Cursor、Antigravity、T3 Code）的 **标准 Agent Skill**（`gemini-web-media`），使上游 agent 能够通过真实浏览器正常操作网页版 Gemini（`https://gemini.google.com/app`），完成图片、视频与音乐的生成并将结果交回调用方会话。

已确认的端到端调用链路如下：

1. 用户在 harness 会话中通过调用 skill 的指令下达媒体生成需求。
2. 调用方 harness 负责与用户确认并整理好**提示词（prompt）**以及**生成目标（`image` / `video` / `music`）**，随后转交给本 skill。
3. 本 skill 根据当前运行环境选择合适的浏览器后端（`Playwright 无头浏览器` / `T3 Code 自带浏览器` / `Chrome MCP`），严格按网页版 Gemini 正常界面流程完成新建对话、从输入框菜单选择对应工具、原样发送提示词并等待生成结束。
4. 通过页面原生下载能力获取生成的媒体文件并保存至本地，再将结构化结果（本地文件路径、对话链接、伴随文本或明确的状态提示）返回给原 harness 会话。

---

## 2. 目标、非目标与红线（Goals, Non-Goals, Anti-Goals）

### 2.1 目标（Goals — 已确认）

1. **标准 Skill 形态**：项目以标准 Agent Skill 形态交付，可被各主流 harness agent 直接发现与调用。
2. **三大浏览器后端统一收口**：
   - `1. Playwright 无头浏览器`（本地 Node CLI 自动化驱动）
   - `2. T3 Code 自带浏览器`（`preview_*` 工具驱动）
   - `3. Chrome MCP`（已挂载的 Chrome MCP 工具驱动）
3. **三类媒体生成能力**：利用网页版 Gemini 会话生成 **图片（`image`）**、**视频（`video`）** 与 **音乐（`music`）**。
4. **严格遵守网页版 Gemini 正常使用流程**：
   - 访问 `https://gemini.google.com/app`
   - 确保开启新对话
   - 通过输入框 `+` 菜单明确选择「制作图片 / 制作视频 / 制作音乐」（兼容中英文界面）
   - **只原样转发调用方提供的提示词**
   - 完成后把结果交回调用方会话
5. **用户主导的完整账号体系**：
   - 把登录方式完全转交给用户，由用户本人亲自登录
   - 支持切换多个登录账号
   - 支持持久化保存登录状态，避免每次任务重复登录

### 2.2 非目标（Non-Goals — 第一版不做，`[默认决策 / 待审阅]`）

- **不支持多轮追问式编辑**：第一版每次生成都在全新对话中单轮完成，不做连续上下文修图、局部重绘或二次剪辑。
- **不支持上传参考附件**：第一版仅接收纯文本提示词（不支持图生视频/垫图/参考音频）；后续版本可在不破坏现有契约的前提下，通过 `+` → `上传文件` 扩展。
- **不提供后台常驻服务**：不启动 HTTP API Server、WebSocket 中转站或 OpenAI 兼容网关。

### 2.3 合规红线与反目标（Anti-Goals — 严格禁止）

任何实现、脚本或操作指令都**绝对禁止**以下行为：

- **禁止篡改或注入网页脚本**：禁止通过 `page.addInitScript`、`evaluate`、`preview_evaluate` 或 Chrome DevTools 脚本注入方式修改页面 DOM 原型、hook `fetch`/`XHR`、挂载 stealth 反检测补丁或伪造 `navigator.webdriver` 等浏览器特征。
- **禁止逆向或非法代理私有接口**：禁止抓包重放 `StreamGenerate`、`batchexecute` 等 Gemini 私有 RPC 接口，禁止将个人账号包装成外部代理或共享池。
- **禁止导出或外传登录凭据**：禁止读取、解密、导出、复制或向外部发送浏览器 Cookie、Session Token 或 Keychain 密钥。
- **禁止自动完成登录或绕过验证**：禁止采集或自动填写 Google 账号密码、禁止自动处理 2FA，禁止以任何技术手段绕过/破解 CAPTCHA 或“Verify you are human”等反自动化挑战。
- **禁止篡改调用方提示词**：禁止对调用方传入的 `prompt` 进行改写、润色、翻译、系统提示词包裹或额外前后缀拼接。
- **禁止文本降级伪装**：当目标制作工具（图片/视频/音乐）不可用或未产生媒体结果时，禁止跳过 `+` 菜单直接以普通聊天回复糊弄调用方。

---

## 3. 整体架构与目录形态

### 3.1 目录布局（`[默认决策 / 待审阅]`）

仓库根目录直接作为符合 `agentskills.io` 规范的标准 Skill 包，支持直接挂载、复制到全局技能目录或创建软链接（如 `~/.agents/skills/gemini-web-media`）：

```text
gemini-web-media/
├── SKILL.md                          # Skill 主入口：触发条件、输入输出契约、后端路由规则、防偷懒护栏
├── package.json                      # Node.js ESM 包定义（声明 playwright 依赖与测试脚本）
├── references/
│   ├── gemini-ui-workflow.md         # Gemini 网页端规范交互步骤、中英文无障碍定位词表与状态判定规则
│   ├── backend-playwright.md         # Playwright 后端调用与账号管理手册
│   ├── backend-t3-preview.md         # T3 Code preview_* 后端操作手册
│   └── backend-chrome-mcp.md         # Chrome MCP 工具族（chrome-devtools-mcp / @playwright/mcp）操作手册
├── scripts/
│   ├── gemini-web-media.mjs          # Playwright 后端统一 CLI 入口（免编译，Node 24+ ESM 直接执行）
│   └── lib/                          # 核心内部模块（账号管理、并发锁、Chrome 登录交接、UI 驱动、下载捕获、结果格式化）
└── test/                             # 基于 node --test 的单元测试套件
```

### 3.2 职责边界划分（`[默认决策 / 待审阅]`）

- **Skill 规范层（`SKILL.md` + `references/`）**：面向调用本 skill 的 harness agent，规定如何解析用户/上游请求、如何按优先级路由到三大后端、如何校验并原样传递提示词，以及在 `t3-preview` 和 `chrome-mcp` 模式下如何逐步调用工具。
- **Playwright 本地执行层（`scripts/gemini-web-media.mjs` + `scripts/lib/`）**：封装本地账号 Profile 管理、用户真实 Chrome 登录交接、无头自动化执行、页面原生下载捕获与统一 JSON 输出。将多步等待（视频/音乐生成通常需要 1–5 分钟）收口在单次本地脚本执行内，避免在等待过程中持续消耗 harness 上下文与轮次。

---

## 4. 统一调用契约（Input / Output Contract）

### 4.1 输入参数（`[默认决策 / 待审阅]`）

| 参数 | 必填 | 取值 / 类型 | 说明 |
| :--- | :--- | :--- | :--- |
| `target` | 是 | `"image" \| "video" \| "music"` | 对应 Gemini `+` 菜单中的制作图片 / 制作视频 / 制作音乐 |
| `prompt` | 是 | `string` | 调用方提供的原始提示词。必须逐字原样发送；CLI 额外支持 `--prompt-file <path>` 与 `--prompt -`（stdin）以避免 shell 引号或换行转义篡改 |
| `backend` | 否 | `"auto" \| "playwright" \| "t3-preview" \| "chrome-mcp"` | 默认 `"auto"`。显式指定时严格使用对应后端，不静默降级 |
| `account` | 否 | `string` | 账号别名（Playwright）、`profileId`/名称（T3）、或账号提示（Chrome MCP）。省略时使用当前激活账号（Playwright 默认激活 `"default"`） |
| `outputDir` | 否 | `string` | 产物保存目录。省略时默认 `./gemini-web-media-output/<YYYYMMDD-HHmmss>-<target>/` |
| `output` | 否 | `string` | 单文件保存目标路径（与 `outputDir` 二选一；当单轮产出多张图片时，按 `<stem>-1<ext>`、`<stem>-2<ext>` 顺序保存） |
| `timeoutSeconds` | 否 | `number` | 生成等待超时时间（秒）。默认值：`image: 180`、`music: 300`、`video: 480` |

### 4.2 后端选择与路由规则（`[默认决策 / 待审阅]`）

1. **显式指定优先**：当调用方显式指定 `backend`（非 `"auto"`）时，必须严格使用该后端；若该后端在当前环境不可用，直接报错返回，禁止静默切到其他后端。
2. **`backend = "auto"` 路由顺序**：严格按照 **`1. playwright` → `2. t3-preview` → `3. chrome-mcp`** 的顺序评估：
   - **Step 1（检查 `playwright`）**：运行本地 CLI 状态查询（如 `node scripts/gemini-web-media.mjs auth list --json`）确认 Node 依赖与系统 Chrome 可用：
     - 若已存在至少一个已登录保存的账号 profile，直接使用 `playwright`。
     - 若当前会话既没有 `preview_*` 也没有 Chrome MCP 工具，同样直接走 `playwright`（若尚无已登录账号，则走第 6.1 节的登录交接流程提示用户先完成 `auth login`）。
   - **Step 2（检查 `t3-preview`）**：当 `playwright` 尚未初始化任何已登录账号且当前 harness 挂载了 `preview_status` / `preview_open` 等 T3 浏览器工具时，选用 `t3-preview`。
   - **Step 3（检查 `chrome-mcp`）**：当上述条件均不满足且当前 harness 挂载了 Chrome MCP 工具时，选用 `chrome-mcp`。
3. **禁止绕过登录态切换**：一旦选定某个后端并开始执行，如果发现当前账号未登录、登录过期或触发人机校验，**严禁私自切换到其他账号或尝试降级到另一后端绕过登录**，必须立即停止并返回 `auth_required` 或 `challenge_required` 交还用户处理。

### 4.3 统一结构化返回契约（JSON）

Playwright CLI 正常与可预期的业务/状态结果统一以单个 JSON 对象输出到 **stdout**，过程诊断日志一律输出到 **stderr**；`t3-preview` 与 `chrome-mcp` 在由 harness 执行完后，也必须按照相同语义字段向原调用方汇总交回。

```json
{
  "status": "ok | auth_required | challenge_required | quota_exceeded | policy_refused | tool_unavailable | ui_changed | timeout | error",
  "backend": "playwright | t3-preview | chrome-mcp",
  "account": "default",
  "target": "image | video | music",
  "prompt": "<verbatim prompt>",
  "chatUrl": "https://gemini.google.com/app/...",
  "files": [
    {
      "path": "/abs/path/to/file.png",
      "filename": "file.png",
      "mimeType": "image/png",
      "sizeBytes": 123456
    }
  ],
  "replyText": "",
  "actionRequired": null,
  "error": null
}
```

#### 状态枚举与交接语义

| `status` | 含义 | 返回要求与后续动作 |
| :--- | :--- | :--- |
| `ok` | 成功生成并已确认下载落盘 | `files` 至少包含 1 个有效本地文件（`sizeBytes > 0`），附带 `chatUrl` 与可选 `replyText`。**未拿到实际生成媒体前严禁返回 `ok`** |
| `auth_required` | 未登录、登录态失效、或需用户切号 | `actionRequired` 给出明确交接说明（例如运行 `auth login --account <name>` 或在打开的预览页/Chrome 窗口中登录） |
| `challenge_required` | 遇到 CAPTCHA、2FA、异常登录校验等人机验证 | 立即停止所有自动化操作，保持当前引导信息并交由用户亲自处理 |
| `quota_exceeded` | 当前账号达到图片/视频/音乐生成配额上限 | 原样透传页面提示至 `error`/`replyText`，提示用户可切换其他账号或稍后重试 |
| `policy_refused` | Gemini 因安全或内容政策拒绝生成 | 将 Gemini 返回的拒绝说明原样写入 `replyText`，不得擅自修改提示词重试 |
| `tool_unavailable` | 当前账号、会员等级或地区菜单中无对应制作工具 | 明确指出缺少哪个菜单项（如 `制作音乐`），禁止退化为纯文本生成 |
| `ui_changed` | 页面关键控件无法定位或结构发生不兼容变化 | 在 `${GEMINI_WEB_MEDIA_HOME}/diagnostics/` 保存不含凭据的可访问性快照/截图路径并回报 |
| `timeout` | 在 `timeoutSeconds` 内未等到生成与下载完成 | 保留并回报 `chatUrl`，方便用户或调用方自行查看该会话是否后台完成 |
| `error` | 参数校验失败、并发锁冲突、依赖缺失或文件下载失败 | 返回可读的 `error` 说明与排查建议 |

---

## 5. 网页版 Gemini 标准操作流程（Canonical UI Workflow — 三后端共用）

所有三个后端在驱动网页版 Gemini 时，必须严格遵守以下七步规范流程，仅通过标准用户界面控件与无障碍角色/文本定位进行交互：

1. **访问入口**：导航至 `https://gemini.google.com/app`。
2. **登录态与安全闸门检查**：
   - 若跳转至 `accounts.google.com` 或其他登录/校验域，或页面主区域出现显著「登录 / Sign in」入口 → 立即终止并返回 `auth_required`。
   - 若出现 CAPTCHA / Verify you are human / 二次验证挑战 → 立即终止并返回 `challenge_required`。
   - 登录有效时，可读取右上角 Google 账号头像按钮的可见 `aria-label`（通常含账号名与邮箱）用于核对/展示当前账号提示，不接触任何 Cookie 或本地存储密钥。
3. **确保新建对话**：
   - 检查当前 URL 是否停留在历史会话（如 `/app/<chatId>`）或对话区已有历史消息气泡。
   - 若不是全新空白会话，点击侧栏/顶栏的「发起新对话 / New chat」按钮（或重新导航至干净的 `https://gemini.google.com/app`），确认界面回到空白新对话初始态。
4. **打开输入框 `+` 菜单并选择目标工具**：
   - 定位并点击底部输入框左侧的 `+`（添加工具 / 打开工具菜单）按钮。
   - 根据 `target` 在弹出的工具菜单中匹配对应条目（兼容中文简体与英文 UI）：
     - `image`：`制作图片` / `Create image`
     - `video`：`制作视频` / `Create video`
     - `music`：`制作音乐` / `Create music`
   - 若一级菜单未直接列出目标项，点开「更多工具 / More tools」继续查找。
   - 若未找到对应菜单项或该菜单项处于禁用状态，立即停止并返回 `tool_unavailable`。
   - **选中校验（强制）**：点击工具菜单项后，必须验证输入框周边出现了对应的已激活工具标签/状态（且弹出菜单已收起）；未确认工具已激活前严禁发送提示词。
5. **原样提交提示词**：
   - 聚焦富文本输入框（常见无障碍名称如 `问问 Gemini` / `Ask Gemini` / `Enter a prompt here`）。
   - 将调用方传入的 `prompt` **一字不差**地写入输入框（保留换行与标点；Playwright/浏览器填入后可比对输入框文本是否与原 `prompt` 一致），随后点击「发送 / Send」按钮（或按下 `Enter`）。
6. **等待生成完成**：
   - 通过纯只读 UI 状态轮询等待结果（不注入任何网页监听脚本），直到满足以下任一终止条件：
     - **成功态**：停止生成按钮消失（生成状态结束），且最新一条模型回复内出现目标媒体控件（图片元素、`<video>` 播放器或音频/音乐播放器）以及可用的下载按钮。
     - **拒答/限流态**：最新回复中出现明确拒答说明（归为 `policy_refused`）或配额/次数上限提示（归为 `quota_exceeded`）。
     - **超时**：超过 `timeoutSeconds` 仍未完成，记录当前 `chatUrl` 后返回 `timeout`。
7. **通过页面原生下载获取结果并回报**：
   - 点击媒体卡片或播放器上的页面原生「下载 / Download / 下载完整尺寸 / Download full size」按钮，触发浏览器正常文件下载（单轮返回多张图片时依次点击下载）。
   - 等待文件完整落盘并校验 `sizeBytes > 0`，整理至目标路径 `outputDir` / `output`。
   - 记录当前页面 URL 作为 `chatUrl`，如有伴随文字则一并收集为 `replyText`，封装结果返回调用方会话。

---

## 6. 三大浏览器后端详细设计

### 6.1 后端 1：Playwright 无头浏览器（本地 Node CLI）

#### 运行环境与状态目录（`[默认决策 / 待审阅]`）

- **技术栈**：Node.js ESM（适配本机 Node 24）+ 官方 `playwright` 包，直接驱动本机已安装的 Google Chrome（`channel: 'chrome'`），不强制下载额外测试版浏览器。
- **用户状态目录**：默认位于 `${GEMINI_WEB_MEDIA_HOME:-~/.gemini-web-media}`（位于仓库外，目录权限 `0700`，绝不进入 git 版本控制）：
  - `config.json`：记录当前激活账号 `activeAccount` 以及各账号元数据（`createdAt`、`lastLoginAt`、`label`、`emailHint`）。**仅存储非敏感元数据，绝不存储密码、Cookie 或 Token**。
  - `profiles/<account>/`：每个账号别名对应一个完全独立的 Chrome `userDataDir`，实现真正物理隔离的多账号登录态保存与零冲突切换。
  - `locks/<account>.lock`：按账号粒度的互斥锁文件（写入 PID、时间戳与命令标识），防止并发任务同时读写同一 `userDataDir` 导致 Chrome `SingletonLock` 损坏；内置基于进程存活检查的陈旧锁清理。
  - `diagnostics/`：仅在失败（如 `ui_changed` / `timeout`）时保存只读可访问性树文本与页面截图，便于排查问题。
- **账号名校验规则**：强制匹配正则 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`，杜绝路径穿越与非法文件名。

#### 用户主导的登录交接与 Keychain 一致性设计（`[默认决策 / 待审阅]`）

Google 对自动化浏览器特征极为敏感，且 macOS 上 Chrome 使用系统 Keychain（`Chrome Safe Storage`）加密写入 Cookie。若登录与无头运行两侧行为不一致，会导致无法登录或无头态读取不到登录态。因此采用以下设计：

1. **手动登录（`auth login`）启动 100% 原生 Chrome**：
   - 命令：`node scripts/gemini-web-media.mjs auth login [--account <name>] [--label <text>] [--timeout <sec>]`
   - 流程：先获取对应账号锁，然后通过系统原生可执行文件（macOS 默认 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，支持 Linux/Windows 常规路径探测及 `GEMINI_CHROME_PATH` 环境变量覆盖）直接拉起独立用户目录的有界面 Chrome：
     `--user-data-dir=<profileDir> --no-first-run --no-default-browser-check https://gemini.google.com/app`
   - 此阶段**不通过 Playwright 启动、不附加 `--enable-automation` 或任何 CDP 调试标记**，确保 Google 登录、Passkey、Touch ID、2FA 与切号体验与用户平时手动打开 Chrome 完全一致。
   - CLI 向 stderr/用户提示：“已为你打开独立 Chrome 窗口（账号 `<account>`），请在浏览器中完成 Google 登录或账号切换，确认看到 Gemini 对话界面后关闭该 Chrome 窗口即可自动保存状态。”
   - CLI 等待该原生 Chrome 进程退出（不依赖交互式 TTY 回车，天然适配 harness 工具调用；默认等待超时可由 `--timeout` 指定，例如 `600` 秒）。
   - 用户关闭窗口后，CLI 自动启动一次无头 `auth status` 校验登录态是否成功持久化，并更新 `config.json` 中的 `lastLoginAt`、`emailHint` 及 `activeAccount`（若首次登录或仅此账号）。
2. **无头生成复用同一 Chrome 通道与 Keychain**：
   - `auth status` 与 `generate` 命令调用 Playwright 的 `chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true, ignoreDefaultArgs: ['--use-mock-keychain'] })`。
   - 关键点在于传递 `ignoreDefaultArgs: ['--use-mock-keychain']`：Playwright 默认会对 Chromium 注入 `--use-mock-keychain`，这会导致 macOS 无头实例无法解密原生 Chrome 存入真实 Keychain 的 Cookie；移除该默认参数并配合 `channel: 'chrome'`，可让无头上下文复用同一个原生登录态（具体效果将在实现阶段通过本机真实 Chrome 冒烟测试验证）。
   - 同时保留 `--headed` 参数作为命令行兜底：当用户或调用方遇到无头下特定渲染或安全风控差异时，可显式加 `--headed` 有界面运行（仍使用同一个持久化 `profileDir`）。

#### Playwright CLI 子命令清单

```bash
# 账号管理
node scripts/gemini-web-media.mjs auth login [--account <name>] [--label <text>] [--timeout <sec>]
node scripts/gemini-web-media.mjs auth list [--json]
node scripts/gemini-web-media.mjs auth use <account>
node scripts/gemini-web-media.mjs auth status [--account <name>] [--headed]
node scripts/gemini-web-media.mjs auth remove <account> [--yes]

# 媒体生成
node scripts/gemini-web-media.mjs generate \
  --target <image|video|music> \
  (--prompt <text> | --prompt-file <path> | --prompt -) \
  [--account <name>] \
  [--output-dir <dir>] \
  [--output <file>] \
  [--timeout <sec>] \
  [--headed]
```

- **下载捕获机制**：Playwright 启用 `acceptDownloads: true`；点击 Gemini 页面原生下载按钮前注册 `page.waitForEvent('download')`，随后调用 `download.saveAs(targetPath)` 将浏览器原生下载的文件直接落盘到目标目录，不拦截或篡改网络请求。

---

### 6.2 后端 2：T3 Code 自带浏览器（`preview_*`）

T3 Code 环境向 agent 提供原生浏览器工具集（`preview_status`、`preview_open`、`preview_navigate`、`preview_snapshot`、`preview_act`、`preview_wait_for`、`t3_preview_close` 等），且已内置多登录 `profiles` 支持：

1. **查看当前状态与可用登录配置**：
   - 先调用 `preview_status()` 获取当前标签页列表 `tabs` 与已保存的浏览器登录配置 `profiles`。
2. **账号选择与开新标签页**：
   - 若调用方指定了 `account`，在 `profiles` 中按 `id` 或 `name` 精确/不区分大小写匹配得到 `profileId`（若无匹配，返回明确提示可用 `profiles` 列表或引导用户在默认页切换 Google 账号）。
   - 调用 `preview_open({ url: "https://gemini.google.com/app", open: true, reuseExistingTab: false, profileId })` 创建独立标签页并记录返回的 `tabId`，避免破坏用户正在查看的其他标签页。
3. **用户登录交接**：
   - 通过 `preview_snapshot({ tabId })` 检查登录态：若跳转登录页、显示登录按钮、遇到人机校验，或右上角头像显示的当前 Google 账号与调用方期望不符：
     - **保持 `preview_open` 标签页打开且处于可见状态（不要关闭该 tab）**。
     - 立即中止自动化操作并返回 `auth_required` 或 `challenge_required`，请用户在 T3 Code 浏览器预览面板中亲自登录或点击头像切换/添加 Google 账号，完成后告知继续。
4. **严格无脚本篡改交互**：
   - 全程仅使用 `preview_snapshot`、`preview_act`（`click` / `type` / `press`）和 `preview_wait_for` 严格按第 5 节的 7 步标准流程操作。
   - **禁止使用 `preview_evaluate` 去修改页面 DOM/脚本、注入钩子或抓取私有接口数据**。
5. **结果下载与标签页收尾**：
   - 通过 `preview_act` 点击 Gemini 页面原生下载按钮触发下载。
   - 在下载前后扫描本地默认下载目录（如 `~/Downloads` 或环境变量配置目录），识别新增且已完成写入的文件（无 `.crdownload`/`.tmp` 后缀）并复制/整理到 `outputDir`；若因沙箱或远程环境限制导致无法从本地磁盘读取 T3 浏览器下载目录，则如实说明已触发下载并附带 `chatUrl` 与状态，严禁伪造文件路径。
   - 任务结束且无需继续向用户展示登录或错误界面时，调用 `t3_preview_close({ tabId })` 关闭本次新建的标签页。

---

### 6.3 后端 3：Chrome MCP

针对在外部 harness（如 Claude Code、Cursor、Codex 等）中挂载的 Chrome MCP 工具，在 `references/backend-chrome-mcp.md` 中定义兼容主流实现（`chrome-devtools-mcp` 与 `@playwright/mcp`）的标准动作映射表：

1. **工具家族兼容映射**：
   - 标签页开启与导航（例如 `new_page`/`navigate_page` 或 `browser_tabs`/`browser_navigate`）
   - 只读可访问性快照（例如 `take_snapshot` 或 `browser_snapshot`）
   - 界面交互（`click`、`fill`/`type_text`、`press_key`）
   - 状态等待（`wait_for`）
2. **账号复用与登录交接**：
   - Chrome MCP 直接运行在用户的真实 Chrome（或其已加载的持久化 Chrome Profile）上，天然保留用户已有登录状态。
   - 当检测到未登录、登录失效、需切换与任务匹配的 Google 账号、或出现人机验证时，立即暂停操作并保留当前 Chrome 标签页，返回 `auth_required` / `challenge_required`，请用户在真实 Chrome 窗口中手动完成登录或切号后通知继续。
3. **下载捕获与落盘（`[默认决策 / 待审阅]`）**：
   - 在点击页面原生下载按钮前，先记录 Chrome 下载目录（默认 `~/Downloads`，可通过 `GEMINI_CHROME_DOWNLOAD_DIR` 覆盖）的当前文件快照（文件名 + 修改时间/大小）。
   - 点击原生下载按钮后，轮询等待下载目录中出现新增媒体文件并确认对应的临时下载文件（`.crdownload` / `.part`）已消失且文件大小稳定。
   - 将新增文件移动或复制到本次任务的 `outputDir` / `output`，核验大小后返回结构化结果；同样严禁调用 `evaluate_script` 篡改页面脚本或拦截网络响应。

---

## 7. Skill 编写规范与验证策略（留给实现阶段）

### 7.1 Skill 文档设计原则

- `SKILL.md` 严格遵循 `writing-skills` 最佳实践：
  - YAML frontmatter 仅含 `name` 与以 `Use when...` 开头的纯触发条件 `description`，**不在 description 中剧透工作流步骤**，保证未来 agent 会完整阅读 `SKILL.md` 正文。
  - 核心契约、路由决策、合规红线与防偷懒对照表保留在 `SKILL.md` 内且保持精炼；三大后端的详细工具步骤下沉至 `references/` 按需加载，控制上下文消耗。
  - 在 `SKILL.md` 中通过明确规则表封堵常见偷懒借口（例如：禁止“润色提升提示词效果”、禁止“菜单里没有这个按钮我就直接让 Gemini 用文字/代码描述一下”、禁止“复用刚才打开的旧对话省得新建”、禁止“用 JS 脚本直接改 DOM / 拦截接口”）。

### 7.2 自动化单元测试与手工冒烟测试策略

- **单元测试（`node --test`，无网络、无真实账号依赖）**：
  - CLI 参数解析测试：覆盖 `target`/`prompt`/`--prompt-file`/`--prompt -` 原样保真（含多行、引号、特殊字符、Emoji）。
  - 账号管理器测试：覆盖账号名合法性校验（防路径穿越）、`auth list`/`use`/`remove` 状态更新、原子写 `config.json` 与权限设置。
  - 并发锁测试：覆盖同账号互斥加锁、陈旧死锁清理、不同账号可并行。
  - 后端路由测试：覆盖 `auto` 优先级（`playwright -> t3-preview -> chrome-mcp`）与显式指定不静默降级约束。
  - Gemini UI 定位与状态解析测试：基于模拟 DOM / 可访问性树文本测试中英文菜单识别、已选工具确认、生成结束判定、`auth_required` / `challenge_required` / `quota_exceeded` / `policy_refused` / `tool_unavailable` 状态识别。
  - 下载目录增量匹配测试：覆盖新建文件识别、`.crdownload` 完成等待、单文件与多文件命名落盘。
- **真实端到端冒烟验证（实现完成后手工配合执行）**：
  1. 在本机执行 `auth login --account personal` 与另一测试别名，由用户亲自登录两个账号，验证 `auth list` / `auth use` / `auth status` 与无头模式下的 macOS Keychain Cookie 互通性。
  2. 分别验证 `image`、`video`、`music` 三类生成任务（Playwright 无头模式 + T3 浏览器模式 + Chrome MCP 模式）能否正确点击 `+` 菜单、原样输入提示词并下载文件返回。
  3. 模拟未登录或新空 profile 场景，验证流程是否准确停下并把登录交给用户处理。

---

## 8. 明确留给构建者（Builder）决定的细节

以下实现细节不在设计阶段过度锁定，交由后续实现计划与代码构建阶段合理决策：

- `scripts/lib/` 内部模块的具体文件划分、函数签名与内部数据结构命名。
- 除简体中文与英文以外的其他界面语言（如繁体中文、日文等）的定位词表扩展（定位词表需集中存放以便扩展）。
- `package.json` 中 `playwright` 的具体锁定版本范围与 npm scripts 命名。
- 诊断日志（stderr）的具体格式与 `${GEMINI_WEB_MEDIA_HOME}/diagnostics/` 下排查快照的留存清理策略（需确保不含任何凭据或 Cookie）。
