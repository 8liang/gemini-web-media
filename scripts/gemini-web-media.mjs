#!/usr/bin/env node
import { parseCliArgs } from './lib/contract.mjs';
import {
  runAuthList,
  runAuthLogin,
  runAuthRemove,
  runAuthStatus,
  runAuthUse,
  runDownloadsCollect,
  runDownloadsSnapshot,
  runGenerate,
  runRecover,
} from './lib/commands.mjs';

const HELP_TEXT = `gemini-web-media — Gemini Web Media CLI (Playwright backend & download helpers)

Usage:
  node scripts/gemini-web-media.mjs auth login [--account <name>] [--label <text>] [--timeout <sec>] [--headed]
  node scripts/gemini-web-media.mjs auth list [--json]
  node scripts/gemini-web-media.mjs auth use <account>
  node scripts/gemini-web-media.mjs auth status [--account <name>] [--headed]
  node scripts/gemini-web-media.mjs auth remove <account> [--yes]

  node scripts/gemini-web-media.mjs generate \\
    --target <image|video|music> \\
    (--prompt <text> | --prompt-file <path> | --prompt -) \\
    [--account <name>] [--output-dir <dir>] [--output <file>] \\
    [--timeout <sec>] [--max-attempts <n>] [--verify] [--headed] [--backend <auto|playwright>]

  node scripts/gemini-web-media.mjs recover \\
    --chat-url <https://gemini.google.com/app/<id>> \\
    --target <image|video|music> \\
    [--account <name>] [--output-dir <dir> | --output <file>] \\
    [--timeout <sec>] [--verify] [--headed]

  node scripts/gemini-web-media.mjs downloads snapshot [--download-dir <dir>] [--output <file>]
  node scripts/gemini-web-media.mjs downloads collect \\
    --snapshot <file> --target <image|video|music> \\
    [--output-dir <dir>] [--output <file>] [--timeout <sec>] \\
    [--mode <copy|move>] [--min-files <n>]

  node scripts/gemini-web-media.mjs --help
`;

async function dispatchAuth(subcommand, positionals, flags) {
  switch (subcommand) {
    case 'login':
      return runAuthLogin({
        account: flags.account,
        label: flags.label,
        timeoutSec: flags.timeout,
        headed: Boolean(flags.headed),
      });
    case 'list':
      return runAuthList({});
    case 'use':
      return runAuthUse({
        account: positionals[0] ?? flags.account,
      });
    case 'status':
      return runAuthStatus({
        account: flags.account ?? positionals[0],
        headed: Boolean(flags.headed),
      });
    case 'remove':
      return runAuthRemove({
        account: positionals[0] ?? flags.account,
        yes: flags.yes,
      });
    default:
      return {
        status: 'error',
        error: subcommand
          ? `Unknown auth subcommand "${subcommand}". Expected: login, list, use, status, remove`
          : 'Missing auth subcommand. Expected: login, list, use, status, remove',
      };
  }
}

async function dispatchDownloads(subcommand, flags) {
  switch (subcommand) {
    case 'snapshot':
      return runDownloadsSnapshot({
        downloadDir: flags['download-dir'],
        outFile: flags.output,
      });
    case 'collect':
      return runDownloadsCollect({
        snapshotPath: flags.snapshot,
        target: flags.target,
        outputDir: flags['output-dir'],
        output: flags.output,
        timeoutSec: flags.timeout,
        mode: flags.mode,
        minFiles: flags['min-files'],
      });
    default:
      return {
        status: 'error',
        error: subcommand
          ? `Unknown downloads subcommand "${subcommand}". Expected: snapshot, collect`
          : 'Missing downloads subcommand. Expected: snapshot, collect',
      };
  }
}

function resolveExitCode(command, subcommand, result) {
  if (command === 'auth' && subcommand === 'list' && result && !Object.hasOwn(result, 'status')) {
    return 0;
  }
  return result?.status === 'ok' ? 0 : 1;
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ status: 'error', error: err.message })}\n`);
    process.exitCode = 1;
    return;
  }

  const { command, subcommand, positionals, flags } = parsed;

  if (flags.help) {
    process.stdout.write(HELP_TEXT);
    process.exitCode = 0;
    return;
  }

  let result;
  try {
    if (command === 'auth') {
      result = await dispatchAuth(subcommand, positionals, flags);
    } else if (command === 'downloads') {
      result = await dispatchDownloads(subcommand, flags);
    } else if (command === 'generate') {
      result = await runGenerate({
        target: flags.target,
        prompt: flags.prompt,
        promptFile: flags['prompt-file'],
        account: flags.account,
        outputDir: flags['output-dir'],
        output: flags.output,
        timeoutSec: flags.timeout,
        maxAttempts: flags['max-attempts'],
        verify: Boolean(flags.verify),
        headed: Boolean(flags.headed),
        backend: flags.backend,
      });
    } else if (command === 'recover') {
      result = await runRecover({
        chatUrl: flags['chat-url'],
        target: flags.target,
        account: flags.account,
        outputDir: flags['output-dir'],
        output: flags.output,
        timeoutSec: flags.timeout,
        verify: Boolean(flags.verify),
        headed: Boolean(flags.headed),
      });
    } else {
      result = {
        status: 'error',
        error: command
          ? `Unknown command "${command}". Run with --help for usage.`
          : 'Missing command. Run with --help for usage.',
      };
    }
  } catch (err) {
    process.stderr.write(`${err?.stack ?? err?.message ?? String(err)}\n`);
    result = {
      status: 'error',
      error: err?.message ?? String(err),
    };
  }

  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = resolveExitCode(command, subcommand, result);
}

await main();
