'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const digest = (value) => createHash('sha256').update(value).digest('hex');

function queueRecovery(directory, host, threadId) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return null;
  const folder = path.join(directory, digest(JSON.stringify([host, threadId])));
  const filename = (id) => path.join(folder, digest(id) + '.json');
  return {
    async retain(entry) {
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const destination = filename(entry.id);
      const temporary = destination + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, destination);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
    remove: (id) => fs.rm(filename(id), { force: true }),
    async list() {
      let files;
      try {
        files = await fs.readdir(folder, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      const entries = await Promise.all(files.filter((file) => file.isFile() && /^[0-9a-f]{64}\.json$/.test(file.name))
        .map(async (file) => {
          try {
            const entry = JSON.parse(await fs.readFile(path.join(folder, file.name), 'utf8'));
            if (typeof entry?.id === 'string' && file.name === digest(entry.id) + '.json' &&
                typeof entry.clientUserMessageId === 'string' && Array.isArray(entry.input)) return entry;
          } catch {
            // An incomplete or corrupt file is never replayed.
          }
          return null;
        }));
      return entries.filter(Boolean);
    },
  };
}

module.exports = { queueRecovery };
