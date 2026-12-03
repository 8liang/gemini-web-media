import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyMediaFile } from '../scripts/lib/media-verify.mjs';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTempFile(dir, name, bytes) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

function u16be(n) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(n, 0);
  return buf;
}

function png(width, height) {
  const buf = Buffer.alloc(33);
  PNG_SIG.copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function gif(width, height) {
  const buf = Buffer.alloc(13);
  buf.write('GIF89a', 0, 'latin1');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function webpVp8(width, height) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8 ', 12, 'latin1');
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width, 26);
  buf.writeUInt16LE(height, 28);
  return buf;
}

function webpVp8l(width, height) {
  const buf = Buffer.alloc(25);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(17, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8L', 12, 'latin1');
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = (width - 1) | ((height - 1) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function webpVp8x(width, height) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8X', 12, 'latin1');
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

function exifApp1(orientation) {
  const payload = Buffer.alloc(32);
  payload.write('Exif\0\0', 0, 'latin1');
  payload.write('II', 6, 'latin1');
  payload.writeUInt16LE(42, 8);
  payload.writeUInt32LE(8, 10);
  payload.writeUInt16LE(1, 14);
  payload.writeUInt16LE(0x0112, 16);
  payload.writeUInt16LE(3, 18);
  payload.writeUInt32LE(1, 20);
  payload.writeUInt16LE(orientation, 24);
  payload.writeUInt32LE(0, 28);
  return Buffer.concat([Buffer.from([0xff, 0xe1]), u16be(payload.length + 2), payload]);
}

function app2Padding(payloadLength) {
  const payload = Buffer.alloc(payloadLength, 0x11);
  return Buffer.concat([Buffer.from([0xff, 0xe2]), u16be(payload.length + 2), payload]);
}

function sof0(width, height) {
  const payload = Buffer.alloc(9);
  payload[0] = 8;
  payload.writeUInt16BE(height, 1);
  payload.writeUInt16BE(width, 3);
  payload[5] = 1;
  payload[6] = 1;
  payload[7] = 0x11;
  return Buffer.concat([Buffer.from([0xff, 0xc0]), u16be(payload.length + 2), payload]);
}

function jpeg({ width, height, orientation, paddingSegments = 0 }) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation !== undefined) {
    parts.push(exifApp1(orientation));
  }
  for (let i = 0; i < paddingSegments; i += 1) {
    parts.push(app2Padding(65533));
  }
  parts.push(sof0(width, height), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function mp4(brand, compatible = []) {
  const boxSize = 16 + compatible.length * 4;
  const buf = Buffer.alloc(boxSize);
  buf.writeUInt32BE(boxSize, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write(brand, 8, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  compatible.forEach((other, idx) => buf.write(other, 16 + idx * 4, 'latin1'));
  return buf;
}

function webm() {
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84]),
    Buffer.from('webm', 'latin1'),
    Buffer.alloc(64),
  ]);
}

function wav() {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  return buf;
}

test('verifyMediaFile detects PNG, GIF, and all WebP variants with pixel dimensions', async () => {
  const dir = makeTempDir('gwm-verify-image-');
  try {
    const cases = [
      ['a.png', png(640, 480), 'png', 640, 480],
      ['b.gif', gif(320, 200), 'gif', 320, 200],
      ['c.webp', webpVp8(800, 600), 'webp', 800, 600],
      ['d.webp', webpVp8l(1024, 768), 'webp', 1024, 768],
      ['e.webp', webpVp8x(1920, 1080), 'webp', 1920, 1080],
    ];
    for (const [name, bytes, format, width, height] of cases) {
      const filePath = writeTempFile(dir, name, bytes);
      const res = await verifyMediaFile(filePath, { target: 'image' });
      assert.deepEqual(res, { ok: true, format, width, height, error: null }, name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyMediaFile walks JPEG markers past large APP segments and honors EXIF orientation 5-8', async () => {
  const dir = makeTempDir('gwm-verify-jpeg-');
  try {
    const plain = writeTempFile(dir, 'plain.jpg', jpeg({ width: 4032, height: 3024 }));
    assert.deepEqual(await verifyMediaFile(plain, { target: 'image' }), {
      ok: true,
      format: 'jpeg',
      width: 4032,
      height: 3024,
      error: null,
    });

    // Three full-size APP2 segments put the SOF well past the first 64 KiB.
    const padded = writeTempFile(
      dir,
      'padded.jpg',
      jpeg({ width: 4032, height: 3024, orientation: 1, paddingSegments: 3 }),
    );
    assert.deepEqual(await verifyMediaFile(padded, { target: 'image' }), {
      ok: true,
      format: 'jpeg',
      width: 4032,
      height: 3024,
      error: null,
    });

    // Orientation 6 means the stored landscape bitmap is displayed portrait.
    const rotated = writeTempFile(
      dir,
      'rotated.jpg',
      jpeg({ width: 4032, height: 3024, orientation: 6, paddingSegments: 1 }),
    );
    assert.deepEqual(await verifyMediaFile(rotated, { target: 'image' }), {
      ok: true,
      format: 'jpeg',
      width: 3024,
      height: 4032,
      error: null,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyMediaFile detects MP4, MOV, WebM, and distinguishes audio-only M4A brands', async () => {
  const dir = makeTempDir('gwm-verify-video-');
  try {
    const mp4File = writeTempFile(dir, 'clip.mp4', mp4('isom', ['mp41', 'avc1']));
    assert.deepEqual(await verifyMediaFile(mp4File, { target: 'video' }), {
      ok: true,
      format: 'mp4',
      width: null,
      height: null,
      error: null,
    });

    const movFile = writeTempFile(dir, 'clip.mov', mp4('qt  ', ['qt  ']));
    assert.deepEqual(await verifyMediaFile(movFile, { target: 'video' }), {
      ok: true,
      format: 'mov',
      width: null,
      height: null,
      error: null,
    });

    const webmFile = writeTempFile(dir, 'clip.webm', webm());
    assert.deepEqual(await verifyMediaFile(webmFile, { target: 'video' }), {
      ok: true,
      format: 'webm',
      width: null,
      height: null,
      error: null,
    });

    const m4aFile = writeTempFile(dir, 'track.m4a', mp4('M4A ', ['isom']));
    const asMusic = await verifyMediaFile(m4aFile, { target: 'music' });
    assert.equal(asMusic.ok, true);
    assert.equal(asMusic.format, 'm4a');
    const asVideo = await verifyMediaFile(m4aFile, { target: 'video' });
    assert.equal(asVideo.ok, false);
    assert.equal(asVideo.format, 'm4a');
    assert.match(asVideo.error, /m4a/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyMediaFile detects MP3 (ID3 and frame sync), WAV, OGG, and FLAC from content', async () => {
  const dir = makeTempDir('gwm-verify-audio-');
  try {
    const cases = [
      ['id3.mp3', Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(30)]), 'mp3'],
      ['sync.mp3', Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(64)]), 'mp3'],
      ['a.wav', wav(), 'wav'],
      ['a.ogg', Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(60)]), 'ogg'],
      ['a.flac', Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(60)]), 'flac'],
    ];
    for (const [name, bytes, format] of cases) {
      const filePath = writeTempFile(dir, name, bytes);
      assert.deepEqual(
        await verifyMediaFile(filePath, { target: 'music' }),
        { ok: true, format, width: null, height: null, error: null },
        name,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyMediaFile accepts a video container for target music', async () => {
  const dir = makeTempDir('gwm-verify-music-video-');
  try {
    const filePath = writeTempFile(dir, 'music-with-cover.mp4', mp4('isom', ['mp42']));
    assert.deepEqual(await verifyMediaFile(filePath, { target: 'music' }), {
      ok: true,
      format: 'mp4',
      width: null,
      height: null,
      error: null,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyMediaFile rejects mismatched types, malformed, and truncated content without throwing', async () => {
  const dir = makeTempDir('gwm-verify-bad-');
  try {
    const pngFile = writeTempFile(dir, 'a.png', png(10, 10));
    const asVideo = await verifyMediaFile(pngFile, { target: 'video' });
    assert.equal(asVideo.ok, false);
    assert.equal(asVideo.format, 'png');
    assert.equal(asVideo.width, 10);
    assert.match(asVideo.error, /png/);

    const mp4File = writeTempFile(dir, 'a.mp4', mp4('isom'));
    const asImage = await verifyMediaFile(mp4File, { target: 'image' });
    assert.equal(asImage.ok, false);
    assert.equal(asImage.format, 'mp4');

    const cases = [
      ['empty.bin', Buffer.alloc(0)],
      ['truncated.png', PNG_SIG.subarray(0, 10)],
      ['no-sof.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
      ['bad-length.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0xff, 0xff]), Buffer.alloc(8)])],
      ['truncated.webp', webpVp8x(100, 100).subarray(0, 20)],
      ['short.gif', Buffer.from('GIF8', 'latin1')],
      ['text.bin', Buffer.from('this is not media at all', 'latin1')],
      ['junk.ebml', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00])],
    ];
    for (const [name, bytes] of cases) {
      const filePath = writeTempFile(dir, name, bytes);
      const res = await verifyMediaFile(filePath, { target: 'image' });
      assert.equal(res.ok, false, name);
      assert.equal(typeof res.error, 'string', name);
      assert.ok(res.error.length > 0, name);
    }

    const missing = await verifyMediaFile(path.join(dir, 'does-not-exist.png'), { target: 'image' });
    assert.equal(missing.ok, false);
    assert.equal(missing.format, null);
    assert.equal(missing.width, null);
    assert.equal(missing.height, null);
    assert.ok(missing.error.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media-verify: AVIF and HEIC stills are not mistaken for MP4 video', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwm-still-'));
  try {
    for (const brand of ['avif', 'heic']) {
      const file = path.join(dir, `still.${brand}`);
      fs.writeFileSync(file, Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from(`ftyp${brand}\0\0\0\0`)]));
      const res = await verifyMediaFile(file, { target: 'video' });
      assert.equal(res.ok, false);
      assert.match(res.error, new RegExp(brand));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
