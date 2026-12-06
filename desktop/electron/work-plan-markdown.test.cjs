'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { readPlanningReply } = require('./work-plan-markdown.cjs')
const { parseWorkPlan } = require('./work-planning.cjs')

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
