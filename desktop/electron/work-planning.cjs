'use strict';

const { randomUUID } = require('node:crypto');
const { parseWorkerResult } = require('../runtime/work-report.cjs');

const maxTasks = 12;
const keyFormat = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const cardReference = /^card:([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})$/;
const workPlanScopeRules = [
  '一个可验收结果默认一张卡，定位、实施和验证在同一会话完成。只读任务以审计或方案为交付，设置 readOnly。',
  '按用户分工或独立交付拆卡，一次排齐获准的后续步骤。沿用已有卡，依赖等待真实交付。',
  '写清范围、交付和可复核的验收依据。仅在用户要求时设置人工审核。',
];
const workPlanRules = [
  ...workPlanScopeRules,
  '按用户指定的 Agent、小队或可查证的职责分工。缺少合适人选时填 workerRole。',
  '默认新建执行会话。明确需要历史上下文时，可为已有上下文的负责人设置 continueAgentChat，从原会话分支。',
];
const priorityNames = ['none', 'low', 'normal', 'high', 'urgent'];
const string = { type: 'string' };
const taskFields = {
  id: string, title: string, description: string, acceptance: string,
  existingCardId: { type: ['string', 'null'], description: 'Existing card ID from the current board scope to reuse. Null for a new card.' },
  dependencies: { type: 'array', items: string, description: 'Task IDs in this plan or card:<existing ID>.' },
  agentId: { type: ['string', 'null'] },
  continueAgentChat: { type: ['boolean', 'null'], description: 'Only for a named Agent with relevant prior context. Forks their chat into a new task session.' },
  workerRole: { type: ['string', 'null'] },
  reviewRequired: { type: 'boolean' },
  readOnly: { type: 'boolean', description: 'True for observation, audit or advice without project changes.' },
  priority: { type: 'string', enum: priorityNames },
};

function rosterText(entries, limit = 13000) {
  const rows = [];
  let used = 0;
  for (const entry of entries) {
    const row = JSON.stringify({
      id: entry.id, name: entry.name?.slice(0, 120), kind: entry.kind || 'agent',
      role: entry.role?.slice(0, 120), description: entry.description?.slice(0, 160),
      skills: entry.skills?.slice(0, 6).map((name) => name.slice(0, 65)),
      ...(entry.hasContext && { hasContext: true }),
    });
    if (used + row.length + 1 > limit) break;
    rows.push(row);
    used += row.length + 1;
  }
  const omitted = entries.length - rows.length;
  if (omitted) rows.push('另有 ' + omitted + ' 位符合范围的负责人。可使用负责人的精确名称。');
  return rows.join('\n');
}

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

const workerChecks = {
  criterion: string,
  evidence: string,
  passed: { type: 'boolean' },
  criterionId: { type: ['string', 'null'], description: '验收条目的固定 ID。补充检查没有固定条目时填 null。' },
  evidenceRef: { type: ['string', 'null'], description: '可复核的文件与行号、会话消息或准确的检查命令。无法定位时填 null。' },
};

const workerResultSchema = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['completed', 'blocked'] },
    summary: string,
    checks: { type: 'array', items: { type: 'object', properties: workerChecks, required: Object.keys(workerChecks), additionalProperties: false } },
    deliverables: { type: 'array', description: '本次实际产出或核验的文件，使用当前执行环境的绝对路径或相对工作目录的路径。没有文件时填写空数组。',
      items: { type: 'object', properties: { path: string, label: { type: ['string', 'null'] } },
        required: ['path', 'label'], additionalProperties: false } },
  },
  required: ['outcome', 'summary', 'checks', 'deliverables'],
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

function resolveAssignee(value, allowed, plannerId, workerRole) {
  if (value == null || value === '') return;
  const name = typeof value === 'string' && value.trim();
  if (!name || name.length > 180) throw new Error('任务计划指定了当前环境中不可用的 Agent。');
  if (name === plannerId) {
    if (typeof workerRole === 'string' && workerRole.trim()) return;
    throw new Error('规划 Agent 不能接收自己规划的执行卡，请选择其他 Agent 或填写具体临时执行角色。');
  }
  if (allowed.has(name)) return allowed.get(name);
  const normalize = (text) => text.normalize('NFKC').toLowerCase();
  const prefix = /^squad:/i.test(name);
  const expected = normalize(prefix ? name.slice(6) : name);
  const candidates = [...allowed.values()].filter((candidate) => (!prefix || candidate.kind === 'squad')
    && candidate.name && normalize(candidate.name) === expected);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error('负责人「' + name + '」有多个匹配，请使用明确的 ID：' +
      candidates.map(({ id, role }) => [id, role].filter(Boolean).join(' · ')).slice(0, 8).join('、'));
  }
  throw new Error('当前环境中不可用的 Agent 或小队：' + name + '。请使用名单中的 ID 或唯一名称。');
}

