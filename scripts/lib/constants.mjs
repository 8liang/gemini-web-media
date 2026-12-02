export const GEMINI_URL = 'https://gemini.google.com/app';

export const VALID_TARGETS = Object.freeze(['image', 'video', 'music']);

export const VALID_BACKENDS = Object.freeze(['auto', 'playwright', 't3-preview', 'chrome-mcp']);

export const VALID_STATUSES = Object.freeze([
  'ok',
  'auth_required',
  'challenge_required',
  'quota_exceeded',
  'policy_refused',
  'tool_unavailable',
  'ui_changed',
  'timeout',
  'error',
]);

export const DEFAULT_TIMEOUTS_SEC = Object.freeze({
  image: 180,
  music: 300,
  video: 480,
});

export const ACCOUNT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const DEFAULT_DOWNLOAD_POLL_MS = 300;

export const CHROME_CANDIDATE_PATHS = Object.freeze({
  darwin: Object.freeze([
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ]),
  linux: Object.freeze([
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]),
  win32: Object.freeze([
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]),
});

export const LOCATORS = Object.freeze({
  newChat: Object.freeze([
    '发起新对话',
    '新对话',
    'New chat',
    'Start new chat',
  ]),
  toolsMenuButton: Object.freeze([
    '上传和工具',
    'Upload and tools',
    '上传文件与工具',
    '工具',
    '打开工具菜单',
    '添加工具',
    'Tools',
    'Open tools menu',
    'Add tools',
    '+',
  ]),
  moreTools: Object.freeze([
    '更多工具',
    'More tools',
  ]),
  targetTools: Object.freeze({
    image: Object.freeze([
      '制作图片',
      '生成图片',
      'Create image',
      'Create images',
      'Generate image',
    ]),
    video: Object.freeze([
      '制作视频',
      '生成视频',
      'Create video',
      'Create videos',
      'Generate video',
    ]),
    music: Object.freeze([
      '制作音乐',
      '生成音乐',
      'Create music',
      'Generate music',
    ]),
  }),
  activeToolChip: Object.freeze([
    '制作图片',
    '制作视频',
    '制作音乐',
    'Create image',
    'Create video',
    'Create music',
    '取消选择',
    'Deselect',
    'Remove tool',
  ]),
  composer: Object.freeze([
    '问问 Gemini',
    '在此处输入提示词',
    'Ask Gemini',
    'Enter a prompt here',
    'Enter a prompt for Gemini',
  ]),
  sendButton: Object.freeze([
    '发送',
    'Send',
    'Submit',
  ]),
  stopButton: Object.freeze([
    '停止生成',
    '停止回答',
    'Stop generating',
    'Stop response',
    'Stop',
  ]),
  downloadButton: Object.freeze([
    '下载完整尺寸',
    '下载',
    'Download full size',
    'Download',
  ]),
  signInIndicators: Object.freeze([
    '登录',
    '立即登录',
    'Sign in',
    'Log in',
  ]),
  challengeIndicators: Object.freeze([
    'verify you are human',
    '人机身份验证',
    '进行人机验证',
    'captcha',
    'recaptcha',
    'two-step verification',
    '2-step verification',
    '两步验证',
    '双重验证',
    'unusual traffic',
    '异常流量',
  ]),
  quotaIndicators: Object.freeze([
    '配额',
    '已达上限',
    '达到上限',
    '次数上限',
    '次数已用完',
    '已达到限制',
    'limit reached',
    'quota',
    'daily limit',
    'rate limit',
    'reached your limit',
  ]),
  refusalIndicators: Object.freeze([
    '违反',
    '安全政策',
    '内容政策',
    'against our policy',
    'safety policy',
    'content policy',
    'violates',
    'policy violation',
  ]),
  transientErrorIndicators: Object.freeze([
    'something went wrong',
    'please try again later',
    "i can't generate",
    'unable to generate',
    'cannot generate',
    "can't create",
    'cannot create',
    "can't play",
    'cannot play',
    'not able to generate',
    'generation tool is unavailable',
    '无法生成',
    '不能生成',
    '无法创建',
    '不能创建',
    '无法播放',
    '不能播放',
    '出了点问题',
    '出现问题',
    '发生错误',
    '请稍后再试',
    '请稍后重试',
  ]),
  accountAvatar: Object.freeze([
    'Google 账号',
    'Google Account',
    '账号信息',
    'Account',
  ]),
});
