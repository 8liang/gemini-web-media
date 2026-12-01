import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCATORS, VALID_STATUSES, VALID_TARGETS } from '../scripts/lib/constants.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, 'SKILL.md must start with YAML frontmatter delimited by ---');
  const rawYaml = match[1];
  const body = match[2];
  const fields = {};

  for (const line of rawYaml.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) {
      continue;
    }
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    assert.ok(kv, `Unexpected YAML frontmatter line: ${line}`);
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[kv[1]] = value;
  }

  return { fields, body };
}

function collectMjsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMjsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      results.push(fullPath);
    }
  }
  return results;
}

test('SKILL.md frontmatter satisfies agentskills.io and trigger-only rules', () => {
  const skillRaw = readRepoFile('SKILL.md');
  const { fields } = parseFrontmatter(skillRaw);

  assert.equal(fields.name, 'gemini-web-media');
  assert.equal(typeof fields.description, 'string');
  assert.ok(
    fields.description.startsWith('Use when'),
    'SKILL.md description must start with "Use when"',
  );
  assert.ok(
    fields.description.length <= 500,
    `SKILL.md description must be <= 500 chars (got ${fields.description.length})`,
  );
  assert.equal(
    /\b(I|me|my|we|our|you|your)\b/i.test(fields.description),
    false,
    'SKILL.md description must be written in third person',
  );

  const workflowSpoilers = [
    '制作图片',
    '制作视频',
    '制作音乐',
    'preview_open',
    'auth login',
    'StreamGenerate',
  ];
  for (const spoiler of workflowSpoilers) {
    assert.equal(
      fields.description.includes(spoiler),
      false,
      `SKILL.md description must not leak workflow spoiler "${spoiler}"`,
    );
  }
});

test('SKILL.md body links references cleanly, routes backends, lists 9 statuses, and enforces red lines', () => {
  const skillRaw = readRepoFile('SKILL.md');
  const { body } = parseFrontmatter(skillRaw);

  const wordCount = body.trim().split(/\s+/).filter(Boolean).length;
  assert.ok(wordCount < 500, `SKILL.md body should be < 500 words (got ${wordCount})`);

  const refFiles = [
    'references/gemini-ui-workflow.md',
    'references/backend-playwright.md',
    'references/backend-t3-preview.md',
    'references/backend-chrome-mcp.md',
  ];
  for (const refFile of refFiles) {
    assert.ok(
      body.includes(`[${refFile}](${refFile})`),
      `SKILL.md must include markdown link [${refFile}](${refFile})`,
    );
  }

  assert.equal(
    /@references\//.test(body),
    false,
    'SKILL.md must not use @ syntax for reference links',
  );

  assert.ok(
    body.includes('node scripts/gemini-web-media.mjs'),
    'SKILL.md must invoke CLI via `node scripts/gemini-web-media.mjs`',
  );
  assert.ok(
    body.includes('node scripts/gemini-web-media.mjs auth list --json'),
    'SKILL.md must instruct checking `node scripts/gemini-web-media.mjs auth list --json` first',
  );

  const bareCliRefs = body.match(/(?<!node )(?:\.\/)?scripts\/gemini-web-media\.mjs/g) ?? [];
  assert.equal(
    bareCliRefs.length,
    0,
    `SKILL.md must never invoke bare CLI path without \`node \`: ${bareCliRefs.join(', ')}`,
  );

  for (const target of VALID_TARGETS) {
    assert.ok(body.includes(target), `SKILL.md must document target "${target}"`);
  }

  for (const status of VALID_STATUSES) {
    assert.ok(body.includes(status), `SKILL.md must document status "${status}"`);
  }

  assert.match(
    body,
    /1\.\s*playwright[\s\S]*2\.\s*t3-preview[\s\S]*3\.\s*chrome-mcp/i,
    'SKILL.md must document exact auto routing order 1. playwright -> 2. t3-preview -> 3. chrome-mcp',
  );
  assert.match(body, /never silently fall back/i);
  assert.match(body, /verbatim/i);
  assert.match(body, /plain-text fallback/i);
  assert.match(body, /Anti-Rationalization/i);
  assert.match(body, /storageState/i);
});

