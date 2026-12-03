import fs from 'node:fs';

const IMAGE_FORMATS = Object.freeze(new Set(['png', 'jpeg', 'webp', 'gif']));
const VIDEO_FORMATS = Object.freeze(new Set(['mp4', 'mov', 'webm']));
const AUDIO_FORMATS = Object.freeze(new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a']));

// Music downloaded from Gemini can be an MP4/MOV video carrying a cover image,
// so a video container is an accepted result for target "music" as well.
const TARGET_FORMATS = Object.freeze({
  image: IMAGE_FORMATS,
  video: VIDEO_FORMATS,
  music: Object.freeze(new Set([...AUDIO_FORMATS, ...VIDEO_FORMATS])),
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ISO_BMFF_AUDIO_BRANDS = Object.freeze(new Set(['M4A ', 'M4B ', 'M4P ']));
// AVIF/HEIF stills share the ftyp container with MP4 but are not video.
const ISO_BMFF_STILL_BRANDS = Object.freeze(new Set(['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1']));
const ISO_BMFF_MOV_BRANDS = Object.freeze(new Set(['qt  ']));
const MAX_EBML_HEADER_BYTES = 4096;
const MAX_FTYP_BYTES = 4096;
const MAX_JPEG_SEGMENTS = 65536;

function result(ok, format, width, height, error) {
  return { ok, format, width, height, error };
}

function mediaResult(format, width, height, error) {
  return { format, width, height, error };
}

async function readAt(handle, position, length) {
  if (length <= 0 || position < 0) {
    return Buffer.alloc(0);
  }
  const buf = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buf, 0, length, position);
  return buf.subarray(0, bytesRead);
}

async function readPng(handle, size) {
  if (size < 24) {
    return mediaResult('png', null, null, 'PNG file is truncated (missing IHDR).');
  }
  const head = await readAt(handle, 8, 16);
  if (head.length < 16) {
    return mediaResult('png', null, null, 'PNG file is truncated (missing IHDR).');
  }
  const chunkLength = head.readUInt32BE(0);
  const chunkType = head.toString('latin1', 4, 8);
  const width = head.readUInt32BE(8);
  const height = head.readUInt32BE(12);
  if (chunkLength < 13 || chunkType !== 'IHDR' || width <= 0 || height <= 0) {
    return mediaResult('png', null, null, 'PNG IHDR is invalid.');
  }
  return mediaResult('png', width, height, null);
}

function readGif(head) {
  if (head.length < 10) {
    return mediaResult('gif', null, null, 'GIF file is truncated (missing logical screen descriptor).');
  }
  const width = head.readUInt16LE(6);
  const height = head.readUInt16LE(8);
  if (width <= 0 || height <= 0) {
    return mediaResult('gif', null, null, 'GIF logical screen size is invalid.');
  }
  return mediaResult('gif', width, height, null);
}

async function readWebp(handle, size) {
  if (size < 20) {
    return mediaResult('webp', null, null, 'WebP file is truncated (missing chunk header).');
  }
  const chunkHeader = await readAt(handle, 12, 8);
  if (chunkHeader.length < 8) {
    return mediaResult('webp', null, null, 'WebP file is truncated (missing chunk header).');
  }
  const fourcc = chunkHeader.toString('latin1', 0, 4);
  const chunkSize = chunkHeader.readUInt32LE(4);
  const payloadPos = 20;

  if (fourcc === 'VP8X') {
    if (chunkSize < 10 || size < payloadPos + 10) {
      return mediaResult('webp', null, null, 'WebP VP8X chunk is truncated.');
    }
    const payload = await readAt(handle, payloadPos, 10);
    if (payload.length < 10) {
      return mediaResult('webp', null, null, 'WebP VP8X chunk is truncated.');
    }
    const width = payload.readUIntLE(4, 3) + 1;
    const height = payload.readUIntLE(7, 3) + 1;
    return mediaResult('webp', width, height, null);
  }

  if (fourcc === 'VP8 ') {
    if (chunkSize < 10 || size < payloadPos + 10) {
      return mediaResult('webp', null, null, 'WebP VP8 chunk is truncated.');
    }
    const payload = await readAt(handle, payloadPos, 10);
    if (payload.length < 10) {
      return mediaResult('webp', null, null, 'WebP VP8 chunk is truncated.');
    }
    if (payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
      return mediaResult('webp', null, null, 'WebP VP8 frame header is invalid.');
    }
    const width = payload.readUInt16LE(6) & 0x3fff;
    const height = payload.readUInt16LE(8) & 0x3fff;
    if (width <= 0 || height <= 0) {
      return mediaResult('webp', null, null, 'WebP VP8 dimensions are invalid.');
    }
    return mediaResult('webp', width, height, null);
  }

  if (fourcc === 'VP8L') {
    if (chunkSize < 5 || size < payloadPos + 5) {
      return mediaResult('webp', null, null, 'WebP VP8L chunk is truncated.');
    }
    const payload = await readAt(handle, payloadPos, 5);
    if (payload.length < 5) {
      return mediaResult('webp', null, null, 'WebP VP8L chunk is truncated.');
    }
    if (payload[0] !== 0x2f) {
      return mediaResult('webp', null, null, 'WebP VP8L signature is invalid.');
    }
    const bits = payload.readUInt32LE(1);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return mediaResult('webp', width, height, null);
  }

  return mediaResult('webp', null, null, `Unsupported WebP chunk "${fourcc}".`);
}

function isSofMarker(marker) {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function parseExifOrientation(payload) {
  if (payload.length < 14 || payload.toString('latin1', 0, 6) !== 'Exif\0\0') {
    return null;
  }
  const tiff = 6;
  const order = payload.toString('latin1', tiff, tiff + 2);
  let littleEndian;
  if (order === 'II') {
    littleEndian = true;
  } else if (order === 'MM') {
    littleEndian = false;
  } else {
    return null;
  }
  const readU16 = (offset) =>
    littleEndian ? payload.readUInt16LE(offset) : payload.readUInt16BE(offset);
  const readU32 = (offset) =>
    littleEndian ? payload.readUInt32LE(offset) : payload.readUInt32BE(offset);

  if (tiff + 8 > payload.length || readU16(tiff + 2) !== 42) {
    return null;
  }
  const ifdOffset = readU32(tiff + 4);
  const ifd = tiff + ifdOffset;
  if (ifd + 2 > payload.length) {
    return null;
  }
  const entryCount = readU16(ifd);
  if (entryCount > 512) {
    return null;
  }
  for (let index = 0; index < entryCount; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > payload.length) {
      return null;
    }
    if (readU16(entry) === 0x0112) {
      const type = readU16(entry + 2);
      const count = readU32(entry + 4);
      if (type !== 3 || count < 1) {
        return null;
      }
      const value = readU16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

async function readJpeg(handle, size) {
  let position = 2;
  let orientation = null;
  let segments = 0;

  while (position + 2 <= size) {
    segments += 1;
    if (segments > MAX_JPEG_SEGMENTS) {
      return mediaResult('jpeg', null, null, 'JPEG marker scan exceeded its segment limit.');
    }

    const markerBytes = await readAt(handle, position, 2);
    if (markerBytes.length < 2) {
      break;
    }
    if (markerBytes[0] !== 0xff) {
      return mediaResult('jpeg', null, null, 'JPEG marker sequence is invalid.');
    }

    const marker = markerBytes[1];
    if (marker === 0xff) {
      position += 1; // Fill byte.
      continue;
    }
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      position += 2; // Standalone markers without a length field.
      continue;
    }
    if (marker === 0xd9) {
      break; // End of image before any SOF.
    }

    const lengthBytes = await readAt(handle, position + 2, 2);
    if (lengthBytes.length < 2) {
      break;
    }
    const segmentLength = lengthBytes.readUInt16BE(0);
    if (segmentLength < 2) {
      return mediaResult('jpeg', null, null, 'JPEG segment length is invalid.');
    }
    const payloadPosition = position + 4;
    const payloadLength = segmentLength - 2;
    if (payloadPosition + payloadLength > size) {
      return mediaResult('jpeg', null, null, 'JPEG segment is truncated.');
    }

    if (isSofMarker(marker)) {
      if (payloadLength < 5) {
        return mediaResult('jpeg', null, null, 'JPEG SOF segment is truncated.');
      }
      const sof = await readAt(handle, payloadPosition, 5);
      if (sof.length < 5) {
        return mediaResult('jpeg', null, null, 'JPEG SOF segment is truncated.');
      }
      let width = sof.readUInt16BE(3);
      let height = sof.readUInt16BE(1);
      if (width <= 0 || height <= 0) {
        return mediaResult('jpeg', null, null, 'JPEG SOF dimensions are invalid.');
      }
      // EXIF orientations 5-8 rotate by 90/270 degrees, so displayed width/height swap.
      if (orientation !== null && orientation >= 5 && orientation <= 8) {
        [width, height] = [height, width];
      }
      return mediaResult('jpeg', width, height, null);
    }

    if (marker === 0xda) {
      break; // Start of scan before any SOF.
    }

    if (marker === 0xe1 && orientation === null && payloadLength > 0) {
      const payload = await readAt(handle, payloadPosition, payloadLength);
      if (payload.length >= 6 && payload.toString('latin1', 0, 6) === 'Exif\0\0') {
        orientation = parseExifOrientation(payload);
      }
    }

    position = payloadPosition + payloadLength;
  }

  return mediaResult('jpeg', null, null, 'JPEG SOF marker was not found before the end of the file.');
}

async function readIsoBmff(handle, size, head) {
  const boxSize = head.readUInt32BE(0);
  if (boxSize < 16) {
    return mediaResult(null, null, null, 'ISO BMFF ftyp box is invalid.');
  }
  if (boxSize > size) {
    return mediaResult(null, null, null, 'ISO BMFF ftyp box is truncated.');
  }
  const box = await readAt(handle, 0, Math.min(boxSize, MAX_FTYP_BYTES));
  if (box.length < 16) {
    return mediaResult(null, null, null, 'ISO BMFF ftyp box is truncated.');
  }
  const majorBrand = box.toString('latin1', 8, 12);
  if (ISO_BMFF_AUDIO_BRANDS.has(majorBrand)) {
    return mediaResult('m4a', null, null, null);
  }
  if (ISO_BMFF_STILL_BRANDS.has(majorBrand)) {
    return mediaResult(null, null, null, `Unsupported image container "${majorBrand}".`);
  }
  if (ISO_BMFF_MOV_BRANDS.has(majorBrand)) {
    return mediaResult('mov', null, null, null);
  }
  return mediaResult('mp4', null, null, null);
}

async function readEbml(handle, size) {
  const head = await readAt(handle, 0, Math.min(size, MAX_EBML_HEADER_BYTES));
  if (head.includes(Buffer.from('webm', 'latin1'))) {
    return mediaResult('webm', null, null, null);
  }
  return mediaResult(null, null, null, 'EBML container is not WebM.');
}

function isMp3FrameSync(head) {
  if (head.length < 2) {
    return false;
  }
  if (head[0] !== 0xff || (head[1] & 0xe0) !== 0xe0) {
    return false;
  }
  const version = (head[1] >> 3) & 0x03;
  const layer = (head[1] >> 1) & 0x03;
  if (version === 0x01 || layer === 0x00) {
    return false; // Reserved MPEG version or layer (this also excludes ADTS AAC).
  }
  if (head.length >= 3) {
    const bitrateIndex = (head[2] >> 4) & 0x0f;
    const sampleRateIndex = (head[2] >> 2) & 0x03;
    if (bitrateIndex === 0x0f || sampleRateIndex === 0x03) {
      return false;
    }
  }
  return true;
}

async function detectMedia(handle, size) {
  const head = await readAt(handle, 0, Math.min(size, 64));
  if (head.length < 4) {
    return mediaResult(null, null, null, 'File is too small to identify.');
  }

  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return readPng(handle, size);
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return readJpeg(handle, size);
  }
  if (head.toString('latin1', 0, 4) === 'GIF8') {
    return readGif(head);
  }
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF') {
    const kind = head.toString('latin1', 8, 12);
    if (kind === 'WEBP') {
      return readWebp(handle, size);
    }
    if (kind === 'WAVE') {
      return mediaResult('wav', null, null, null);
    }
  }
  if (head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp') {
    return readIsoBmff(handle, size, head);
  }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return readEbml(handle, size);
  }
  if (head.length >= 10 && head.toString('latin1', 0, 3) === 'ID3') {
    return mediaResult('mp3', null, null, null);
  }
  if (isMp3FrameSync(head)) {
    return mediaResult('mp3', null, null, null);
  }
  if (head.toString('latin1', 0, 4) === 'OggS') {
    return mediaResult('ogg', null, null, null);
  }
  if (head.toString('latin1', 0, 4) === 'fLaC') {
    return mediaResult('flac', null, null, null);
  }

  return mediaResult(null, null, null, 'Unrecognized media format.');
}

/**
 * Verify that a downloaded file's content really is the requested media type.
 * Detection reads only bounded header/segment ranges, so large videos are never
 * loaded into memory. It does not decode the media, so damage past the headers is not detected.
 * Never throws: malformed input yields `ok: false`.
 */
export async function verifyMediaFile(filePath, { target } = {}) {
  try {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      return result(false, null, null, null, 'A file path is required.');
    }

    const handle = await fs.promises.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return result(false, null, null, null, 'Path is not a regular file.');
      }
      if (stat.size <= 0) {
        return result(false, null, null, null, 'File is empty.');
      }

      const detected = await detectMedia(handle, stat.size);
      const isImage = IMAGE_FORMATS.has(detected.format);
      const width = isImage ? detected.width ?? null : null;
      const height = isImage ? detected.height ?? null : null;

      if (detected.error) {
        return result(false, detected.format ?? null, width, height, detected.error);
      }

      const allowed = TARGET_FORMATS[target];
      if (!allowed) {
        return result(false, detected.format, width, height, `Unknown target "${target}".`);
      }
      if (!allowed.has(detected.format)) {
        return result(
          false,
          detected.format,
          width,
          height,
          `Downloaded content is ${detected.format}, not ${target}.`,
        );
      }
      return result(true, detected.format, width, height, null);
    } finally {
      try {
        await handle.close();
      } catch {
        // Read-only handle; a close failure must not mask the verification result.
      }
    }
  } catch (err) {
    return result(false, null, null, null, err?.message ?? String(err));
  }
}
