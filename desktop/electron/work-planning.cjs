'use strict';

const { randomUUID } = require('node:crypto');

const maxTasks = 12;
const keyFormat = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const priorityNames = ['none', 'low', 'normal', 'high', 'urgent'];
const string = { type: 'string' };
const taskFields = {
  id: string, title: string, description: string, acceptance: string,
  dependencies: { type: 'array', items: string },
  agentId: { type: ['string', 'null'] },
  workerRole: { type: ['string', 'null'] },
  reviewRequired: { type: 'boolean' },
  priority: { type: 'string', enum: priorityNames },
};

const planSchema = {
  type: 'object',
  properties: {
    title: string, summary: string,
    tasks: {
      type: 'array',
      items: { type: 'object', properties: taskFields, required: Object.keys(taskFields), additionalProperties: false },
    },
  },
  required: ['title', 'summary', 'tasks'],
  additionalProperties: false,
};

const workerResultSchema = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['completed', 'blocked'] },
    summary: string,
    checks: { type: 'array', items: { type: 'object', properties: {
      criterion: string, evidence: string, passed: { type: 'boolean' },
    }, required: ['criterion', 'evidence', 'passed'], additionalProperties: false } },
    deliverables: { type: 'array', description: '本次实际产出或核验的文件，使用当前执行环境的绝对路径或相对工作目录的路径。没有文件时填写空数组。',
      items: { type: 'object', properties: { path: string, label: { type: ['string', 'null'] } },
        required: ['path', 'label'], additionalProperties: false } },
  },
  required: ['outcome', 'summary', 'checks', 'deliverables'],
  additionalProperties: false,
};

function parseWorkerResult(output) {
  try {
    const value = JSON.parse(output);
    if (!['completed', 'blocked'].includes(value?.outcome) || typeof value.summary !== 'string' || !value.summary.trim() || !Array.isArray(value.checks) ||
        value.checks.length > 40 || value.checks.some((check) => typeof check?.criterion !== 'string' ||
          !check.criterion.trim() || typeof check.evidence !== 'string' || typeof check.passed !== 'boolean' ||
          (check.passed && !check.evidence.trim()))) return;
    const deliverables = [];
    if (Array.isArray(value.deliverables)) {
      for (const entry of value.deliverables.slice(0, 60)) {
        const file = typeof entry?.path === 'string' && entry.path.trim();
        if (!file || file.length > 3000 || /[\u0000-\u001f\u007f]/.test(entry.path) ||
            file.startsWith('#') || /^(?:~(?:[^/\\]*)[/\\]|[/\\]{2})/.test(file) ||
            /^[^/\\\s@]+@[^/\\\s:]+:/.test(file) ||
            (/^[a-z][a-z\d+.-]*:/i.test(file) && !/^[a-z]:[/\\]/i.test(file)) ||
            /(?:^|[/\\])\.{1,2}$|[/\\]$/.test(file)) continue;
        const label = typeof entry.label === 'string' ? entry.label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 250) : '';
        deliverables.push({ path: file, label: label || undefined });
      }
    }
    return { outcome: value.outcome, summary: value.summary, checks: value.checks, deliverables };
  } catch { /* Old runtimes can return ordinary text. */ }
}

function planText(value, bound, label, required = true) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > bound || /\0|<!-- codex-pocket-task-details -->/.test(text) || required && !text) {
    throw new Error(label + '缺失或超出长度限制。');
  }
  return text;
}

function labelText(value, label) {
  const text = planText(value, 180, label);
  if (/[\r\n]/.test(text)) throw new Error(label + '必须是一行。');
  return text;
}

function parseWorkPlan(output, assignees, plannerId) {
  let plan;
  if (typeof output === 'string') {
    if (Buffer.byteLength(output) > 512 * 1024) throw new Error('Codex 未返回可用的任务计划。');
    const text = output.trim();
    const fenced = /^\x60\x60\x60(?:json)?\s+([\s\S]*?)\s+\x60\x60\x60$/i.exec(text);
    try { plan = JSON.parse(fenced?.[1] || text); }
    catch { throw new Error('Codex 返回的任务计划不是有效的 JSON。'); }
  } else plan = output;
  if (!Array.isArray(plan?.tasks) || !plan.tasks.length || plan.tasks.length > maxTasks) {
    throw new Error('任务计划必须包含 1 至 12 个任务。');
  }
  const allowed = new Map(assignees.map((entry) => [entry.id, entry]));
  const definitions = new Map();
  for (const item of plan.tasks) {
    if (typeof item?.id !== 'string' || !keyFormat.test(item.id) || definitions.has(item.id) ||
        !Array.isArray(item.dependencies) || item.dependencies.length >= maxTasks ||
        item.dependencies.some((key) => typeof key !== 'string' || !keyFormat.test(key))) {
      throw new Error('Codex 任务计划包含重复标识或无效的依赖。');
    }
    const targetId = item.agentId === plannerId ? undefined : item.agentId ?? undefined;
    if (targetId !== undefined && !allowed.has(targetId)) throw new Error('任务计划指定了当前环境中不可用的 Agent。');
    const target = allowed.get(targetId);
    const squadId = target?.kind === 'squad' ? target.squadId : undefined;
    const agentId = squadId ? undefined : targetId;
    const role = !targetId && planText(item.workerRole, 120, '执行角色名称', false);
    if (role && /[\r\n]/.test(role)) throw new Error('执行角色名称必须是一行。');
    if (item.reviewRequired !== undefined && typeof item.reviewRequired !== 'boolean') throw new Error('人工审核标志无效。');
    definitions.set(item.id, {
      title: labelText(item.title, '任务名称'), description: planText(item.description, 20000, '任务说明'),
      acceptance: planText(item.acceptance, 6000, '验收要求', false),
      priority: priorityNames.includes(item.priority) ? item.priority : 'normal',
      agentId, squadId, workerRole: targetId ? undefined : role || '执行 Agent',
      reviewRequired: item.reviewRequired === true, dependencies: [...new Set(item.dependencies)],
    });
  }
  const ordered = [];
  const active = new Set();
  const visited = new Set();
  function visit(id) {
    if (active.has(id)) throw new Error('任务计划包含循环依赖。');
    if (visited.has(id)) return;
    const task = definitions.get(id);
    if (!task) throw new Error('任务计划引用了未定义的前置任务。');
    active.add(id);
    for (const dependency of task.dependencies) visit(dependency);
    active.delete(id);
    visited.add(id);
    ordered.push({ id, ...task });
  }
  for (const id of definitions.keys()) visit(id);
  return { title: labelText(plan.title, '计划名称'), summary: planText(plan.summary, 12000, '计划摘要', false), tasks: ordered };
}

function plannedDrafts(plan, fields, metadata) {
  const ids = new Map(plan.tasks.map(({ id }) => [id, randomUUID()]));
  return plan.tasks.map(({ id, agentId, squadId, workerRole, reviewRequired, dependencies, title, description, acceptance, priority }, index) => ({
    ...fields, id: ids.get(id), title, description, acceptance, priority,
    assignee: squadId ? { kind: 'squad', id: squadId } : agentId ? { kind: 'agent', id: agentId } : undefined,
    workerRole, reviewRequired,
    dependencies: dependencies.map((key) => ids.get(key)),
    planRequest: { ...metadata, separateWorkers: true, title: plan.title, summary: plan.summary, index, count: plan.tasks.length },
  }));
}

module.exports = { maxTasks, planSchema, parseWorkPlan, plannedDrafts, workerResultSchema, parseWorkerResult };
