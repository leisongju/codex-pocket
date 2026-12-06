'use strict';

const path = require('node:path');

const types = new Map([
  ['.md', 'text/markdown'], ['.markdown', 'text/markdown'],
  ['.html', 'text/html'], ['.htm', 'text/html'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'], ['.ico', 'image/x-icon'],
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.flac', 'audio/flac'],
  ['.aac', 'audio/aac'], ['.oga', 'audio/ogg'], ['.ogg', 'audio/ogg'], ['.m4a', 'audio/mp4'],
  ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.webm', 'video/webm'], ['.ogv', 'video/ogg'], ['.mov', 'video/quicktime'],
  ...['.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.py', '.js', '.jsx', '.ts', '.tsx',
    '.css', '.xml', '.svg', '.yml', '.yaml', '.toml', '.ini', '.sh', '.swift', '.m', '.mm',
    '.rs', '.go', '.java', '.c', '.cpp', '.h', '.sql', '.rtf', '.diff', '.patch'].map((suffix) => [suffix, 'text/plain']),
]);

function artifactType(reference) {
  return typeof reference === 'string' ? types.get(path.posix.extname(reference).toLowerCase()) : undefined;
}

module.exports = { artifactType };
