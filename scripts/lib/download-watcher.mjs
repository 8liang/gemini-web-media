import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DOWNLOAD_POLL_MS } from './constants.mjs';
import { resolveOutputPaths } from './contract.mjs';

const PARTIAL_EXTENSIONS = ['.crdownload', '.part', '.tmp'];

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
});

function isPartialFilename(filename) {
  const lower = String(filename || '').toLowerCase();
  return PARTIAL_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readDirEntries(downloadDir) {
  let dirents;
  try {
    dirents = await fs.promises.readdir(downloadDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {};
    }
    throw err;
  }

  const entries = {};
  for (const dirent of dirents) {
    const fullPath = path.join(downloadDir, dirent.name);
    let stat;
    try {
      stat = await fs.promises.stat(fullPath);
    } catch (err) {
      // Browser downloads can rename/remove temp files mid-scan.
      if (err && err.code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    if (stat.isFile()) {
      entries[dirent.name] = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    }
  }
  return entries;
}

async function moveFileCrossDevice(srcPath, destPath) {
  try {
    await fs.promises.rename(srcPath, destPath);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') {
      throw err;
    }
    await fs.promises.copyFile(srcPath, destPath);
    await fs.promises.unlink(srcPath);
  }
}

/**
 * Resolve the browser download directory, honoring `GEMINI_CHROME_DOWNLOAD_DIR` or falling back to `~/Downloads`.
 */
export function resolveDownloadDir(env = process.env) {
  const homeDir = env?.HOME || env?.USERPROFILE || os.homedir();
  const override = env?.GEMINI_CHROME_DOWNLOAD_DIR;

  if (typeof override === 'string' && override.trim().length > 0) {
    const trimmed = override.trim();
    if (trimmed === '~') {
      return path.resolve(homeDir);
    }
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return path.resolve(homeDir, trimmed.slice(2));
    }
    return path.resolve(trimmed);
  }

  return path.join(homeDir, 'Downloads');
}

/**
 * Infer a media MIME type from a filename extension, defaulting to `application/octet-stream`.
 */
export function inferMimeType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/**
 * Capture a baseline snapshot of regular files in `downloadDir` before triggering a download.
 */
export async function snapshotDownloadDir(downloadDir) {
  if (typeof downloadDir !== 'string' || downloadDir.trim().length === 0) {
    throw new Error('downloadDir must be a non-empty string');
  }
  const resolvedDir = path.resolve(downloadDir);
  const entries = await readDirEntries(resolvedDir);
  return {
    downloadDir: resolvedDir,
    capturedAtMs: Date.now(),
    entries,
  };
}

/**
 * Poll `snapshot.downloadDir` until at least `minFiles` new/updated non-empty, non-partial files settle.
 */
export async function waitForNewDownloads(snapshot, opts = {}) {
  if (!snapshot || typeof snapshot.downloadDir !== 'string' || !snapshot.entries || typeof snapshot.entries !== 'object') {
    throw new Error('Invalid download snapshot');
  }

  const timeoutMs = opts.timeoutMs ?? 60_000;
  const pollMs = opts.pollMs ?? DEFAULT_DOWNLOAD_POLL_MS;
  const settleMs = opts.settleMs ?? DEFAULT_DOWNLOAD_POLL_MS;
  const minFiles = opts.minFiles ?? 1;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(`Invalid pollMs: ${pollMs}`);
  }
  if (!Number.isFinite(settleMs) || settleMs < 0) {
    throw new Error(`Invalid settleMs: ${settleMs}`);
  }
  if (!Number.isInteger(minFiles) || minFiles < 1) {
    throw new Error(`Invalid minFiles: ${minFiles}`);
  }

  const deadline = Date.now() + timeoutMs;
  const tracker = new Map();

  while (true) {
    const now = Date.now();
    const current = await readDirEntries(snapshot.downloadDir);

    let hasActivePartials = false;
    for (const [name, meta] of Object.entries(current)) {
      if (!isPartialFilename(name)) {
        continue;
      }
      const prev = snapshot.entries[name];
      if (!prev || meta.size !== prev.size || meta.mtimeMs > prev.mtimeMs) {
        hasActivePartials = true;
        break;
      }
    }

    for (const trackedName of tracker.keys()) {
      const meta = current[trackedName];
      if (!meta || meta.size <= 0 || isPartialFilename(trackedName)) {
        tracker.delete(trackedName);
      }
    }

    for (const [name, meta] of Object.entries(current)) {
      if (isPartialFilename(name) || meta.size <= 0) {
        continue;
      }
      const prev = snapshot.entries[name];
      if (prev && meta.size === prev.size && meta.mtimeMs <= prev.mtimeMs) {
        continue;
      }

      const existing = tracker.get(name);
      if (existing && existing.size === meta.size && existing.mtimeMs === meta.mtimeMs) {
        existing.polls += 1;
      } else {
        tracker.set(name, {
          size: meta.size,
          mtimeMs: meta.mtimeMs,
          stableSinceMs: now,
          polls: 1,
        });
      }
    }

    if (!hasActivePartials) {
      const settled = [];
      for (const [name, entry] of tracker.entries()) {
        if (entry.polls >= 2 && now - entry.stableSinceMs >= settleMs) {
          settled.push([name, entry]);
        }
      }

      if (settled.length >= minFiles) {
        settled.sort((a, b) => a[1].mtimeMs - b[1].mtimeMs || a[0].localeCompare(b[0]));
        return settled.map(([name]) => path.join(snapshot.downloadDir, name));
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(pollMs, remainingMs));
  }

  throw new Error(
    `Timeout after ${timeoutMs}ms waiting for ${minFiles} new download(s) in ${snapshot.downloadDir}`,
  );
}

/**
 * Validate non-empty downloaded files and copy or move them to resolved output paths.
 */
export async function collectDownloadedFiles(sourcePaths, opts) {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    throw new Error('sourcePaths must be a non-empty array');
  }
  if (!opts || typeof opts !== 'object') {
    throw new Error('opts object is required');
  }

  const mode = opts.mode ?? 'copy';
  if (mode !== 'copy' && mode !== 'move') {
    throw new Error(`Invalid collect mode "${mode}"; expected "copy" or "move"`);
  }

  for (const srcPath of sourcePaths) {
    if (typeof srcPath !== 'string' || srcPath.trim().length === 0) {
      throw new Error('Each source path must be a non-empty string');
    }
    if (isPartialFilename(path.basename(srcPath))) {
      throw new Error(`Refusing partial or incomplete download file: ${srcPath}`);
    }
    const stat = await fs.promises.stat(srcPath);
    if (!stat.isFile()) {
      throw new Error(`Source path is not a regular file: ${srcPath}`);
    }
    if (stat.size <= 0) {
      throw new Error(`Source file is empty (0 bytes): ${srcPath}`);
    }
  }

  const destPaths = resolveOutputPaths({
    target: opts.target,
    outputDir: opts.outputDir,
    output: opts.output,
    filenames: sourcePaths.map((p) => path.basename(p)),
    now: opts.now,
    cwd: opts.cwd,
  });

  const artifacts = [];
  for (let i = 0; i < sourcePaths.length; i += 1) {
    const resolvedSrc = path.resolve(sourcePaths[i]);
    const resolvedDest = path.resolve(destPaths[i]);

    await fs.promises.mkdir(path.dirname(resolvedDest), { recursive: true });
    if (resolvedSrc !== resolvedDest) {
      if (mode === 'copy') {
        await fs.promises.copyFile(resolvedSrc, resolvedDest);
      } else {
        await moveFileCrossDevice(resolvedSrc, resolvedDest);
      }
    }

    const destStat = await fs.promises.stat(resolvedDest);
    if (destStat.size <= 0) {
      throw new Error(`Collected file is empty (0 bytes): ${resolvedDest}`);
    }

    artifacts.push({
      path: resolvedDest,
      filename: path.basename(resolvedDest),
      mimeType: inferMimeType(resolvedDest),
      sizeBytes: destStat.size,
    });
  }

  return artifacts;
}
