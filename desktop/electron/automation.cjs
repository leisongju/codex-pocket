'use strict';

const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
const workflowStatuses = new Set(['succeeded', 'failed', 'canceled', 'interrupted']);
const taskStatuses = new Set(['completed', 'failed', 'cancelled', 'blocked']);
const workStatuses = new Set(['done', 'failed', 'canceled']);
const activeStatuses = new Set(['queued', 'running']);
const runStatuses = new Set(['succeeded', 'failed', 'interrupted', 'skipped', 'canceled']);
const formatters = new Map();

function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }));
  }
  return formatters.get(timeZone);
}

function localParts(timestamp, timeZone) {
  return Object.fromEntries(formatter(timeZone).formatToParts(timestamp)
    .filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, Number(value)]));
}

function wallTime({ year, month, day, hour = 0, minute = 0, second = 0 }) {
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function fromWallTime(target, timeZone) {
  const options = new Set();
  for (const hours of [-30, -6, 0, 6, 30]) {
    const sample = target + hours * hourMs;
    options.add(target - (wallTime(localParts(sample, timeZone)) - sample));
  }
  const local = [...options].map((time) => ({ time, wall: wallTime(localParts(time, timeZone)) }));
  // Choose the first instant on a repeated local clock time. A spring gap moves forward by its offset.
  return local.filter(({ wall }) => wall >= target).sort((a, b) => a.wall - b.wall || a.time - b.time)[0]?.time;
}

function nextOccurrence(schedule, after) {
  if (schedule.type === 'once') return schedule.at > after ? schedule.at : null;
  if (schedule.type === 'hourly') {
    const start = (Math.floor(after / minuteMs) + 1) * minuteMs;
    for (let index = 0; index < 180; index++) {
      const time = start + index * minuteMs;
      if (localParts(time, schedule.timezone).minute === schedule.minute) return time;
    }
    return null;
  }
  if (!['daily', 'weekly'].includes(schedule.type)) return null;
  const { year, month, day } = localParts(after, schedule.timezone);
  const calendar = wallTime({ year, month, day });
  const [hour, minute] = schedule.time.split(':').map(Number);
  for (let offset = 0; offset <= 14; offset++) {
    const date = calendar + offset * dayMs;
    if (schedule.type === 'weekly' && !schedule.days.includes(new Date(date).getUTCDay())) continue;
    const due = fromWallTime(date + hour * hourMs + minute * minuteMs, schedule.timezone);
    if (due > after) return due;
  }
  return null;
}

function requiredString(value, name, limit = 200) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > limit) {
    throw new Error(name + '无效。');
  }
  return value.trim();
}

function normalizeWorkStatus(status) {
  if (status === 'canceled' || status === 'cancelled') return 'canceled';
  if (['done', 'completed', 'succeeded', 'closed'].includes(status)) return 'done';
  return status;
}

function normalizeSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object') throw new Error('请选择触发方式。');
  const { type } = schedule;
  if (type === 'manual' || type === 'webhook') return { type };
  if (type === 'once') {
    if (!Number.isSafeInteger(schedule.at) || schedule.at < 0 || schedule.at > 8_640_000_000_000_000) {
      throw new Error('请选择有效的唤醒时间。');
    }
    return { type, at: schedule.at };
  }
  if (type === 'work-item-completion') {
    const status = normalizeWorkStatus(schedule.status || 'done');
    if (!workStatuses.has(status)) throw new Error('请选择有效的任务完成状态。');
    return { type, workId: requiredString(schedule.workId, '任务'), status };
  }
  if (type === 'workflow-completion' || type === 'task-completion') {
    const task = type === 'task-completion';
    const status = schedule.status || (task ? 'completed' : 'succeeded');
    if (!(task ? taskStatuses : workflowStatuses).has(status)) throw new Error('请选择有效的完成状态。');
    return {
      type, workflowId: requiredString(schedule.workflowId, '工作流'), status,
      ...(task ? { taskId: requiredString(schedule.taskId, '工作流任务') } : {}),
    };
  }
  if (!['hourly', 'daily', 'weekly'].includes(type)) throw new Error('请选择有效的触发方式。');
  const timezone = schedule.timezone || new Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { formatter(timezone); } catch { throw new Error('请选择有效的 IANA 时区。'); }
  if (type === 'hourly') {
    const minute = schedule.minute ?? 0;
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error('分钟必须在 0 到 59 之间。');
    return { type, timezone, minute };
  }
  if (typeof schedule.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) {
    throw new Error('请选择有效的时间。');
  }
  if (type === 'daily') return { type, timezone, time: schedule.time };
  if (!Array.isArray(schedule.days) || !schedule.days.length ||
      schedule.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error('选择至少一个重复日期。');
  }
  return { type, timezone, time: schedule.time, days: [...new Set(schedule.days)].sort((a, b) => a - b) };
}

