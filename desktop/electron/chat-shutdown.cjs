'use strict';

// A conversation can still be connecting when Quit arrives. Leave the backend
// and MCP available until submission is acknowledged, never for a whole turn.
function createChatShutdown({ activeRuns, drainMcp, quit, timeoutMs = 8_000 }) {
  let pending = 0;
  let draining = false;
  let ready = false;

  async function submit(send) {
    if (draining) throw new Error('Pocket 正在退出，消息保留在草稿中。');
    pending++;
    try { return await send(); }
    finally { pending--; }
  }

  function waitForSubmissions() {
    const starting = () => pending || activeRuns().some(run => !run.turnId);
    if (!starting()) return;
    const deadline = Date.now() + timeoutMs;
    return new Promise(resolve => {
      const timer = setInterval(() => {
        if (Date.now() < deadline && starting()) return;
        clearInterval(timer);
        // Allow the renderer to process the receipt and persist the draft change.
        setTimeout(resolve, 120);
      }, 80);
    });
  }

  function beforeQuit(event) {
    if (ready) return true;
    if (draining) { event.preventDefault(); return false; }
    draining = true;
    const waiting = waitForSubmissions();
    const drain = waiting ? waiting.then(drainMcp) : drainMcp();
    if (!drain) { ready = true; return true; }
    event.preventDefault();
    const finish = () => { ready = true; quit(); };
    void drain.then(finish, finish);
    return false;
  }

  return { submit, beforeQuit };
}

module.exports = { createChatShutdown };
