'use strict';

const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { Readable } = require('node:stream');

// Only the markup needs to make the round trip through the renderer's HTML
// sanitizer. Keep long Base64 runs in the cached file and stream their original
// bytes in place when serving the sandbox. No decoding or new image files.
const blockSize = 32 * 1024;
const maxMarkup = 16 * 1024 * 1024;
const alphabet = /^[a-z0-9+/=\r\n]+$/i;

function createReportHtml() {
  const sources = new Map();

  async function read(handle, filename, stat) {
    const revision = randomUUID();
    const chunks = [];
    const ranges = [];
    let offset = 0;
    let size = 0;
    let inImage = false;
    let tail = '';
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: blockSize });
    for await (const bytes of stream) {
      const ascii = bytes.toString('latin1');
      let part = bytes;
      if (inImage && alphabet.test(ascii)) {
        part = Buffer.from('PocketImage' + revision + ':' + ranges.length + ':');
        ranges.push({ offset, length: bytes.length });
      } else {
        // The data URL header itself can straddle a read boundary.
        inImage = /data:image\/(?:png|jpeg|webp|gif|bmp|avif|x-icon);base64,[a-z0-9+/=\r\n]*$/i.test(tail + ascii);
      }
      tail = ascii.slice(-32);
      offset += bytes.length;
      size += part.length;
      if (size > maxMarkup) throw new Error('HTML 正文过大，请用浏览器打开原文件。');
      chunks.push(part);
    }
    const text = Buffer.concat(chunks, size).toString('utf8');
    if (!ranges.length) return { text };
    sources.set(revision, { filename, stat, ranges });
    if (sources.size > 128) sources.delete(sources.keys().next().value);
    return { text, revision };
  }

  function body(markup, revision) {
    if (!revision) return () => markup;
    const source = sources.get(revision);
    if (!source) throw new Error('报告缓存已变更，请刷新报告。');
    return () => Readable.toWeb(Readable.from(restore(markup, revision, source)));
  }

  async function* restore(markup, revision, { filename, stat, ranges }) {
    const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await file.stat();
      if (current.ino !== stat.ino || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) {
        throw new Error('报告已变更，请刷新报告。');
      }
      let cursor = 0;
      for (const match of markup.matchAll(new RegExp('PocketImage' + revision + ':(\\d+):', 'g'))) {
        if (match.index > cursor) yield Buffer.from(markup.slice(cursor, match.index));
        const { offset, length } = ranges[Number(match[1])];
        const part = Buffer.alloc(length);
        const { bytesRead } = await file.read(part, 0, length, offset);
        if (bytesRead !== length || !alphabet.test(part.toString('latin1'))) throw new Error('报告图片已变更。');
        yield part;
        cursor = match.index + match[0].length;
      }
      yield Buffer.from(markup.slice(cursor));
    } finally { await file.close(); }
  }

  return { read, body };
}

module.exports = { createReportHtml };
