'use strict';

const path = require('node:path');

const types = new Map([
  ['.md', 'text/markdown'], ['.markdown', 'text/markdown'],
  ['.html', 'text/html'], ['.htm', 'text/html'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'],
  ...['.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.py', '.js', '.jsx', '.ts', '.tsx',
    '.css', '.xml', '.svg', '.yml', '.yaml', '.toml', '.ini', '.sh', '.swift', '.m', '.mm',
    '.rs', '.go', '.java', '.c', '.cpp', '.h', '.sql'].map((suffix) => [suffix, 'text/plain']),
]);

function artifactType(reference) {
  return typeof reference === 'string' ? types.get(path.posix.extname(reference).toLowerCase()) : undefined;
}

module.exports = { artifactType };
