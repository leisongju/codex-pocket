'use strict';

const { performance } = require('node:perf_hooks');

const turnEnded = () => new Error('发起看板操作的会话已结束。');

function requestQueue(interval, concurrency) {
  const waiting = new Set();
  let active = 0;
  let nextStart = 0;
  let timer;

  function drain() {
    clearTimeout(timer);
    timer = undefined;
    if (!waiting.size || active >= concurrency) return;
    const now = performance.now();
    if (now < nextStart) {
      timer = setTimeout(drain, Math.ceil(nextStart - now));
      return;
    }
    const job = waiting.values().next().value;
    waiting.delete(job);
    active++;
    nextStart = now + interval;
    void Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
      active--;
      drain();
    });
    if (waiting.size && active < concurrency) timer = setTimeout(drain, interval);
  }

  return {
    add(owner, run) {
      return new Promise((resolve, reject) => {
        waiting.add({ owner, run, resolve, reject });
        drain();
      });
    },
    cancel(owner) {
      for (const job of waiting) {
        if (owner && job.owner !== owner) continue;
        waiting.delete(job);
        job.reject(turnEnded());
      }
      drain();
    },
  };
}

function createBoardQueues() {
  // Start at most eight board operations per second. Reports have a separate
  // queue and one writer so an investigation cannot delay or overwrite a receipt.
  const board = requestQueue(125, 4);
  const reports = requestQueue(125, 1);
  return {
    add: (owner, report, run) => (report ? reports : board).add(owner, run),
    cancel(owner) {
      board.cancel(owner);
      reports.cancel(owner);
    },
  };
}

module.exports = { createBoardQueues, turnEnded };
