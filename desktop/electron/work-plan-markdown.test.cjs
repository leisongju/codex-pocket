'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { readablePlanInstructions, readPlanningReply } = require('./work-plan-markdown.cjs')
const { parseWorkPlan, workPlanRules } = require('./work-planning.cjs')

test('tool and Markdown planning use the same task boundaries and keep ordered work in one card', () => {
  const scopeRules = workPlanRules.filter((rule) => /同一个 Codex 会话|规划会话的只读要求|后续实施和验证|等待前置验收/.test(rule))
  assert.equal(scopeRules.length, 4)
  for (const rule of scopeRules) assert.ok(readablePlanInstructions.includes(rule))
  const reply = [
    '## 改善加载性能', '',
    '### 1. 定位并改善加载瓶颈', '',
    '1. 用现有样例记录基线。',
    '2. 针对实测瓶颈修复。',
    '3. 复跑相同样例并记录差异。', '',
    '- 执行职责：性能优化',
    '- 验收：以同样输入对比修改前后的耗时。',
  ].join('\n')
  const { tasks: [card, extra] } = parseWorkPlan(readPlanningReply(reply), [], 'planner')
  assert.equal(extra, undefined)
  assert.match(card.description, /记录基线[\s\S]+修复[\s\S]+复跑/)
  assert.equal(card.workerRole, '性能优化')
  assert.equal(card.reviewRequired, false)
  assert.deepEqual(card.dependencies, [])
})

test('readable plans preserve scoped card references, numbered dependencies and Markdown evidence criteria', () => {
  const existing = [{ id: 'preflight', number: 42, title: '完成基线', status: 'done' }]
  const reply = [
    '## 交付核验', '', '复用已核对的输入。', '',
    '### 1. 沿用基线', '- 沿用卡片：`CP-42`', '',
    '### 2. 核对清单', '检查以下文档示例。', '',
    '```markdown', '### 3. 格式示例', '- 负责人：其他人', '```', '',
    '- **负责人**：**复核专员**', '- **验收：**',
    '  - 核对 SHA-256', '  - 标注证据行号', '- 依赖：1、#42',
    '- 优先级：高', '- 人工验收：是',
  ].join('\n')
  const plan = parseWorkPlan(readPlanningReply(reply, existing, 'CP'), [{ id: 'qa', name: '复核专员' }], 'planner', existing)
  assert.equal(plan.title, '交付核验')
  assert.equal(plan.summary, '复用已核对的输入。')
  assert.equal(plan.tasks.length, 2)
  assert.equal(plan.tasks[0].existingCardId, 'preflight')
  assert.deepEqual(plan.tasks[1].dependencies, ['1', 'card:preflight'])
  assert.equal(plan.tasks[1].agentId, 'qa')
  assert.equal(plan.tasks[1].priority, 'high')
  assert.equal(plan.tasks[1].reviewRequired, true)
  assert.equal(plan.tasks[1].acceptance, '- 核对 SHA-256\n- 标注证据行号')
  assert.match(plan.tasks[1].description, /### 3\. 格式示例/)
  assert.throws(() => readPlanningReply(reply.replaceAll('#42', '#43'), existing, 'CP'), /找不到卡片 #43/)
})
