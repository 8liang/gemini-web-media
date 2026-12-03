import fs from 'node:fs';
import path from 'node:path';
import { VALID_STATUSES, VALID_TARGETS } from './constants.mjs';

const SUBCOMMAND_COMMANDS = new Set(['auth', 'downloads']);

const BOOLEAN_FLAGS = new Set(['headed', 'json', 'yes', 'help', 'verify']);

const VALUE_FLAGS = new Set([
  'target',
  'prompt',
  'prompt-file',
  'account',
  'output',
  'output-dir',
  'timeout',
  'max-attempts',
  'label',
  'download-dir',
  'snapshot',
  'mode',
  'min-files',
  'backend',
  'chat-url',
]);

function parseBooleanFlagValue(key, rawVal) {
  const normalized = rawVal.toLowerCase();
  if (normalized === '' || normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(
    `Invalid boolean value "${rawVal}" for --${key}; expected true, false, 1, 0, yes, or no`,
  );
}

/**
 * Parse CLI arguments into command, optional subcommand, positionals, and flags.
 * Only `auth` and `downloads` consume a second non-flag token as `subcommand`.
 */
export function parseCliArgs(argv) {
  let command = '';
  let subcommand;
  const positionals = [];
  const flags = {};
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (!endOfFlags && token === '--') {
      endOfFlags = true;
      continue;
    }

    if (!endOfFlags && token === '-h') {
      flags.help = true;
      continue;
    }

    if (!endOfFlags && token.startsWith('--') && token.length > 2) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const rawVal = token.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = parseBooleanFlagValue(key, rawVal);
        } else {
          flags[key] = rawVal;
        }
        continue;
      }

      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
        if (i + 1 >= argv.length) {
          throw new Error(`Missing value for --${key}`);
        }
        flags[key] = argv[i + 1];
        i += 1;
        continue;
      }

      flags[key] = true;
      continue;
    }

    if (!command) {
      command = token;
    } else if (SUBCOMMAND_COMMANDS.has(command) && subcommand === undefined) {
      subcommand = token;
    } else {
      positionals.push(token);
    }
  }

  return { command, subcommand, positionals, flags };
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Resolve prompt verbatim from `--prompt`, `--prompt-file`, or `--prompt -` (stdin).
 * Never trims or modifies non-empty prompt content.
 */
export async function resolvePromptInput(flags, deps = {}) {
  const hasPrompt = typeof flags.prompt === 'string';
  const hasPromptFile = typeof flags['prompt-file'] === 'string';

  if (hasPrompt && hasPromptFile) {
    throw new Error('Options --prompt and --prompt-file are mutually exclusive');
  }
  if (!hasPrompt && !hasPromptFile) {
    throw new Error('Missing prompt: provide --prompt, --prompt-file, or --prompt -');
  }

  let promptText;
  if (hasPromptFile) {
    const readFileSync = deps.readFileSync || ((filePath, enc) => fs.readFileSync(filePath, enc));
    promptText = readFileSync(flags['prompt-file'], 'utf8');
  } else if (flags.prompt === '-') {
    const readStdin = deps.readStdin || readAllStdin;
    promptText = await readStdin();
  } else {
    promptText = flags.prompt;
  }

  if (typeof promptText !== 'string' || promptText.trim().length === 0) {
    throw new Error('Prompt must not be empty');
  }

  return promptText;
}

function formatTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}${mm}${dd}-${hh}${min}${ss}`;
}

/**
 * Resolve destination file paths from `output`, `outputDir`, or the default output directory.
 */
export function resolveOutputPaths({ target, outputDir, output, filenames, now, cwd }) {
  if (!VALID_TARGETS.includes(target)) {
    throw new Error(`Invalid target "${target}"; expected one of: ${VALID_TARGETS.join(', ')}`);
  }
  if (outputDir !== undefined && output !== undefined) {
    throw new Error('Options outputDir and output are mutually exclusive');
  }
  if (!Array.isArray(filenames) || filenames.length === 0) {
    throw new Error('filenames must be a non-empty array');
  }

  const baseCwd = cwd || process.cwd();

  if (output !== undefined) {
    const resolvedOutput = path.resolve(baseCwd, output);
    if (filenames.length === 1) {
      return [resolvedOutput];
    }
    const parsed = path.parse(resolvedOutput);
    return filenames.map((name, idx) => {
      const ext = parsed.ext || path.extname(name);
      return path.join(parsed.dir, `${parsed.name}-${idx + 1}${ext}`);
    });
  }

  const targetDir =
    outputDir !== undefined
      ? path.resolve(baseCwd, outputDir)
      : path.join(
          baseCwd,
          'gemini-web-media-output',
          `${formatTimestamp(now instanceof Date ? now : new Date())}-${target}`,
        );

  return filenames.map((name) => path.join(targetDir, path.basename(name)));
}

/**
 * Build the canonical 10-field GenerationResult object and enforce non-empty files for `ok`.
 */
export function buildResult(fields = {}) {
  const status = fields.status;
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`Invalid status "${status}"; expected one of: ${VALID_STATUSES.join(', ')}`);
  }

  const files = Array.isArray(fields.files) ? fields.files : [];
  if (status === 'ok') {
    if (files.length === 0) {
      throw new Error('Result with status "ok" requires at least one entry in files');
    }
    for (const file of files) {
      if (
        !file ||
        typeof file !== 'object' ||
        typeof file.sizeBytes !== 'number' ||
        !Number.isFinite(file.sizeBytes) ||
        file.sizeBytes <= 0
      ) {
        throw new Error('Result with status "ok" requires positive finite sizeBytes on every file (cannot include 0-byte or invalid files)');
      }
    }
  }

  const result = {
    status,
    backend: fields.backend ?? 'playwright',
    account: fields.account ?? null,
    target: fields.target ?? null,
    prompt: typeof fields.prompt === 'string' ? fields.prompt : '',
    chatUrl: fields.chatUrl ?? null,
    files,
    replyText: typeof fields.replyText === 'string' ? fields.replyText : '',
    actionRequired: fields.actionRequired ?? null,
    error: fields.error ?? null,
  };

  // `attempts` is additive: appended after the canonical 10 fields and omitted
  // entirely when no prompt submission was started.
  if (Array.isArray(fields.attempts) && fields.attempts.length > 0) {
    result.attempts = fields.attempts.map((entry, index) => ({
      attempt: Number.isInteger(entry?.attempt) && entry.attempt > 0 ? entry.attempt : index + 1,
      status: VALID_STATUSES.includes(entry?.status) ? entry.status : 'error',
      chatUrl: typeof entry?.chatUrl === 'string' ? entry.chatUrl : null,
      error: typeof entry?.error === 'string' ? entry.error : null,
    }));
  }

  return result;
}

/**
 * Build the structured output object for `auth list`.
 */
export function buildAuthListResult({
  ready = false,
  chromePath = null,
  playwrightInstalled = false,
  activeAccount = null,
  accounts = [],
} = {}) {
  return {
    ready: Boolean(ready),
    chromePath: chromePath ?? null,
    playwrightInstalled: Boolean(playwrightInstalled),
    activeAccount: activeAccount ?? null,
    accounts: Array.isArray(accounts) ? accounts : [],
  };
}
