import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveDownloadDir,
  inferMimeType,
  snapshotDownloadDir,
  waitForNewDownloads,
  collectDownloadedFiles,
} from '../scripts/lib/download-watcher.mjs';

test('resolveDownloadDir and inferMimeType handle env override and media extensions', () => {
  assert.equal(resolveDownloadDir({ GEMINI_CHROME_DOWNLOAD_DIR: '/tmp/dl' }), '/tmp/dl');
  assert.equal(
    resolveDownloadDir({ HOME: '/Users/tester', GEMINI_CHROME_DOWNLOAD_DIR: '   ' }),
    '/Users/tester/Downloads',
  );
  assert.equal(
    resolveDownloadDir({ HOME: '/Users/tester', GEMINI_CHROME_DOWNLOAD_DIR: '~/CustomDl' }),
    '/Users/tester/CustomDl',
  );
  assert.equal(resolveDownloadDir({ HOME: '/Users/tester' }), '/Users/tester/Downloads');

  assert.equal(inferMimeType('clip.mp4'), 'video/mp4');
  assert.equal(inferMimeType('track.m4a'), 'audio/mp4');
  assert.equal(inferMimeType('img.png'), 'image/png');
  assert.equal(inferMimeType('PHOTO.JPEG'), 'image/jpeg');
  assert.equal(inferMimeType('anim.webp'), 'image/webp');
  assert.equal(inferMimeType('song.mp3'), 'audio/mpeg');
  assert.equal(inferMimeType('unknown.xyz'), 'application/octet-stream');
});

test('waitForNewDownloads ignores pre-existing files, waits for .crdownload completion, and rejects 0-byte files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-dl-'));
  try {
    fs.writeFileSync(path.join(dir, 'old.png'), 'old-bytes');
    const snap = await snapshotDownloadDir(dir);
    assert.ok(snap.entries['old.png']);

    const partPath = path.join(dir, 'fresh.png.crdownload');
    fs.writeFileSync(partPath, 'partial');
    setTimeout(() => {
      fs.renameSync(partPath, path.join(dir, 'fresh.png'));
      fs.writeFileSync(path.join(dir, 'fresh.png'), 'finished-image-bytes');
    }, 60);

    const found = await waitForNewDownloads(snap, { timeoutMs: 2000, pollMs: 25, settleMs: 30, minFiles: 1 });
    assert.deepEqual(found, [path.join(dir, 'fresh.png')]);

    const snap2 = await snapshotDownloadDir(dir);
    fs.writeFileSync(path.join(dir, 'empty.png'), '');
    await assert.rejects(
      () => waitForNewDownloads(snap2, { timeoutMs: 150, pollMs: 25, settleMs: 25, minFiles: 1 }),
      /timeout/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForNewDownloads waits for size stability, handles .part/.tmp, ignores pre-existing .tmp, and honors minFiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-dl-stable-'));
  try {
    fs.writeFileSync(path.join(dir, 'stale.tmp'), 'stale');
    const snap = await snapshotDownloadDir(dir);

    const growing = path.join(dir, 'video.mp4');
    fs.writeFileSync(growing, 'chunk1');
    setTimeout(() => {
      fs.appendFileSync(growing, '-chunk2-more-bytes');
    }, 35);
    setTimeout(() => {
      fs.writeFileSync(path.join(dir, 'song.m4a.part'), 'downloading');
    }, 45);
    setTimeout(() => {
      fs.renameSync(path.join(dir, 'song.m4a.part'), path.join(dir, 'song.m4a'));
      fs.writeFileSync(path.join(dir, 'song.m4a'), 'final-audio');
    }, 95);

    const found = await waitForNewDownloads(snap, { timeoutMs: 2500, pollMs: 20, settleMs: 45, minFiles: 2 });
    assert.equal(found.length, 2);
    assert.deepEqual([...found].sort(), [path.join(dir, 'song.m4a'), path.join(dir, 'video.mp4')]);
    assert.equal(fs.readFileSync(growing, 'utf8'), 'chunk1-chunk2-more-bytes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectDownloadedFiles copies/moves valid files, suffixes multi-output, and rejects 0-byte sources', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-collect-'));
  try {
    const f1 = path.join(tmp, 'a.png');
    const f2 = path.join(tmp, 'b.png');
    const zero = path.join(tmp, 'zero.png');
    const part = path.join(tmp, 'incomplete.png.crdownload');
    fs.writeFileSync(f1, 'img1');
    fs.writeFileSync(f2, 'img22');
    fs.writeFileSync(zero, '');
    fs.writeFileSync(part, 'partial');

    const copyDir = path.join(tmp, 'copied');
    const copied = await collectDownloadedFiles([f1], { target: 'image', outputDir: copyDir });
    assert.deepEqual(copied, [
      {
        path: path.join(copyDir, 'a.png'),
        filename: 'a.png',
        mimeType: 'image/png',
        sizeBytes: 4,
      },
    ]);
    assert.equal(fs.existsSync(f1), true);

    const outPrefix = path.join(tmp, 'out', 'art.png');
    const collected = await collectDownloadedFiles([f1, f2], { target: 'image', output: outPrefix, mode: 'move' });
    assert.deepEqual(collected.map((c) => c.path), [path.join(tmp, 'out', 'art-1.png'), path.join(tmp, 'out', 'art-2.png')]);
    assert.equal(collected[1].sizeBytes, 5);
    assert.equal(collected[1].filename, 'art-2.png');
    assert.equal(collected[1].mimeType, 'image/png');
    assert.equal(fs.existsSync(f1), false);
    assert.equal(fs.existsSync(f2), false);

    await assert.rejects(() => collectDownloadedFiles([zero], { target: 'image', outputDir: tmp }), /empty|0 bytes/i);
    await assert.rejects(() => collectDownloadedFiles([part], { target: 'image', outputDir: tmp }), /partial|incomplete/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectDownloadedFiles falls back to copy + unlink when rename fails with EXDEV', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-exdev-'));
  const origRename = fs.promises.rename;
  try {
    const src = path.join(tmp, 'clip.mp4');
    fs.writeFileSync(src, 'video-payload');
    const destDir = path.join(tmp, 'dest');

    fs.promises.rename = async () => {
      const err = new Error('cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    };

    const collected = await collectDownloadedFiles([src], {
      target: 'video',
      outputDir: destDir,
      mode: 'move',
    });

    assert.deepEqual(collected, [
      {
        path: path.join(destDir, 'clip.mp4'),
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 13,
      },
    ]);
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(path.join(destDir, 'clip.mp4'), 'utf8'), 'video-payload');
  } finally {
    fs.promises.rename = origRename;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
