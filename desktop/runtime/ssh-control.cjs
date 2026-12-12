'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A host alias is only meaningful within one SSH config. Share a socket only
// with the app-owned, authenticated tunnel using the default SSH config.
const masters = new Map();

function tunnelControl(host) {
  const fallback = { args: ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'], ready() {}, close() {} };
  if (process.platform !== 'darwin') return fallback;
  let directory;
  // Unix socket paths are short on macOS. mkdtemp creates a private 0700 directory.
  try { directory = fs.mkdtempSync('/tmp/pocket-ssh-'); }
  catch { return fallback; }
  const socket = path.join(directory, 'master');
  let closed = false;
  return {
    args: ['-o', 'ControlMaster=yes', '-o', 'ControlPersist=no', '-S', socket],
    ready() {
      if (!closed && fs.existsSync(socket)) masters.set(host, socket);
    },
    close() {
      if (closed) return;
      closed = true;
      if (masters.get(host) === socket) masters.delete(host);
      try { fs.unlinkSync(socket); } catch {}
      try { fs.rmdirSync(directory); } catch {}
    },
  };
}

function clientControl(host) {
  const socket = masters.get(host);
  return socket ? ['-o', 'ControlMaster=no', '-S', socket] : [];
}

module.exports = { tunnelControl, clientControl };