test('reference manuals exist, are non-empty, and cover required anchors', () => {
  const uiDoc = readRepoFile('references/gemini-ui-workflow.md');
  assert.ok(uiDoc.trim().length > 200);
  assert.ok(uiDoc.includes('https://gemini.google.com/app'));
  for (let step = 1; step <= 7; step += 1) {
    assert.ok(uiDoc.includes(`${step}.`), `gemini-ui-workflow.md must include step ${step}`);
  }
  for (const label of [
    LOCATORS.newChat[0],
    LOCATORS.newChat[2],
    LOCATORS.moreTools[0],
    LOCATORS.moreTools[1],
    LOCATORS.targetTools.image[0],
    LOCATORS.targetTools.image[2],
    LOCATORS.targetTools.video[0],
    LOCATORS.targetTools.video[2],
    LOCATORS.targetTools.music[0],
    LOCATORS.targetTools.music[2],
    LOCATORS.composer[0],
    LOCATORS.composer[2],
    LOCATORS.sendButton[0],
    LOCATORS.sendButton[1],
    LOCATORS.stopButton[0],
    LOCATORS.stopButton[2],
    LOCATORS.downloadButton[0],
    LOCATORS.downloadButton[2],
  ]) {
    assert.ok(uiDoc.includes(label), `gemini-ui-workflow.md must include locator "${label}"`);
  }
  for (const status of VALID_STATUSES) {
    assert.ok(uiDoc.includes(status), `gemini-ui-workflow.md must mention status "${status}"`);
  }

  const pwDoc = readRepoFile('references/backend-playwright.md');
  assert.ok(pwDoc.trim().length > 200);
  for (const anchor of [
    'node scripts/gemini-web-media.mjs auth login',
    'node scripts/gemini-web-media.mjs auth list',
    'node scripts/gemini-web-media.mjs auth use',
    'node scripts/gemini-web-media.mjs auth status',
    'node scripts/gemini-web-media.mjs auth remove',
    'node scripts/gemini-web-media.mjs generate',
    'GEMINI_WEB_MEDIA_HOME',
    'Smoke Test Checklist',
    'image',
    'video',
    'music',
    'auth_required',
  ]) {
    assert.ok(pwDoc.includes(anchor), `backend-playwright.md must include "${anchor}"`);
  }

  const t3Doc = readRepoFile('references/backend-t3-preview.md');
  assert.ok(t3Doc.trim().length > 200);
  for (const anchor of [
    'preview_status',
    'preview_open',
    'reuseExistingTab',
    'profileId',
    'preview_snapshot',
    'preview_act',
    'preview_wait_for',
    't3_preview_close',
    'preview_evaluate',
    'auth_required',
    'challenge_required',
    'downloads snapshot',
    'downloads collect',
    'chatUrl',
  ]) {
    assert.ok(t3Doc.includes(anchor), `backend-t3-preview.md must include "${anchor}"`);
  }

  const mcpDoc = readRepoFile('references/backend-chrome-mcp.md');
  assert.ok(mcpDoc.trim().length > 200);
  for (const anchor of [
    'chrome-devtools-mcp',
    '@playwright/mcp',
    'evaluate_script',
    'GEMINI_CHROME_DOWNLOAD_DIR',
    'downloads snapshot',
    'downloads collect',
    'auth_required',
    'challenge_required',
  ]) {
    assert.ok(mcpDoc.includes(anchor), `backend-chrome-mcp.md must include "${anchor}"`);
  }
});

test('static compliance scan: scripts/**/*.mjs contain zero prohibited evasion or private-RPC patterns', () => {
  const scriptsDir = path.join(ROOT_DIR, 'scripts');
  const files = collectMjsFiles(scriptsDir);
  assert.ok(files.length >= 2, 'Expected multiple .mjs files under scripts/');

  const forbiddenTerms = [
    'addInitScript',
    'navigator.webdriver',
    'StreamGenerate',
    'batchexecute',
    'AutomationControlled',
    'stealth',
  ];

  const violations = [];
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const term of forbiddenTerms) {
      if (content.includes(term)) {
        violations.push(`${path.relative(ROOT_DIR, filePath)}: contains "${term}"`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
