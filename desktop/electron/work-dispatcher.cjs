'use strict';

function createWorkDispatcher({ work, launchWork }) {
  const active = new Set();
  let scheduled = false;
  let closed = false;

  function pending(item) {
    return item?.status === 'queued' &&
      Number.isSafeInteger(item.dispatchRequestedAt) && item.dispatchRequestedAt > 0;
  }

  function fail(item, reason) {
    if (closed) return;
    const current = work.get(item.id);
    if (!pending(current) || current.dispatchRequestedAt !== item.dispatchRequestedAt) return;
    try {
      work.failDispatch(item.id, item.dispatchRequestedAt, reason);
    } catch (error) {
      console.warn('Could not record the work dispatch failure:', error.message);
    }
  }

  function drain() {
    scheduled = false;
    if (closed) return;
    const candidates = work.load().items.filter(pending)
      .sort((a, b) => a.dispatchRequestedAt - b.dispatchRequestedAt);
    for (const candidate of candidates) {
      const item = work.get(candidate.id);
      if (!pending(item) || active.has(item.id)) continue;
      active.add(item.id);
      try {
        const run = launchWork(item.id);
        void Promise.resolve(run.completion).then(
          (result) => fail(item, result?.error || 'Codex 未确认任务开始。'),
          (error) => fail(item, error),
        ).finally(() => {
          active.delete(item.id);
          if (work.get(item.id)?.dispatchRequestedAt !== item.dispatchRequestedAt) schedule();
        });
      } catch (error) {
        active.delete(item.id);
        fail(item, error);
      }
    }
  }

  function schedule() {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(drain);
  }

  return {
    schedule,
    shutdown() { closed = true; },
  };
}

module.exports = { createWorkDispatcher };