function optional(input, fields) {
  return Object.fromEntries(fields.filter((key) => typeof input[key] === 'string' && input[key].trim())
    .map((key) => [key, requiredString(input[key], '工作内容', key === 'cwd' ? 4096 : 200)]));
}

function normalizeAction(action, kind) {
  if (!action || typeof action !== 'object') throw new Error('请选择执行方式。');
  switch (action.type) {
    case 'workflow':
      return { type: 'workflow', workflowId: requiredString(action.workflowId, '工作流'), ...optional(action, ['taskId']) };
    case 'work':
      return {
        type: 'work', workId: requiredString(action.workId, '任务'),
        ...(action.prompt != null && String(action.prompt).trim() ?
          { prompt: requiredString(action.prompt, '唤醒指令', 100_000) } : {}),
      };
    case 'codex': {
      const session = optional(action, ['sessionId', 'cwd', 'model', 'effort', 'projectId', 'title']);
      if (kind === 'wake' && !session.sessionId) throw new Error('请选择要唤醒的 Codex 会话。');
      return {
        type: 'codex', hostId: requiredString(action.hostId, '执行环境'),
        prompt: requiredString(action.prompt, 'Codex 指令', 100_000), ...session,
        ...(action.createWork === true ? { createWork: true } : {}),
      };
    }
    default: throw new Error('请选择有效的执行方式。');
  }
}

function readState(filename) {
  try {
    const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!Array.isArray(data.automations) || !Array.isArray(data.runs)) throw new Error('自动化存储格式无效。');
    return data;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { automations: [], runs: [], workStatuses: [] };
  }
}

function writeState(filename, state) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function workspaceEvents(workspace) {
  const events = [];
  const owners = new Map((workspace?.workflows || []).map((workflow) => [workflow.id, workflow]));
  for (const run of workspace?.runs || []) {
    const workflow = owners.get(run.workflowId);
    const group = { workflowId: run.workflowId, workspaceId: run.workspaceId || workflow?.workspaceId || 'personal',
      sourceRunId: run.id, sourceTitle: run.title || workflow?.name,
      originAutomationId: run.automationId, automationChain: run.automationChain };
    if (workflowStatuses.has(run.status)) {
      events.push({ ...group, type: 'workflow-completion', status: run.status,
        key: 'workflow:' + run.id + ':' + run.status, time: run.finishedAt });
    }
    for (const task of run.tasks || []) {
      if (!taskStatuses.has(task.status)) continue;
      const attempt = task.workflowRunId;
      if (attempt ? attempt !== run.id || !task.finishedAt : !task.runId) continue;
      events.push({ ...group, type: 'task-completion', taskId: task.id, status: task.status,
        key: 'task:' + run.workflowId + ':' + task.id + ':' + (attempt || task.runId) + ':' + task.status,
        sourceTitle: task.title,
        time: task.finishedAt || run.activity?.[task.id]?.at(-1)?.time || run.finishedAt,
        sessionId: task.sessionId });
    }
  }
  return events.reverse();
}

function matches(automation, event) {
  const { schedule } = automation;
  return schedule.type === event.type && schedule.status === event.status &&
    automation.workspaceId === event.workspaceId &&
    (!schedule.workflowId || schedule.workflowId === event.workflowId) &&
    (!schedule.taskId || schedule.taskId === event.taskId) &&
    (!schedule.workId || schedule.workId === event.workId);
}

function publicAutomation({ seenEvents, armedAt, remoteHostAlias, ...automation }) {
  return automation;
}