function parseWorkPlan(output, assignees, plannerId, existingCards = []) {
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
  const existing = new Map(existingCards.map((entry) => [entry.id, entry]));
  const definitions = new Map();
  for (const item of plan.tasks) {
    if (typeof item?.id !== 'string' || !keyFormat.test(item.id) || definitions.has(item.id) ||
        !Array.isArray(item.dependencies) || item.dependencies.length > maxTasks ||
        item.dependencies.some((key) => typeof key !== 'string' || !(keyFormat.test(key) || cardReference.test(key)))) {
      throw new Error('Codex 任务计划包含重复标识或无效的依赖：' + (item?.id || '未知任务'));
    }
    if (item.existingCardId != null) {
      const card = existing.get(item.existingCardId);
      if (!card || card.status === 'canceled') throw new Error('当前范围内找不到可复用卡片：' + item.existingCardId);
      if (item.dependencies.length) throw new Error('复用卡片沿用原有前置任务：' + card.title);
      definitions.set(item.id, { title: card.title, existingCardId: card.id, dependencies: [] });
      continue;
    }
    const target = resolveAssignee(item.agentId, allowed, plannerId, item.workerRole);
    const squadId = target?.kind === 'squad' ? target.squadId : undefined;
    const agentId = squadId ? undefined : target?.id;
    if (item.continueAgentChat != null && typeof item.continueAgentChat !== 'boolean') throw new Error('会话继承设置无效。');
    if (item.continueAgentChat && !target?.hasContext) throw new Error('该负责人没有可继承的同项目会话。');
    const role = !target && planText(item.workerRole, 120, '执行角色名称', false);
    if (role && /[\r\n]/.test(role)) throw new Error('执行角色名称必须是一行。');
    if (item.reviewRequired !== undefined && typeof item.reviewRequired !== 'boolean') throw new Error('人工审核标志无效。');
    if (item.readOnly !== undefined && typeof item.readOnly !== 'boolean') throw new Error('任务只读标志无效。');
    definitions.set(item.id, {
      title: labelText(item.title, '任务名称'), description: planText(item.description, 20000, '任务说明'),
      acceptance: planText(item.acceptance, 6000, '验收要求', false),
      priority: priorityNames.includes(item.priority) ? item.priority : 'normal',
      agentId, squadId, workerRole: target ? undefined : role || '执行 Agent',
      ...(item.continueAgentChat && { continueAgentChat: true }),
      reviewRequired: item.reviewRequired === true, readOnly: item.readOnly === true, dependencies: [...new Set(item.dependencies)],
    });
  }
  const ordered = [];
  const active = [];
  const visited = new Set();
  function visit(id) {
    if (active.includes(id)) throw new Error('任务计划包含循环依赖：' + [...active.slice(active.indexOf(id)), id].join(' → '));
    if (visited.has(id)) return;
    const task = definitions.get(id);
    if (!task) throw new Error('任务 ' + active.at(-1) + ' 引用了未定义的前置任务：' + id);
    active.push(id);
    for (const dependency of task.dependencies) {
      const card = cardReference.exec(dependency);
      if (!card) visit(dependency);
      else if (!existing.has(card[1]) || existing.get(card[1]).status === 'canceled') {
        throw new Error('任务 ' + id + ' 引用了范围外或已取消的前置卡片：' + card[1]);
      }
    }
    active.pop();
    visited.add(id);
    ordered.push({ id, ...task });
  }
  for (const id of definitions.keys()) visit(id);
  return { title: labelText(plan.title, '计划名称'), summary: planText(plan.summary, 12000, '计划摘要', false), tasks: ordered };
}

function plannedDrafts(plan, fields, metadata) {
  const ids = new Map(plan.tasks.map(({ id, existingCardId }) => [id, existingCardId || randomUUID()]));
  return plan.tasks.map(({ id, existingCardId, agentId, squadId, workerRole, reviewRequired, readOnly, dependencies, title, description, acceptance, priority, continueAgentChat }, index) => ({
    ...fields, id: ids.get(id), existingCardId, title, description, acceptance, priority,
    assignee: squadId ? { kind: 'squad', id: squadId } : agentId ? { kind: 'agent', id: agentId } : undefined,
    workerRole, reviewRequired, ...(readOnly && { readOnly: true }), ...(continueAgentChat && { continueAgentChat }),
    dependencies: [...new Set(dependencies.map((key) => cardReference.exec(key)?.[1] || ids.get(key)))],
    planRequest: { ...metadata, separateWorkers: true, ...(squadId && acceptance && { autoAcceptSynthesis: true }),
      title: plan.title, summary: plan.summary, index, count: plan.tasks.length },
  }));
}

module.exports = { maxTasks, planSchema, parseWorkPlan, plannedDrafts, workerResultSchema, parseWorkerResult, workPlanScopeRules, workPlanRules, rosterText };
