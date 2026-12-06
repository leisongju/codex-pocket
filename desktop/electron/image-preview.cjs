'use strict';

const { constants } = require('node:fs');
const fs = require('node:fs/promises');

const maxHeaderBytes = 256 * 1024;
const maxEdge = 1792;
const maxPixels = 1_000_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const supported = new Set(['image/png', 'image/jpeg', 'image/bmp']);
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(pngSignature) ||
      bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function staticPngSize(bytes) {
  const size = pngSize(bytes);
  if (!size) return null;
  for (let offset = 33; offset + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const chunk = bytes.toString('ascii', offset + 4, offset + 8);
    if (chunk === 'acTL') return null;
    if (chunk === 'IDAT') return size;
    offset += 12 + length;
  }
  return null;
}

function jpegSize(bytes, { allowExif = true } = {}) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return null;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda || offset + 2 > bytes.length) return null;
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    // Quick Look applies Exif orientation. Keep the source when its stored axes may differ.
    if (!allowExif && marker === 0xe1 && length >= 8 &&
        bytes.toString('ascii', offset + 2, offset + 8) === 'Exif\0\0') return null;
    if (jpegFrames.has(marker) && length >= 7) {
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  return null;
}

function bmpSize(bytes) {
  if (bytes.length < 26 || bytes.toString('ascii', 0, 2) !== 'BM') return null;
  const format = bytes.readUInt32LE(14);
  if (format === 12) return { width: bytes.readUInt16LE(18), height: bytes.readUInt16LE(20) };
  if (format < 40) return null;
  return { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) };
}

async function sourceSize({ filename, mime, size }) {
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.allocUnsafe(Math.min(size, mime === 'image/bmp' ? 26 : maxHeaderBytes));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const bytes = header.subarray(0, bytesRead);
    if (mime === 'image/png') return staticPngSize(bytes);
    if (mime === 'image/jpeg') return jpegSize(bytes, { allowExif: false });
    return bmpSize(bytes);
  } finally {
    await handle.close();
  }
}

function viewportEdge(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(maxEdge, Math.max(256, Math.ceil(value / 128) * 128));
}

function fit({ width, height }, bounds) {
  const scale = Math.min(1, bounds.width / width, bounds.height / height, Math.sqrt(maxPixels / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

async function renderThumbnail(nativeImage, record, target) {
  const image = await nativeImage.createThumbnailFromPath(record.filename, target);
  if (image.isEmpty()) return null;
  // Re-render the bounded Quick Look thumbnail at one representation scale to cap Retina dimensions.
  const resized = image.resize(target);
  const jpeg = record.mime === 'image/jpeg';
  const data = jpeg ? resized.toJPEG(86) : resized.toPNG({ scaleFactor: 1 });
  const size = jpeg ? jpegSize(data) : pngSize(data);
  if (!size?.width || !size.height || size.width > target.width || size.height > target.height) return null;
  return { mime: jpeg ? 'image/jpeg' : 'image/png', data };
}

function createImagePreview({ artifacts, nativeImage, platform = process.platform }) {
  // On Windows Electron invokes the shell thumbnail cache on the calling thread.
  const canThumbnail = platform === 'darwin' && typeof nativeImage?.createThumbnailFromPath === 'function';
  const sourceSizes = new Map();

  function originalSize(record) {
    const existing = sourceSizes.get(record.filename);
    sourceSizes.delete(record.filename);
    if (existing && existing.revision === record.revision) {
      sourceSizes.set(record.filename, existing);
      return existing.pending;
    }
    const candidate = { revision: record.revision, pending: sourceSize(record).catch(() => {
      if (sourceSizes.get(record.filename) === candidate) sourceSizes.delete(record.filename);
      return null;
    }) };
    if (record.revision) {
      sourceSizes.set(record.filename, candidate);
      if (sourceSizes.size > 256) sourceSizes.delete(sourceSizes.keys().next().value);
    }
    return candidate.pending;
  }

  async function prepare(args, viewport = {}) {
    const record = await artifacts.acquire(args);
    if (!record.mime.startsWith('image/')) throw new Error('当前附件不是图片。');
    const { name } = record;
    if (!canThumbnail || !supported.has(record.mime)) return { name, url: await artifacts.imageUrl(record) };
    const original = await originalSize(record);
    if (!original || original.width <= 0 || original.height <= 0) return { name, url: await artifacts.imageUrl(record) };
    const target = fit(original, { width: viewportEdge(viewport?.width, 1536), height: viewportEdge(viewport?.height, 1024) });
    if (original.width <= target.width * 1.25 && original.height <= target.height * 1.25) {
      return { name, url: await artifacts.imageUrl(record), ...original };
    }
    const variant = target.width + 'x' + target.height;
    const url = await artifacts.imageUrl(record, variant, () => renderThumbnail(nativeImage, record, target));
    return { name, url, originalUrl: await artifacts.imageUrl(record), ...original };
  }
  return { prepare };
}

module.exports = { createImagePreview };
