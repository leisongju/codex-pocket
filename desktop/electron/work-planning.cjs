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

function parseWorkPlan(output, assignees) {
  if (typeof output !== 'string' || Buffer.byteLength(output) > 512 * 1024) throw new Error('Codex 未返回可用的任务计划。');
  const text = output.trim();
  const fenced = /^\x60\x60\x60(?:json)?\s+([\s\S]*?)\s+\x60\x60\x60$/i.exec(text);
  let plan;
  try { plan = JSON.parse(fenced?.[1] || text); }
  catch { throw new Error('Codex 返回的任务计划不是有效的 JSON。'); }
  if (!Array.isArray(plan?.tasks) || !plan.tasks.length || plan.tasks.length > maxTasks) {
    throw new Error('任务计划必须包含 1 至 12 个任务。');
  }
  const allowed = new Set(assignees.map(({ id }) => id));
  const definitions = new Map();
  for (const item of plan.tasks) {
    if (typeof item?.id !== 'string' || !keyFormat.test(item.id) || definitions.has(item.id) ||
        !Array.isArray(item.dependencies) || item.dependencies.length >= maxTasks ||
        item.dependencies.some((key) => typeof key !== 'string' || !keyFormat.test(key))) {
      throw new Error('Codex 任务计划包含重复标识或无效的依赖。');
    }
    if (item.agentId != null && !allowed.has(item.agentId)) throw new Error('任务计划指定了当前环境中不可用的 Agent。');
    definitions.set(item.id, {
      title: labelText(item.title, '任务名称'), description: planText(item.description, 20000, '任务说明'),
      acceptance: planText(item.acceptance, 6000, '验收要求', false),
      priority: priorityNames.includes(item.priority) ? item.priority : 'normal',
      agentId: item.agentId ?? undefined, dependencies: [...new Set(item.dependencies)],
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
  return plan.tasks.map(({ id, agentId, dependencies, title, description, acceptance, priority }, index) => ({
    ...fields, id: ids.get(id), title, description, acceptance, priority,
    assignee: { kind: 'agent', id: agentId || metadata.agentId },
    dependencies: dependencies.map((key) => ids.get(key)),
    planRequest: { ...metadata, title: plan.title, summary: plan.summary, index, count: plan.tasks.length },
  }));
}

module.exports = { maxTasks, planSchema, parseWorkPlan, plannedDrafts };
