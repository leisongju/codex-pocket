'use strict';

function createWorkDispatcher({ work, launchWork, dispatchBlock = () => undefined }) {
  const active = new Set();
  let scheduled = false;
  let closed = false;
  const priority = { urgent: 4, high: 3, normal: 2, low: 1, none: 0 };
  const deferred = new Set(['POCKET_SESSION_BUSY', 'POCKET_OFFLINE_BEFORE_SUBMISSION', 'POCKET_DIRECTORY_BUSY', 'POCKET_WORK_CHANGED']);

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
      .sort((a, b) => (priority[b.priority] ?? priority.normal) - (priority[a.priority] ?? priority.normal) ||
        a.dispatchRequestedAt - b.dispatchRequestedAt);
    for (const candidate of candidates) {
      const item = work.get(candidate.id);
      if (!pending(item) || active.has(item.id)) continue;
      active.add(item.id);
      try {
        const reason = dispatchBlock(item);
        if (reason) {
          active.delete(item.id);
          if (item.queueReason !== reason) work.save({ id: item.id, queueReason: reason }, true);
          continue;
        }
        // If Codex previously reported an external active turn, retry on the next periodic check.
        if (Date.now() < (item.retryAfter || 0)) {
          active.delete(item.id);
          continue;
        }
        const run = launchWork(item.id);
        void Promise.resolve(run.completion).then(
          (result) => { if (!deferred.has(result?.code)) fail(item, result?.error || 'Codex 未确认任务开始。'); },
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

  const timer = setInterval(schedule, 4_000);
  timer.unref();

  function schedule() {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(drain);
  }

  return {
    schedule,
    shutdown() { closed = true; clearInterval(timer); },
  };
}

module.exports = { createWorkDispatcher };
