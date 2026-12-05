'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runSshScript } = require('../runtime/codex-transport.cjs');

const runnerSource = fs.readFileSync(path.join(__dirname, 'remote-scheduler.py'), 'utf8');
const script = 'exec python3 -c "$1" "$2" "$3" "$4" "$1"';
const week = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const timedTypes = new Set(['hourly', 'daily', 'weekly', 'once']);

function calendarFor(schedule) {
  if (schedule.type === 'once') {
    return new Date(Math.floor(schedule.at / 1000) * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  }
  const zone = schedule.timezone;
  if (!/^[a-zA-Z0-9_+/-]+$/.test(zone)) throw new Error('SSH 定时要求有效的 IANA 时区。');
  if (schedule.type === 'hourly') return '*-*-* *:' + String(schedule.minute).padStart(2, '0') + ':00 ' + zone;
  const weekdays = schedule.type === 'weekly' ? schedule.days.map((day) => week[day]).join(',') + ' ' : '';
  return weekdays + '*-*-* ' + schedule.time + ':00 ' + zone;
}

function createRemoteScheduler({ resolveHost, runSsh = runSshScript }) {
  function target(rule) {
    if (rule.action.type !== 'codex' || !timedTypes.has(rule.schedule.type) || rule.execution === 'task' ||
        rule.agentId || rule.projectId) {
      throw new Error('SSH 常驻调度仅支持定时直接运行 Codex，执行结果保存在远端会话。');
    }
    const host = resolveHost(rule.action.hostId);
    if (!host?.alias) throw new Error('请选择可连接的 Linux SSH 执行环境。');
    const cwd = rule.action.cwd || host.cwd;
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('请填写远端绝对执行目录。');
    if (Buffer.byteLength(rule.action.prompt, 'utf8') > 24_000) throw new Error('SSH 调度的 Codex 指令最多 24 KB。');
    return { host: rule.remoteHostAlias || host.alias, cwd };
  }

  async function request(rule, operation, data = {}) {
    const { host } = target(rule);
    const key = createHash('sha256').update(rule.id).digest('hex').slice(0, 32);
    try {
      const stdout = await runSsh(host, script, [runnerSource, operation, key, JSON.stringify(data)]);
      return JSON.parse(stdout.trim().split(/\r?\n/).at(-1) || '{}');
    } catch (error) {
      const detail = typeof error.stderr === 'string' ? error.stderr.trim().split(/\r?\n/).at(-1) : '';
      throw new Error(detail?.slice(0, 800) || 'SSH 调度未能确认，请检查主机连接和远端运行环境。');
    }
  }

  return {
    target,
    save(rule) {
      const { cwd } = target(rule);
      return request(rule, 'put', {
        enabled: rule.enabled, calendar: calendarFor(rule.schedule), once: rule.schedule.type === 'once',
        cwd, prompt: rule.action.prompt, sessionId: rule.action.sessionId, model: rule.action.model,
        revision: rule.updatedAt,
      });
    },
    async status(rule) { return request(rule, 'status'); },
    async run(rule, runId) { return request(rule, 'manual', { runId }); },
    async remove(rule) { return request(rule, 'remove'); },
  };
}

module.exports = { createRemoteScheduler, calendarFor };