function createAutomationScheduler({ filename, launch, currentWorkspace = () => undefined, emit = () => {}, now = Date.now, remoteScheduler }) {
  const state = readState(filename);
  const jobs = new Map();
  const active = new Set();
  const workItems = new Map();
  const observedWork = new Map(state.workStatuses || []);
  const remoteBusy = new Set();
  let timer;
  let remoteTimer;
  let closed = false;
  let draining = false;

  function load() {
    return structuredClone({ automations: state.automations.map(publicAutomation), runs: state.runs });
  }

  function persist() {
    state.workStatuses = [...observedWork];
    writeState(filename, state);
  }

  function publish() {
    persist();
    emit(load());
  }

  function get(id) {
    const automation = state.automations.find((value) => value.id === id);
    if (!automation) throw new Error('找不到此自动化。');
    return automation;
  }

  function queue(automation, trigger, time, event) {
    const run = {
      id: randomUUID(), automationId: automation.id, workspaceId: automation.workspaceId,
      name: automation.name, kind: automation.kind,
      trigger, scheduledAt: time, status: 'queued',
      ...(automation.action.sessionId ? { sessionId: automation.action.sessionId } : {}),
      ...(automation.action.workId ? { workId: automation.action.workId } : {}),
      ...(event?.sourceRunId ? { sourceRunId: event.sourceRunId } : {}),
      ...(event?.workflowId ? { sourceWorkflowId: event.workflowId } : {}),
      ...(event?.taskId ? { sourceTaskId: event.taskId } : {}),
      ...(event?.workId ? { sourceWorkId: event.workId } : {}),
      ...(event?.status ? { triggerStatus: event.status } : {}),
      ...(event?.sourceTitle ? { triggerDetail: event.sourceTitle } : {}),
      ...(automation.action.hostId ? { hostId: automation.action.hostId } : {}),
      ...(automation.action.cwd ? { directory: automation.action.cwd } : {}),
      ...(automation.action.workflowId ? { workflowId: automation.action.workflowId } : {}),
    };
    state.runs.unshift(run);
    state.runs = state.runs.filter((value, index) => index < 500 || activeStatuses.has(value.status));
    jobs.set(run.id, { run, automation: structuredClone(publicAutomation(automation)), event });
    return run;
  }

  function startJobs() {
    if (draining || closed) return;
    draining = true;
    queueMicrotask(() => {
      draining = false;
      if (closed) return;
      for (const [id, job] of jobs) {
        const { run, automation, event } = job;
        if (active.has(run.automationId)) continue;
        jobs.delete(id);
        if (run.trigger !== 'manual' && terminalTarget(automation)) {
          run.status = 'skipped';
          run.finishedAt = now();
          run.error = '唤醒前任务已经结束。';
          publish();
          continue;
        }
        active.add(run.automationId);
        run.status = 'running';
        run.startedAt = now();
        const current = state.automations.find(({ id }) => id === run.automationId);
        if (current) current.lastRunAt = run.startedAt;
        publish();
        const report = (result) => {
          if (!closed && run.status === 'running' && applyLinks(run, result)) publish();
        };
        const automationChain = [...(event?.automationChain || []), automation.id];
        void Promise.resolve().then(() => launch(automation.action, { ...run, automation, event, automationChain, report }))
          .then((result) => finish(run, result || {}), (error) => finish(run, { error: error?.message || String(error) }));
      }
    });
  }

  function applyLinks(run, result) {
    let changed = false;
    for (const key of ['sessionId', 'workflowRunId', 'workId', 'hostId', 'directory']) {
      if (typeof result?.[key] !== 'string' || !result[key] || run[key] === result[key]) continue;
      run[key] = result[key];
      changed = true;
    }
    return changed;
  }

  function finish(run, result) {
    if (closed || run.status !== 'running') return;
    active.delete(run.automationId);
    run.status = result.status !== 'succeeded' && runStatuses.has(result.status) ? result.status
      : result.error ? 'failed' : 'succeeded';
    run.finishedAt = now();
    if (result.error) run.error = String(result.error);
    applyLinks(run, result);
    publish();
    startJobs();
  }

  function terminalTarget(automation) {
    if (automation.kind !== 'wake' || automation.action.type !== 'work') return false;
    return ['done', 'canceled'].includes(normalizeWorkStatus(workItems.get(automation.action.workId)?.status));
  }

  function deactivate(automation) {
    automation.enabled = false;
    automation.nextRunAt = null;
  }

  function remoteSnapshot(rule, snapshot) {
    let changed = false;
    if (snapshot.revision !== rule.updatedAt) {
      const error = 'SSH 上的规则与桌面配置不同，请重新保存规则。';
      if (rule.remoteError !== error) { rule.remoteError = error; changed = true; }
    } else {
      if (rule.remoteError) { delete rule.remoteError; changed = true; }
      if (rule.enabled && snapshot.consumed && rule.schedule.type === 'once') {
        deactivate(rule);
        changed = true;
      }
      if (rule.enabled && snapshot.runs?.some((run) => run.trigger === 'schedule' && run.startedAt >= rule.nextRunAt)) {
        const nextRunAt = nextOccurrence(rule.schedule, now());
        if (nextRunAt !== rule.nextRunAt) { rule.nextRunAt = nextRunAt; changed = true; }
      }
    }
    for (const remote of snapshot.runs || []) {
      if (!remote?.id || !Number.isFinite(remote.startedAt)) continue;
      const index = state.runs.findIndex(({ id }) => id === remote.id);
      const next = {
        ...remote, automationId: rule.id, name: rule.name, workspaceId: rule.workspaceId, kind: rule.kind,
        runner: 'ssh', hostId: rule.action.hostId,
      };
      delete next.calendar;
      if (index < 0) { state.runs.push(next); changed = true; }
      else if (JSON.stringify(state.runs[index]) !== JSON.stringify(next)) {
        state.runs[index] = next;
        changed = true;
      }
      if (next.startedAt > (rule.lastRunAt || 0)) { rule.lastRunAt = next.startedAt; changed = true; }
    }
    for (const run of state.runs) {
      if (run.runner !== 'ssh' || run.automationId !== rule.id || run.status !== 'queued' ||
          snapshot.pendingId === run.id || now() - run.scheduledAt < 5 * minuteMs) continue;
      run.status = 'interrupted';
      run.finishedAt = now();
      run.error = '远端没有报告此请求的启动状态。';
      changed = true;
    }
    if (changed) {
      state.runs.sort((left, right) => (right.startedAt || right.scheduledAt || 0) - (left.startedAt || left.scheduledAt || 0));
      state.runs = state.runs.filter((run, index) => index < 500 || activeStatuses.has(run.status));
    }
    return changed;
  }

  function armRemote() {
    clearTimeout(remoteTimer);
    if (closed || !remoteScheduler || !state.automations.some((rule) => rule.runner === 'ssh')) return;
    const pending = state.runs.some((run) => run.runner === 'ssh' && activeStatuses.has(run.status));
    remoteTimer = setTimeout(refreshRemote, pending ? 3_000 : minuteMs);
    remoteTimer.unref();
  }

  async function withRemote(rule, action) {
    if (remoteBusy.has(rule.id)) throw new Error('正在联系远端，请稍后再试。');
    remoteBusy.add(rule.id);
    try { return await action(); }
    finally { remoteBusy.delete(rule.id); armRemote(); }
  }

  async function refreshRemote() {
    if (closed || !remoteScheduler) return;
    const rules = state.automations.filter((rule) => rule.runner === 'ssh' && !remoteBusy.has(rule.id));
    await Promise.all(rules.map((rule) => withRemote(rule, async () => {
      try {
        const snapshot = await remoteScheduler.status(rule);
        if (!closed && remoteSnapshot(rule, snapshot)) publish();
      } catch (error) {
        if (!closed && error.message !== rule.remoteError) { rule.remoteError = error.message; publish(); }
      }
    })));
    armRemote();
  }

  function armTimer() {
    clearTimeout(timer);
    if (closed) return;
    const due = state.automations.map(({ enabled, nextRunAt, runner }) => enabled && runner !== 'ssh' ? nextRunAt : null)
      .filter(Number.isFinite).reduce((earliest, time) => Math.min(earliest, time), Infinity);
    if (!Number.isFinite(due)) return;
    // A bounded sleep re-evaluates after local clock changes, even without an OS resume event.
    const delay = Math.min(hourMs, Math.max(0, due - now()));
    timer = setTimeout(refresh, delay);
    timer.unref();
  }

  function refresh() {
    if (closed) return;
    const at = now();
    let changed = false;
    for (const automation of state.automations) {
      if (!automation.enabled || automation.runner === 'ssh' || !Number.isFinite(automation.nextRunAt) || automation.nextRunAt > at) continue;
      if (terminalTarget(automation)) {
        deactivate(automation);
        changed = true;
        continue;
      }
      const scheduledAt = automation.nextRunAt;
      if (automation.schedule.type === 'once') deactivate(automation);
      else automation.nextRunAt = nextOccurrence(automation.schedule, at);
      // Coalesce elapsed intervals while the desktop was closed or asleep.
      queue(automation, 'schedule', scheduledAt);
      changed = true;
    }
    if (changed) publish();
    startJobs();
    armTimer();
  }

  function applyEvents(events) {
    let changed = false;
    for (const automation of state.automations) {
      if (!automation.enabled || automation.runner === 'ssh') continue;
      if (terminalTarget(automation)) {
        deactivate(automation);
        changed = true;
        continue;
      }
      const seen = new Set(automation.seenEvents || []);
      for (const event of events) {
        if (!matches(automation, event) || seen.has(event.key) || event.originAutomationId === automation.id ||
            event.automationChain?.includes(automation.id) ||
            (Number.isFinite(event.time) && event.time < automation.armedAt)) continue;
        seen.add(event.key);
        queue(automation, event.type, event.time ?? now(), event);
        changed = true;
        if (automation.kind === 'wake') {
          deactivate(automation);
          break;
        }
      }
      automation.seenEvents = [...seen].slice(-1500);
    }
    return changed;
  }

  function observeWorkspace(workspace = currentWorkspace()) {
    if (closed) return;
    if (applyEvents(workspaceEvents(workspace))) publish();
    startJobs();
    armTimer();
  }

  function observeWork(snapshot) {
    if (closed) return;
    const list = Array.isArray(snapshot) ? snapshot : snapshot?.items || [];
    workItems.clear();
    const events = [];
    let changed = false;
    for (const item of list) {
      if (!item?.id) continue;
      workItems.set(item.id, item);
      const status = normalizeWorkStatus(item.status);
      const last = observedWork.get(item.id);
      if ((typeof last === 'string' ? last : last?.status) === status) continue;
      const revision = (last?.revision ?? 0) + 1;
      observedWork.set(item.id, { status, revision });
      changed = true;
      if (!workStatuses.has(status)) continue;
      const time = Number.isFinite(item.updatedAt) ? item.updatedAt : now();
      events.push({ type: 'work-item-completion', workId: item.id, status, time, sessionId: item.sessionId,
        sourceRunId: item.runId, sourceTitle: item.title,
        workspaceId: item.workspaceId || 'personal', key: 'work:' + item.id + ':' + status + ':' + revision,
        originAutomationId: item.automationId, automationChain: item.automationChain });
    }
    if (applyEvents(events) || changed) publish();
    startJobs();
    armTimer();
  }

  function save(input) {
    if (closed) throw new Error('自动化已关闭。');
    if (!input || typeof input !== 'object') throw new Error('请填写自动化配置。');
    const id = input.id ? requiredString(input.id, '自动化 ID') : randomUUID();
    const existing = state.automations.find((value) => value.id === id);
    const kind = input.kind === 'wake' ? 'wake' : 'automation';
    const schedule = normalizeSchedule(input.schedule);
    const action = normalizeAction(input.action, kind);
    const enabled = input.enabled !== false;
    const at = now();
    const workspaceId = input.workspaceId || existing?.workspaceId || 'personal';
    const rearmed = !existing || existing.workspaceId !== workspaceId || JSON.stringify(existing.schedule) !== JSON.stringify(schedule) ||
      (!existing.enabled && enabled) || existing.kind !== kind;
    const automation = {
      id, kind, name: requiredString(input.name, '自动化名称'), enabled, schedule, action,
      workspaceId: requiredString(workspaceId, '工作区'),
      execution: input.execution === 'task' ? 'task' : 'run',
      ...(input.runner === 'ssh' ? { runner: 'ssh' } : {}),
      ...optional(input, ['projectId', 'agentId', 'description']),
      createdAt: existing?.createdAt ?? at, updatedAt: at,
      ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
      armedAt: rearmed ? at : existing.armedAt,
      nextRunAt: !enabled ? null : rearmed ? schedule.type === 'once' ? schedule.at : nextOccurrence(schedule, at) : existing.nextRunAt,
      seenEvents: rearmed ? [] : existing.seenEvents || [],
      ...(schedule.type === 'webhook' ? { webhookToken: existing?.webhookToken || randomBytes(32).toString('base64url') } : {}),
    };
    if (rearmed) {
      automation.seenEvents = workspaceEvents(currentWorkspace()).filter((event) => matches(automation, event)).map(({ key }) => key);
    }
    if (terminalTarget(automation)) deactivate(automation);
    if (existing?.runner === 'ssh' && (automation.runner !== 'ssh' || action.hostId !== existing.action.hostId)) {
      throw new Error('请先移除原 SSH 规则，再用另一执行环境创建规则。');
    }
    if (automation.runner === 'ssh') {
      if (!remoteScheduler) throw new Error('此版本无法安装 SSH 常驻调度。');
      if (existing?.runner !== 'ssh' && state.runs.some((run) => run.automationId === id && activeStatuses.has(run.status))) {
        throw new Error('请等待当前的桌面运行结束，再迁移到 SSH 调度。');
      }
      const destination = remoteScheduler.target({ ...automation, remoteHostAlias: existing?.remoteHostAlias });
      automation.remoteHostAlias = destination.host;
      if (enabled && schedule.type === 'once' && schedule.at <= at &&
          (existing?.schedule.type !== 'once' || existing.schedule.at !== schedule.at)) {
        throw new Error('请为 SSH 单次规则选择将来的执行时间。');
      }
      return withRemote(automation, async () => {
        automation.remoteError = '正在确认 SSH 主机上的规则。';
        if (existing) state.automations.splice(state.automations.indexOf(existing), 1, automation);
        else state.automations.push(automation);
        publish();
        try {
          const snapshot = await remoteScheduler.save(automation);
          remoteSnapshot(automation, snapshot);
        } catch (error) {
          automation.remoteError = error.message;
          publish();
          throw error;
        }
        publish();
        return load();
      });
    }
    if (existing) state.automations.splice(state.automations.indexOf(existing), 1, automation);
    else state.automations.push(automation);
    publish();
    refresh();
    return load();
  }

  function remove(id) {
    const automation = get(id);
    if (automation.runner === 'ssh') return withRemote(automation, async () => {
      const snapshot = await remoteScheduler.remove(automation);
      remoteSnapshot(automation, snapshot);
      return removeLocal(id);
    });
    return removeLocal(id);
  }

  function removeLocal(id) {
    state.automations = state.automations.filter((value) => value.id !== id);
    for (const [runId, { run }] of jobs) {
      if (run.automationId !== id) continue;
      jobs.delete(runId);
      run.status = 'interrupted';
      run.finishedAt = now();
      run.error = '等待运行时删除了自动化。';
    }
    publish();
    armTimer();
    return load();
  }

  function runNow(id) {
    if (closed) throw new Error('自动化已关闭。');
    const automation = get(id);
    if (automation.runner === 'ssh') return withRemote(automation, async () => {
      if (automation.remoteError) throw new Error('请先确认 SSH 规则已保存且主机可连接。');
      const runId = randomUUID();
      const run = {
        id: runId, automationId: id, workspaceId: automation.workspaceId, kind: automation.kind, name: automation.name,
        trigger: 'manual', scheduledAt: now(), status: 'queued', runner: 'ssh', hostId: automation.action.hostId,
        directory: automation.action.cwd,
      };
      state.runs.unshift(run);
      publish();
      try { await remoteScheduler.run(automation, runId); }
      catch (error) {
        run.status = 'interrupted';
        run.finishedAt = now();
        run.error = error.message;
        publish();
        throw error;
      }
      return { runId };
    });
    const run = queue(automation, 'manual', now());
    publish();
    startJobs();
    return { runId: run.id };
  }

  function triggerWebhook(id, token) {
    if (closed) throw new Error('自动化已关闭。');
    const automation = state.automations.find((value) => value.id === id && value.schedule.type === 'webhook');
    const secret = automation?.webhookToken;
    if (typeof token !== 'string' || !secret || Buffer.byteLength(token) !== Buffer.byteLength(secret) ||
        !timingSafeEqual(Buffer.from(token), Buffer.from(secret))) {
      throw Object.assign(new Error('Webhook 无效。'), { code: 'UNAUTHORIZED' });
    }
    if (!automation.enabled) throw Object.assign(new Error('自动化已暂停。'), { code: 'DISABLED' });
    const run = queue(automation, 'webhook', now());
    publish();
    startJobs();
    return { runId: run.id };
  }

  function interrupt(message) {
    let changed = false;
    for (const run of state.runs) {
      if (run.runner === 'ssh' || !activeStatuses.has(run.status)) continue;
      run.status = 'interrupted';
      run.finishedAt = now();
      run.error = message;
      changed = true;
    }
    if (changed) persist();
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearTimeout(remoteTimer);
    jobs.clear();
    interrupt('应用已退出，自动化运行已中断。');
  }

  interrupt('应用重启时发现未完成的运行。');
  armTimer();
  armRemote();
  return { load, observeWork, observeWorkspace, refresh, refreshRemote, remove, runNow, save, shutdown, triggerWebhook };
}

module.exports = { createAutomationScheduler, nextOccurrence, normalizeSchedule };
