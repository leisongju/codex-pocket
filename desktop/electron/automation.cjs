'use strict';

const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { CronExpressionParser } = require('cron-parser');
const { webhookContext } = require('./automation-input.cjs');

function cronTimes(expression, timezone, after, count = 5) {
  if (typeof expression !== 'string' || expression.trim().split(/\s+/).length !== 5) throw new Error('Cron 需要五个字段：分 时 日 月 周。');
  try {
    formatter(timezone);
    const cursor = CronExpressionParser.parse(expression, { currentDate: new Date(after), tz: timezone });
    return cursor.take(count).map(date => date.getTime());
  } catch { throw new Error('Cron 表达式、时区或日期无效。'); }
}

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
  if (schedule.type === 'interval') return after + schedule.minutes * minuteMs;
  if (schedule.type === 'cron') return cronTimes(schedule.expression, schedule.timezone, after, 1)[0] ?? null;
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

function upcomingOccurrences(input, after) {
  const schedule = normalizeSchedule(input);
  if (schedule.type === 'cron') return cronTimes(schedule.expression, schedule.timezone, after, 3);
  const result = [];
  while (result.length < 3) {
    const next = nextOccurrence(schedule, after);
    if (!Number.isFinite(next)) break;
    result.push(next);
    after = next;
  }
  return result;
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
  if (type === 'interval') {
    if (!Number.isInteger(schedule.minutes) || schedule.minutes < 1 || schedule.minutes > 1440) {
      throw new Error('运行间隔应为 1 至 1440 分钟。');
    }
    return { type, minutes: schedule.minutes };
  }
  if (type === 'cron') {
    const expression = requiredString(schedule.expression, 'Cron', 160);
    const timezone = requiredString(schedule.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone, '时区');
    cronTimes(expression, timezone, Date.now(), 1);
    return { type, expression, timezone };
  }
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
  if (type === 'work-field') {
    const { field } = schedule;
    if (!['status', 'assignee', 'priority'].includes(field)) throw new Error('请选择受支持的任务字段。');
    const value = requiredString(schedule.value, '字段值');
    if (field === 'status' && !['backlog', 'queued', 'claimed', 'running', 'review', 'blocked', 'done', 'failed', 'canceled'].includes(value)) {
      throw new Error('任务状态无效。');
    }
    if (field === 'priority' && !['none', 'low', 'normal', 'high', 'urgent'].includes(value)) throw new Error('任务优先级无效。');
    return { type, workId: requiredString(schedule.workId, '任务'), field, value };
  }
  if (type === 'subtasks-completion') return { type, workId: requiredString(schedule.workId, '父任务') };
  if (type === 'work-due') {
    const offsetMinutes = schedule.offsetMinutes ?? 0;
    if (!Number.isInteger(offsetMinutes) || offsetMinutes < 0 || offsetMinutes > 525600) throw new Error('提前时间应为 0 到 525600 分钟。');
    return { type, workId: requiredString(schedule.workId, '任务'), offsetMinutes };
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
    case 'script': {
      const cwd = requiredString(action.cwd, '远端工作目录', 4096);
      const entry = requiredString(action.entry, 'Python 入口', 4096);
      const python = action.python ? requiredString(action.python, 'Python 解释器', 4096) : undefined;
      const wakeSessionId = action.wakeSessionId ? requiredString(action.wakeSessionId, '唤醒会话', 128) : undefined;
      const args = action.args ?? [];
      if (!path.posix.isAbsolute(cwd) || python && !path.posix.isAbsolute(python) ||
          [cwd, entry, python].some(value => value && /[\r\n]/.test(value)) ||
          entry.startsWith('-') && !/^-m [A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(entry) ||
          !Array.isArray(args) || args.length > 80 || args.some(arg => typeof arg !== 'string' || arg.length > 2000 || arg.includes('\0')) ||
          wakeSessionId && !/^[\w:-]{1,128}$/.test(wakeSessionId)) {
        throw new Error('请检查 Python 入口、参数、会话 ID 和绝对路径。');
      }
      return { type: 'script', hostId: requiredString(action.hostId, '执行环境'), cwd, entry, args,
        ...(python && { python }), ...(wakeSessionId && { wakeSessionId }) };
    }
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
  return activeSchedules(automation).some(schedule => matchesEvent(schedule, event, automation.workspaceId));
}

function activeSchedules(rule) {
  return rule.triggers ? rule.triggers.filter(entry => entry.enabled && !entry.consumed).map(entry => entry.schedule) : [rule.schedule];
}
function matchesEvent(schedule, event, workspaceId) {
  return schedule.type === event.type && (!schedule.status || schedule.status === event.status) &&
    (schedule.type !== 'work-field' || (schedule.field === event.field && schedule.value === event.fieldValue)) &&
    workspaceId === event.workspaceId &&
    (!schedule.workflowId || schedule.workflowId === event.workflowId) &&
    (!schedule.taskId || schedule.taskId === event.taskId) &&
    (!schedule.workId || schedule.workId === event.workId);
}

function publicAutomation({ seenEvents, armedAt, remoteHostAlias, remoteHostId, ...automation }) {
  return automation;
}

function publicRun({ pendingWork, workDispatch, ...run }) {
  return run;
}

function registeredScript(record, hostId) {
  if (!record || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(record.id) ||
      !Number.isSafeInteger(record.revision) || record.revision < 0) throw new Error('远端脚本登记无效。');
  const observer = ['json', 'nnpd', 'systemd', 'process'].includes(record.observer) ? record.observer : undefined;
  const source = typeof record.sourceSessionId === 'string' && /^[\w:-]{1,128}$/.test(record.sourceSessionId) ? {
    sessionId: record.sourceSessionId,
    hostId: typeof record.sourceHostId === 'string' && /^[\w:-]{1,128}$/.test(record.sourceHostId) ? record.sourceHostId : hostId,
    directory: typeof record.sourceDirectory === 'string' && path.isAbsolute(record.sourceDirectory) ? record.sourceDirectory : record.cwd,
    ...(typeof record.sourceMessageId === 'string' && /^[\w:-]{1,128}$/.test(record.sourceMessageId) && { messageId: record.sourceMessageId }),
  } : undefined;
  const heartbeatSeconds = Number.isInteger(record.heartbeatSeconds) && record.heartbeatSeconds >= 5 && record.heartbeatSeconds <= 86400
    ? record.heartbeatSeconds : undefined;
  return {
    id: record.id, name: requiredString(record.name, '脚本名称'), schedule: normalizeSchedule(record.schedule),
    enabled: record.enabled !== false, updatedAt: record.revision, observer, source, heartbeatSeconds,
    description: typeof record.description === 'string' ? record.description.slice(0, 1000) : undefined,
    scriptPath: typeof record.scriptPath === 'string' && path.posix.isAbsolute(record.scriptPath) ? record.scriptPath : undefined,
    pid: observer === 'process' && Number.isSafeInteger(record.pid) ? record.pid : undefined,
    action: normalizeAction({ ...record, type: 'script', hostId }),
  };
}

function scriptRun(raw, rule) {
  if (typeof raw?.id !== 'string' || !/^[\w:-]{1,128}$/.test(raw.id) || !Number.isFinite(raw.startedAt) ||
      !(activeStatuses.has(raw.status) || runStatuses.has(raw.status))) return;
  const { status, startedAt, finishedAt, exitCode, scheduledAt, sessionId, triggerDetail, resultSummary, reportPath, error } = raw;
  const id = rule.observer ? rule.id + ':' + raw.id : raw.id;
  return { id, status, startedAt, python: true, directory: rule.action.cwd,
    trigger: rule.observer ? 'external' : raw.trigger === 'manual' ? 'manual' : 'schedule',
    ...(Number.isFinite(finishedAt) && { finishedAt }), ...(Number.isFinite(scheduledAt) && { scheduledAt }),
    ...(Number.isInteger(exitCode) && { exitCode }),
    ...(typeof sessionId === 'string' && /^[\w:-]{1,128}$/.test(sessionId) && { sessionId }),
    ...(typeof resultSummary === 'string' && { resultSummary: resultSummary.slice(0, 4000) }),
    ...(typeof reportPath === 'string' && path.posix.isAbsolute(reportPath) && reportPath.length <= 4096 && !/[\0\r\n]/.test(reportPath) && { reportPath }),
    ...(typeof triggerDetail === 'string' && { triggerDetail: triggerDetail.slice(0, 200) }),
    ...(typeof error === 'string' && { error: error.slice(0, 1500) }) };
}

function webhookFilter(input) {
  if (!input || typeof input !== 'object') return undefined;
  const fields = Object.fromEntries(['event', 'action', 'jsonPath', 'equals'].flatMap((name) =>
    typeof input[name] === 'string' && input[name].trim() ? [[name, requiredString(input[name], 'Webhook 筛选项')]] : []));
  if (fields.jsonPath && !/^[\w-]+(?:\.[\w-]+){0,7}$/.test(fields.jsonPath)) throw new Error('请输入类似 build.status 的 JSON 字段路径。');
  if (Boolean(fields.jsonPath) !== Boolean(fields.equals)) throw new Error('请同时填写 JSON 路径和值。');
  return Object.keys(fields).length ? fields : undefined;
}

function webhookMatches(filter, delivery) {
  if (!filter) return true;
  if ((filter.event && filter.event !== delivery.event) || (filter.action && filter.action !== delivery.action)) return false;
  if (!filter.jsonPath) return true;
  let value = delivery.payload;
  for (const key of filter.jsonPath.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return false;
    value = value[key];
  }
  return (typeof value === 'string' ? value : JSON.stringify(value)) === filter.equals;
}

function webhookFields(details) {
  const small = value => typeof value === 'string' ? value.trim().slice(0, 200) || undefined : undefined;
  return {
    event: small(details.event || details.payload?.event), action: small(details.action || details.payload?.action),
    idempotencyKey: small(details.key),
  };
}

function createAutomationScheduler({ filename, launch, currentWorkspace = () => undefined, emit = () => {}, now = Date.now,
  remoteScheduler, importRemoteWorkflow = () => {} }) {
  const state = readState(filename);
  state.deliveries ??= [];
  state.deliveryKeys ??= [];
  const deliveryKeys = new Map(state.deliveryKeys);
  const jobs = new Map();
  const active = new Set();
  const workItems = new Map();
  let hiddenWork = new Map();
  const observedWork = new Map(state.workStatuses || []);
  const observedSubtasks = new Map(state.subtaskStatuses || []);
  const remoteBusy = new Set();
  const discovering = new Set();
  let timer;
  let remoteTimer;
  let closed = false;
  let draining = false;

  function load() {
    return structuredClone({ automations: state.automations.map(publicAutomation), runs: state.runs.map(publicRun), deliveries: state.deliveries });
  }

  function persist() {
    state.workStatuses = [...observedWork];
    state.subtaskStatuses = [...observedSubtasks];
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

  function isPaused(rule, at = now()) {
    return Number.isFinite(rule.pauseUntil) && rule.pausedAt <= at && at < rule.pauseUntil;
  }

  async function pauseUntil({ id, workspaceId, projectId, until } = {}) {
    if (closed) throw new Error('自动化已关闭。');
    const at = now();
    if (until !== null && (!Number.isSafeInteger(until) || until <= at || until > at + 366 * dayMs)) {
      throw new Error('请选择一年以内的未来恢复时间。');
    }
    const rules = id ? [get(id)] : state.automations.filter(rule => projectId && rule.workspaceId === workspaceId && rule.projectId === projectId);
    const eligible = rules.filter(rule => !rule.observer && (rule.enabled || (until === null && isPaused(rule, at))));
    if (!eligible.length) throw new Error('没有可暂停的规则。');
    const settled = await Promise.allSettled(eligible.map(async rule => {
      if (rule.runner === 'ssh') await withRemote(rule, () => remoteScheduler.pauseUntil(rule, until));
      if (until === null) {
        if (rule.pauseUntil > at) rule.pauseUntil = at;
      } else {
        if (!isPaused(rule, at)) rule.pausedAt = at;
        rule.pauseUntil = until;
      }
    }));
    publish();
    refresh();
    return { state: load(), failures: settled.flatMap((entry, index) =>
      entry.status === 'rejected' ? [{ name: eligible[index].name, error: entry.reason.message }] : []) };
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
      ...(event?.deliveryId ? { deliveryId: event.deliveryId } : {}),
      ...(automation.action.hostId ? { hostId: automation.action.hostId } : {}),
      ...(automation.action.cwd ? { directory: automation.action.cwd } : {}),
      ...(automation.action.workflowId ? { workflowId: automation.action.workflowId } : {}),
      ...(automation.action.taskId ? { taskId: automation.action.taskId } : {}),
    };
    state.runs.unshift(run);
    state.runs = state.runs.filter((value, index) => index < 500 || activeStatuses.has(value.status));
    const settings = structuredClone(publicAutomation(automation));
    if (automation.action.type === 'work' || (automation.action.type === 'codex' && automation.execution === 'task' && automation.kind !== 'wake')) {
      run.workDispatch = true;
      run.pendingWork = { automation: settings, event };
    }
    jobs.set(run.id, { run, automation: settings, event });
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
        const hiddenTarget = hiddenWork.has(automation.action.workId);
        if (hiddenTarget || (run.trigger !== 'manual' && terminalTarget(automation))) {
          run.status = 'skipped';
          run.finishedAt = now();
          run.error = hiddenTarget ? '关联任务已归档或移入回收站。' : '唤醒前任务已经结束。';
          delete run.pendingWork;
          publish();
          continue;
        }
        active.add(run.automationId);
        if (!run.workDispatch) {
          run.status = 'running';
          run.startedAt = now();
        }
        const current = state.automations.find(({ id }) => id === run.automationId);
        if (current) current.lastRunAt = run.startedAt ?? now();
        publish();
        const report = (result) => {
          if (!closed && activeStatuses.has(run.status) && applyLinks(run, result)) publish();
        };
        const automationChain = [...(event?.automationChain || []), automation.id];
        void Promise.resolve().then(() => closed ? undefined : launch(automation.action, { ...run, automation, event, automationChain, report }))
          .then((result) => {
            if (closed || !activeStatuses.has(run.status)) return;
            if (run.workDispatch && result?.status === 'queued') {
              const changed = applyLinks(run, result);
              if (changed) publish();
            } else finish(run, result || {});
          }, (error) => finish(run, { error: error?.message || String(error) }));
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
    if (closed || !activeStatuses.has(run.status)) return;
    active.delete(run.automationId);
    delete run.pendingWork;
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
    if (rule.serviceMissing) { delete rule.serviceMissing; changed = true; }
    if (rule.action.type === 'script' && snapshot.registration && snapshot.revision > rule.updatedAt) {
      const incoming = registeredScript(snapshot.registration, rule.action.hostId);
      if (rule.id === incoming.id && rule.observer === incoming.observer) {
        Object.assign(rule, incoming, { nextRunAt: incoming.enabled ? nextOccurrence(incoming.schedule, now()) : null });
        changed = true;
      }
    }
    const heartbeatAt = Number.isFinite(snapshot.heartbeatAt) ? snapshot.heartbeatAt : undefined;
    if (rule.action.type === 'script' && heartbeatAt !== rule.heartbeatAt) {
      rule.heartbeatAt = heartbeatAt;
      changed = true;
    }
    if (snapshot.revision !== rule.updatedAt) {
      const error = snapshot.installed === false ? 'SSH 主机上找不到此规则。' : 'SSH 上的规则与桌面配置不同，请重新保存规则。';
      if (rule.remoteError !== error) { rule.remoteError = error; changed = true; }
    } else {
      if (rule.remoteError) { delete rule.remoteError; changed = true; }
      if (rule.enabled && snapshot.consumed && rule.schedule.type === 'once') {
        deactivate(rule);
        changed = true;
      }
      if (rule.enabled && rule.schedule.type !== 'interval' && snapshot.runs?.some((run) => run.trigger === 'schedule' && run.startedAt >= rule.nextRunAt)) {
        const nextRunAt = nextOccurrence(rule.schedule, now());
        if (nextRunAt !== rule.nextRunAt) { rule.nextRunAt = nextRunAt; changed = true; }
      }
      if (rule.enabled && rule.schedule.type === 'interval') {
        const latest = snapshot.runs?.[0];
        const next = latest ? Number.isFinite(latest.finishedAt) ? nextOccurrence(rule.schedule, Math.max(rule.updatedAt, latest.finishedAt)) : null : rule.nextRunAt;
        if (next !== rule.nextRunAt) { rule.nextRunAt = next; changed = true; }
      }
    }
    for (const raw of snapshot.runs || []) {
      const remote = rule.action.type === 'script' ? scriptRun(raw, rule) : raw;
      if (!remote?.id || !Number.isFinite(remote.startedAt)) continue;
      const index = state.runs.findIndex(({ id }) => id === remote.id);
      const next = {
        ...remote, automationId: rule.id, name: rule.name, workspaceId: rule.workspaceId, kind: rule.kind,
        runner: 'ssh', hostId: rule.remoteHostId || rule.action.hostId,
      };
      delete next.calendar;
      delete next.workflow;
      if (remote.workflow && remote.workflow.workspaceId === rule.workspaceId) {
        const { workflowId, taskId, title, directory, hostId, hostAlias } = remote.workflow;
        const tasks = remote.workflow.tasks.map((task) => ({ ...task, workflowRunId: remote.id }));
        next.workflowId = workflowId;
        next.taskId = taskId || undefined;
        next.workflowRunId = remote.id;
        importRemoteWorkflow({
          id: remote.id, runner: 'ssh', workflowId, taskId: taskId || undefined, title, directory, hostId, hostAlias,
          workspaceId: rule.workspaceId, automationId: rule.id, automationChain: [rule.id],
          status: remote.status, startedAt: remote.startedAt, finishedAt: remote.finishedAt, error: remote.error, tasks,
          activity: Object.fromEntries(tasks.filter((task) => task.resultSummary).map((task) =>
            [task.id, [{ type: 'message', text: task.resultSummary, time: task.finishedAt || remote.startedAt }]])),
        });
      }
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
    const pending = state.runs.some((run) => run.runner === 'ssh' && !run.python && activeStatuses.has(run.status));
    const heartbeatPoll = state.automations.reduce((interval, rule) => rule.runner === 'ssh' && rule.enabled && rule.heartbeatSeconds
      ? Math.min(interval, Math.max(15_000, rule.heartbeatSeconds * 500)) : interval, minuteMs);
    remoteTimer = setTimeout(refreshRemote, pending ? 3_000 : heartbeatPoll);
    remoteTimer.unref();
  }

  async function withRemote(rule, action) {
    const batch = Array.isArray(rule) ? rule : [rule];
    if (batch.some(item => remoteBusy.has(item.id))) throw new Error('正在联系远端，请稍后再试。');
    for (const item of batch) remoteBusy.add(item.id);
    try { return await action(); }
    finally {
      for (const item of batch) remoteBusy.delete(item.id);
      armRemote();
    }
  }

  async function refreshRemote(hostIds, scriptsOnly = false) {
    if (closed || !remoteScheduler) return;
    const rules = state.automations.filter((rule) => rule.runner === 'ssh' && !remoteBusy.has(rule.id) &&
      (!hostIds || hostIds.has(rule.remoteHostId)) && (!scriptsOnly || rule.action.type === 'script'));
    const groups = new Map();
    const failures = [];
    for (const rule of rules) {
      const group = rule.action.type === 'script' && remoteScheduler.scriptStatuses
        ? rule.remoteHostAlias || rule.remoteHostId : rule;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(rule);
    }
    await Promise.all([...groups.values()].map(group => withRemote(group, async () => {
      // Bound the reply size and serialize batches of monitors on each host.
      for (let i = 0; i < group.length && !closed; i += 16) {
        const batch = group.slice(i, i + 16);
        let rows;
        try {
          rows = batch[0].action.type === 'script' && remoteScheduler.scriptStatuses
            ? await remoteScheduler.scriptStatuses(batch)
            : [{ snapshot: await remoteScheduler.status(batch[0]) }];
        } catch (error) {
          rows = batch.map(() => ({ error: error.message }));
        }
        if (closed) return;
        let changed = false;
        for (const [index, rule] of batch.entries()) {
          const row = rows[index];
          try {
            if (!row?.snapshot) throw new Error(row?.error || '未收到监控状态。');
            if (remoteSnapshot(rule, row.snapshot)) changed = true;
          } catch (error) {
            if (row?.serviceMissing && rule.observer === 'systemd') {
              if (!rule.serviceMissing) { rule.serviceMissing = true; changed = true; }
              for (const run of state.runs) {
                if (run.automationId !== rule.id || !activeStatuses.has(run.status)) continue;
                run.status = 'interrupted';
                run.resultSummary = '未找到已登记的服务，监控中断，最终执行结果未知。';
                changed = true;
              }
            } else if (rule.serviceMissing) { delete rule.serviceMissing; changed = true; }
            if (error.message !== rule.remoteError) { rule.remoteError = error.message; changed = true; }
            failures.push({ hostId: rule.remoteHostId, error: error.message });
          }
        }
        if (changed) publish();
      }
    })));
    armRemote();
    return failures;
  }

  function attachScript(script, host, workspaceId) {
    const rule = { ...script, kind: 'automation', runner: 'ssh', execution: 'run', workspaceId,
      remoteHostAlias: host.alias, remoteHostId: host.id, createdAt: script.updatedAt,
      nextRunAt: script.enabled ? nextOccurrence(script.schedule, now()) : null };
    state.automations.push(rule);
    return rule;
  }

  async function observeService({ workspaceId, host, service, source }) {
    const observer = service?.pid === undefined ? 'systemd' : 'process';
    const registered = state.automations.find(rule => rule.observer === observer && rule.remoteHostId === host.id &&
      (observer === 'systemd' ? rule.action.entry === service?.unit : rule.pid === service.pid && rule.action.entry === service.scriptPath));
    if (registered && registered.workspaceId !== workspaceId) throw new Error('此服务已经登记在其他工作区。');
    const snapshot = await remoteScheduler.observeService(host.id, service, registered?.id, registered?.source || source, workspaceId);
    if (closed) return load();
    const script = registeredScript(snapshot.registration, host.id);
    const existing = state.automations.find(rule => rule.id === script.id);
    if (existing && (existing.workspaceId !== workspaceId || existing.remoteHostId !== host.id || existing.observer !== observer)) {
      throw new Error('此服务已经登记在其他工作区。');
    }
    const rule = existing || attachScript(script, host, workspaceId);
    const changed = remoteSnapshot(rule, snapshot);
    if (!existing || changed) publish();
    armRemote();
    return load();
  }

  async function syncScripts({ workspaceId, hosts, refresh = false }) {
    if (closed || !remoteScheduler?.listScripts) return load();
    let changed = false;
    const failures = await Promise.all(hosts.filter(host => !discovering.has(host.id)).map(async host => {
      discovering.add(host.id);
      try {
        const records = await remoteScheduler.listScripts(host.id);
        if (closed) return;
        for (const record of records || []) {
          if (record?.workspaceId && record.workspaceId !== workspaceId) continue;
          let script;
          try { script = registeredScript(record, host.id); } catch { continue; }
          if (state.automations.some(rule => rule.id === script.id)) continue;
          attachScript(script, host, workspaceId);
          changed = true;
        }
      } catch (error) {
        return { hostId: host.id, error: error.message };
      } finally { discovering.delete(host.id); }
    }));
    if (changed && !closed) publish();
    const statusFailures = changed || refresh ? await refreshRemote(new Set(hosts.map(host => host.id)), true) : [];
    return { ...load(), scriptSyncErrors: [...failures.filter(Boolean), ...(statusFailures || [])] };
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

  function nextGroupTime(rule) {
    rule.nextRunAt = rule.enabled ? Math.min(...rule.triggers.filter(t => t.enabled && !t.consumed && Number.isFinite(t.nextAt)).map(t => t.nextAt)) : null;
    if (!Number.isFinite(rule.nextRunAt)) rule.nextRunAt = null;
  }

  function prepareTrigger(rule, entry, after) {
    const schedule = entry.schedule;
    if (schedule.type === 'work-due') {
      const temp = { workspaceId: rule.workspaceId, schedule, armedAt: rule.armedAt };
      updateDue(temp);
      return temp.nextRunAt ?? null;
    }
    return schedule.type === 'once' ? schedule.at : nextOccurrence(schedule, after);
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
      if (automation.triggers) {
        const due = automation.triggers.filter(t => t.enabled && !t.consumed && Number.isFinite(t.nextAt) && t.nextAt <= at);
        const runnable = due.filter(t => !isPaused(automation, t.nextAt));
        const runAt = Math.min(...runnable.map(t => t.nextAt));
        for (const trigger of due) {
          if (['once','work-due'].includes(trigger.schedule.type)) { trigger.consumed = true; trigger.nextAt = null; }
          else trigger.nextAt = nextOccurrence(trigger.schedule, at);
        }
        if (runnable.length) {
          const dateTrigger = runnable.find(t => t.schedule.type === 'work-due');
          const source = dateTrigger && workItems.get(dateTrigger.schedule.workId);
          queue(automation, source ? 'work-due' : 'schedule', runAt, source && workEvent(source, 'work-due', runAt));
        }
        nextGroupTime(automation);
        changed = true;
        continue;
      }
      const isDueDate = automation.schedule.type === 'work-due';
      if (automation.schedule.type === 'once' || isDueDate) deactivate(automation);
      else automation.nextRunAt = nextOccurrence(automation.schedule, at);
      // Coalesce elapsed intervals while the desktop was closed or asleep.
      const source = isDueDate && workItems.get(automation.schedule.workId);
      if (!isPaused(automation, scheduledAt)) queue(automation, isDueDate ? 'work-due' : 'schedule', scheduledAt, source ? workEvent(source, 'work-due', scheduledAt) : undefined);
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
        if (isPaused(automation) || isPaused(automation, event.time)) { changed = true; continue; }
        queue(automation, event.type, event.time ?? now(), event);
        changed = true;
        if (!(automation.repeatEvents ?? automation.kind !== 'wake')) {
          if (automation.triggers) {
            for (const t of automation.triggers) if (t.enabled && matchesEvent(t.schedule, event, automation.workspaceId)) t.consumed = true;
            nextGroupTime(automation);
          } else { deactivate(automation); break; }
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
    hiddenWork = new Map([...(snapshot?.archived || []), ...(snapshot?.trash || [])].map((item) => [item.id, item]));
    workItems.clear();
    const events = [];
    let changed = false;
    for (const item of list) {
      if (!item?.id) continue;
      workItems.set(item.id, item);
      const status = normalizeWorkStatus(item.status);
      const last = observedWork.get(item.id);
      const fields = { status, priority: item.priority || 'normal', assignee: item.assignee?.id || 'none' };
      const previous = typeof last === 'string' ? last : last?.status;
      if (previous === status && JSON.stringify(last?.fields) === JSON.stringify(fields)) continue;
      const revision = (last?.revision ?? 0) + 1;
      observedWork.set(item.id, { status, revision, fields });
      changed = true;
      const time = Number.isFinite(item.updatedAt) ? item.updatedAt : now();
      if (previous !== status && workStatuses.has(status)) {
        events.push({ ...workEvent(item, 'work-item-completion', time), key: 'work:' + item.id + ':' + status + ':' + revision });
      }
      if (last?.fields) for (const [field, fieldValue] of Object.entries(fields)) {
        if (last.fields[field] !== fieldValue) events.push({ ...workEvent(item, 'work-field', time), field, fieldValue,
          key: 'work-field:' + item.id + ':' + field + ':' + revision });
      }
    }
    if (observeSubtasks([...list, ...hiddenWork.values()], events)) changed = true;
    for (const rule of state.automations) {
      if (!rule.enabled) continue;
      if (rule.triggers) {
        for (const entry of rule.triggers) if (entry.enabled && !entry.consumed && entry.schedule.type === 'work-due') {
          const next = prepareTrigger(rule, entry, now());
          if (next !== entry.nextAt) { entry.nextAt = next; changed = true; }
        }
        nextGroupTime(rule);
      } else if (rule.schedule.type === 'work-due' && updateDue(rule)) changed = true;
    }
    const updatedRuns = reconcileWorkRuns(list);
    if (applyEvents(events) || changed || updatedRuns) publish();
    startJobs();
    refresh();
  }

  function workEvent(item, type, time) {
    return { type, workId: item.id, status: normalizeWorkStatus(item.status), time,
      sessionId: item.sessionId, sourceRunId: item.runId, sourceTitle: item.title,
      workspaceId: item.workspaceId || 'personal', originAutomationId: item.automationId, automationChain: item.automationChain };
  }

  function updateDue(rule) {
    const item = workItems.get(rule.schedule.workId);
    const next = !item || (item.workspaceId || 'personal') !== rule.workspaceId ||
      ['done', 'canceled'].includes(normalizeWorkStatus(item.status)) || !Number.isFinite(item.dueAt)
      ? null : Math.max(rule.armedAt, item.dueAt - rule.schedule.offsetMinutes * minuteMs);
    if (next === rule.nextRunAt) return false;
    rule.nextRunAt = next;
    return true;
  }

  function observeSubtasks(items, events) {
    const parentIds = new Set(state.automations.filter(rule => rule.enabled).flatMap(activeSchedules)
      .filter(schedule => schedule.type === 'subtasks-completion').map(schedule => schedule.workId));
    if (!parentIds.size) return false;
    const children = new Map();
    for (const item of items) {
      if (!item.parentId) continue;
      const siblings = children.get(item.parentId) || [];
      siblings.push(item);
      children.set(item.parentId, siblings);
    }
    let changed = false;
    for (const id of parentIds) {
      const parent = workItems.get(id);
      if (!parent) continue;
      const stack = [...(children.get(id) || [])];
      const visited = new Set([id]);
      let closed = Boolean(stack.length);
      let source = parent;
      while (stack.length && closed) {
        const child = stack.pop();
        if (child.trashedAt || visited.has(child.id) || child.workspaceId !== parent.workspaceId || !['done', 'canceled'].includes(normalizeWorkStatus(child.status))) {
          closed = false;
          break;
        }
        visited.add(child.id);
        if (child.updatedAt > (source.updatedAt || 0)) source = child;
        for (const descendant of children.get(child.id) || []) stack.push(descendant);
      }
      const last = observedSubtasks.get(id);
      if (last?.closed === closed) continue;
      const revision = (last?.revision || 0) + 1;
      observedSubtasks.set(id, { closed, revision });
      changed = true;
      if (closed && last) events.push({ ...workEvent(source, 'subtasks-completion', now()), workId: id, sourceTitle: parent.title,
        key: 'subtasks:' + id + ':' + revision });
    }
    return changed;
  }

  function reconcileWorkRuns(items) {
    const linked = new Map(items.filter((item) => item.automationRunId).map((item) => [item.automationRunId, item]));
    let changed = false;
    for (const run of [...state.runs].reverse()) {
      if (!run.workDispatch || !activeStatuses.has(run.status)) continue;
      const item = linked.get(run.id);
      if (!item) {
        if (run.pendingWork && !active.has(run.automationId) && !jobs.has(run.id)) {
          jobs.set(run.id, { run, ...run.pendingWork });
        } else if (!run.pendingWork && run.workId) {
          active.delete(run.automationId);
          const previous = workItems.get(run.workId);
          const withdrawn = previous?.status === 'queued' && !previous.dispatchRequestedAt;
          run.status = withdrawn ? 'skipped' : 'interrupted';
          run.finishedAt = now();
          run.error = withdrawn ? '任务的等待派发已撤回。' : '关联任务已移除或改由另一条运行接管。';
          changed = true;
        }
        continue;
      }
      active.add(run.automationId);
      jobs.delete(run.id);
      if (run.pendingWork) { delete run.pendingWork; changed = true; }
      if (applyLinks(run, { workId: item.id, hostId: item.sessionHostId || item.hostId,
        sessionId: item.sessionId, directory: item.directory, workflowRunId: item.workflowRunId })) changed = true;
      if (item.startedAt && run.startedAt !== item.startedAt) { run.startedAt = item.startedAt; changed = true; }
      const status = { review: 'succeeded', done: 'succeeded', failed: 'failed', canceled: 'canceled',
        running: 'running' }[item.status] || (item.status === 'queued' && item.dispatchRequestedAt ? 'queued' : 'skipped');
      if (run.status !== status) { run.status = status; changed = true; }
      if (!activeStatuses.has(status)) {
        active.delete(run.automationId);
        run.finishedAt = item.updatedAt || now();
        run.error = item.error || (status === 'skipped' ? '任务的等待派发已撤回。' : undefined);
        changed = true;
      }
    }
    return changed;
  }

  function save(input, source) {
    if (closed) throw new Error('自动化已关闭。');
    if (!input || typeof input !== 'object') throw new Error('请填写自动化配置。');
    const id = input.id ? requiredString(input.id, '自动化 ID') : randomUUID();
    const existing = state.automations.find((value) => value.id === id);
    if (existing?.observer) throw new Error('这条规则由现有后台程序运行。');
    const kind = input.kind === 'wake' ? 'wake' : 'automation';
    const schedule = normalizeSchedule(input.schedule);
    const action = normalizeAction(input.action, kind);
    if (action.type === 'script' && (input.runner !== 'ssh' || input.execution === 'task' || kind === 'wake')) {
      throw new Error('Python 脚本由 SSH 主机直接执行。');
    }
    if (input.triggers !== undefined && (!Array.isArray(input.triggers) || !input.triggers.length || input.triggers.length > 30)) throw new Error('每条规则支持 1 至 30 个触发器。');
    const triggers = input.triggers?.map(entry => ({ schedule: normalizeSchedule(entry.schedule), enabled: entry.enabled !== false }));
    if (triggers && new Set(triggers.map(t => JSON.stringify(t.schedule))).size !== triggers.length) throw new Error('请移除重复触发条件。');
    if (triggers && input.runner === 'ssh') throw new Error('组合触发器在桌面调度。');
    const hasWebhook = (triggers || [{schedule}]).some(t => t.schedule.type === 'webhook');

    const enabled = input.enabled !== false;
    const at = now();
    const workspaceId = input.workspaceId || existing?.workspaceId || 'personal';
    const rearmed = !existing || existing.workspaceId !== workspaceId || JSON.stringify(existing.schedule) !== JSON.stringify(schedule) ||
      (!existing.enabled && enabled) || existing.kind !== kind;
    const automation = {
      id, kind, name: requiredString(input.name, '自动化名称'), enabled, schedule, action,
      workspaceId: requiredString(workspaceId, '工作区'),
      execution: input.execution === 'task' ? 'task' : 'run',
      ...(typeof input.repeatEvents === 'boolean' ? { repeatEvents: input.repeatEvents } : {}),
      ...(input.runner === 'ssh' ? { runner: 'ssh' } : {}),
      ...optional(input, ['projectId', 'agentId', 'squadId', 'description']),
      createdAt: existing?.createdAt ?? at, updatedAt: at,
      ...(existing?.pauseUntil && { pauseUntil: existing.pauseUntil, pausedAt: existing.pausedAt }),
      ...(action.type === 'script' && (existing?.source || source) && { source: existing?.source || source }),
      ...(existing?.heartbeatSeconds && { heartbeatSeconds: existing.heartbeatSeconds, heartbeatAt: existing.heartbeatAt }),
      ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
      armedAt: rearmed ? at : existing.armedAt,
      nextRunAt: !enabled ? null : rearmed ? schedule.type === 'once' ? schedule.at : nextOccurrence(schedule, at) : existing.nextRunAt,
      seenEvents: rearmed ? [] : existing.seenEvents || [],
      ...(hasWebhook && input.publicWebhook ? { publicWebhook: true } : {}),
      ...(hasWebhook ? { webhookToken: existing?.webhookToken || randomBytes(32).toString('base64url') } : {}),
      ...(hasWebhook && input.webhookFilter ? { webhookFilter: webhookFilter(input.webhookFilter) } : {}),
    };
    if (triggers) {
      automation.triggers = triggers.map(entry => {
        const old = existing?.triggers?.find(t => JSON.stringify(t.schedule) === JSON.stringify(entry.schedule));
        if (old && existing.enabled && old.enabled === entry.enabled) return { ...old };
        return { ...entry, nextAt: entry.enabled ? prepareTrigger(automation, entry, at) : null };
      });
      nextGroupTime(automation);
    } else if (enabled && schedule.type === 'work-due') updateDue(automation);
    if (rearmed) {
      automation.seenEvents = workspaceEvents(currentWorkspace()).filter((event) => matches(automation, event)).map(({ key }) => key);
    }
    if (terminalTarget(automation)) deactivate(automation);
    if (existing?.runner === 'ssh' && (automation.runner !== 'ssh' || action.type !== existing.action.type ||
        action.hostId !== existing.action.hostId || action.workflowId !== existing.action.workflowId)) {
      throw new Error('请先移除原 SSH 规则，再用另一执行环境创建规则。');
    }
    if (automation.runner === 'ssh') {
      if (!remoteScheduler) throw new Error('此版本无法安装 SSH 常驻调度。');
      if (existing?.runner !== 'ssh' && state.runs.some((run) => run.automationId === id && activeStatuses.has(run.status))) {
        throw new Error('请等待当前的桌面运行结束，再迁移到 SSH 调度。');
      }
      const pauseOnly = !enabled && existing?.runner === 'ssh' && existing.remoteHostAlias &&
        JSON.stringify(action) === JSON.stringify(existing.action) && JSON.stringify(schedule) === JSON.stringify(existing.schedule) &&
        typeof remoteScheduler.pause === 'function';
      const destination = pauseOnly ? { host: existing.remoteHostAlias, hostId: existing.remoteHostId }
        : remoteScheduler.target(automation);
      if (existing?.remoteHostAlias && existing.remoteHostAlias !== destination.host) {
        throw new Error('工作流的 SSH 主机已变更，请先移除远端规则再重新创建。');
      }
      automation.remoteHostAlias = destination.host;
      automation.remoteHostId = destination.hostId || action.hostId;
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
          const snapshot = await (pauseOnly ? remoteScheduler.pause(automation) : remoteScheduler.save(automation));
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
    if (activeSchedules(automation).some(s => s.type === 'subtasks-completion')) observeSubtasks([...workItems.values(), ...hiddenWork.values()], []);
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
    if (isPaused(automation)) throw new Error('规则已暂停到指定时间。');
    if (automation.observer) throw new Error('此规则只读取已有后台进程的状态。');
    if (automation.runner === 'ssh') return withRemote(automation, async () => {
      if (automation.remoteError) throw new Error('请先确认 SSH 规则已保存且主机可连接。');
      const runId = randomUUID();
      const run = {
        id: runId, automationId: id, workspaceId: automation.workspaceId, kind: automation.kind, name: automation.name,
        trigger: 'manual', scheduledAt: now(), status: 'queued', runner: 'ssh', hostId: automation.remoteHostId || automation.action.hostId,
        directory: automation.action.cwd, ...(automation.action.type === 'script' && { python: true }),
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

  function recordDelivery(delivery) {
    state.deliveries.unshift(delivery);
    state.deliveries = state.deliveries.slice(0, 120);
    publish();
  }

  function deliver(automation, details, replayOf, disabled = false) {
    const delivery = {
      id: randomUUID(), automationId: automation.id, workspaceId: automation.workspaceId, receivedAt: now(),
      ...webhookFields(details),
      ...(replayOf ? { replayOf } : {}),
    };
    const key = !disabled && delivery.idempotencyKey && JSON.stringify([automation.id, details.key.trim()]);
    const original = key && deliveryKeys.get(key);
    if (original) {
      delivery.status = 'duplicate';
      delivery.originalDeliveryId = original.id;
      delivery.runId = original.runId;
      delivery.reason = '已接收相同的幂等键。';
      recordDelivery(delivery);
      return { status: delivery.status, deliveryId: delivery.id, runId: delivery.runId };
    }
    if (details.payload !== undefined) delivery.payload = details.payload;
    if (disabled || (!replayOf && !webhookMatches(automation.webhookFilter, delivery))) {
      delivery.status = 'ignored';
      delivery.reason = disabled ? '自动化已暂停。' : '事件或载荷未符合筛选条件。';
    } else {
      delivery.status = 'accepted';
      const run = queue(automation, 'webhook', delivery.receivedAt, {
        deliveryId: delivery.id, webhookPayload: delivery.payload,
        sourceTitle: [delivery.event, delivery.action].filter(Boolean).join(' · ') || undefined,
      });
      delivery.runId = run.id;
    }
    if (key) {
      deliveryKeys.set(key, { id: delivery.id, runId: delivery.runId });
      while (deliveryKeys.size > 2500) deliveryKeys.delete(deliveryKeys.keys().next().value);
      state.deliveryKeys = [...deliveryKeys];
    }
    recordDelivery(delivery);
    startJobs();
    return { status: delivery.status, deliveryId: delivery.id, runId: delivery.runId };
  }

  function previewWebhook(id, payload, overrides = {}) {
    const automation = get(id);
    if (!(automation.triggers || [{ schedule: automation.schedule }]).some(t => t.schedule.type === 'webhook')) {
      throw new Error('此规则没有 Webhook 触发器。');
    }
    if (!payload || typeof payload !== 'object') throw new Error('请输入 JSON 对象或数组。');
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 65_536) throw new Error('回调数据上限为 64 KiB。');
    const details = { ...webhookFields({ ...overrides, payload }), payload };
    const enabled = automation.enabled && activeSchedules(automation).some(s => s.type === 'webhook') && !isPaused(automation);
    const matches = webhookMatches(automation.webhookFilter, details);
    const prompt = [automation.action.prompt, webhookContext(payload)].filter(Boolean).join('\n\n');
    return { enabled, matches, prompt };
  }

  function triggerWebhook(id, token, details = {}) {
    if (closed) throw new Error('自动化已关闭。');
    const automation = state.automations.find((value) => value.id === id && (value.triggers || [{schedule: value.schedule}]).some(t => t.schedule.type === 'webhook'));
    const secret = automation?.webhookToken;
    const expected = secret && (details.external
      ? 'sha256=' + createHmac('sha256', secret).update(details.rawBody || Buffer.alloc(0)).digest('hex') : secret);
    const received = details.external ? details.signature : token;
    if (typeof received !== 'string' || !expected || Buffer.byteLength(received) !== Buffer.byteLength(expected) ||
        !timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
      throw Object.assign(new Error('Webhook 无效。'), { code: 'UNAUTHORIZED' });
    }
    if (details.external && !automation.publicWebhook) throw Object.assign(new Error('未开启外部 Webhook。'), { code: 'UNAUTHORIZED' });
    if (!automation.enabled || isPaused(automation) || !activeSchedules(automation).some(s => s.type === 'webhook')) {
      deliver(automation, details, undefined, true);
      throw Object.assign(new Error('自动化已暂停。'), { code: 'DISABLED' });
    }
    return deliver(automation, details);
  }

  function replayWebhook(deliveryId) {
    if (closed) throw new Error('自动化已关闭。');
    const original = state.deliveries.find(({ id }) => id === deliveryId);
    if (!original || original.status !== 'accepted') throw new Error('只能重放已接收的投递。');
    const rule = get(original.automationId);
    if (!rule.enabled || isPaused(rule) || !activeSchedules(rule).some(s => s.type === 'webhook')) throw new Error('请先启用对应的 Webhook 规则。');
    return deliver(rule, original, original.id);
  }

  function interrupt(message) {
    let changed = false;
    for (const run of state.runs) {
      if (run.runner === 'ssh' || run.workDispatch || !activeStatuses.has(run.status)) continue;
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
  return { load, observeWork, observeWorkspace, refresh, refreshRemote, syncScripts, observeService, remove, runNow, save, shutdown, triggerWebhook, replayWebhook, previewWebhook, pauseUntil };
}

module.exports = { cronTimes, createAutomationScheduler, nextOccurrence, normalizeSchedule, upcomingOccurrences };
