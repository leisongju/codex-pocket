const assert = require('node:assert/strict')
const test = require('node:test')
const { createWorkBriefing } = require('./work-briefing.cjs')

test('dispatch briefing retains public provenance, stage routes, upstream status and older review feedback', () => {
  const item = {
    id: 'child-card', number: 4, title: '检查发布', acceptance: '复核清单',
    sourceSessionId: 'original', sourceHostId: 'remote', sourceDirectory: '/checkout',
    planRequest: { sessionId: 'original', sourceTurnId: 'origin-turn' },
    stageHandoff: { next: 'done', returnTo: 'queued' },
    attempts: [
      { agentId: 'a', status: 'interrupted', sessionId: 'partial', turnId: 'partial-turn', prompt: 'PRIVATE PROMPT' },
      { status: 'failed', summary: '部分结果', error: '缺少输入', instructions: 'PRIVATE INSTRUCTIONS' },
    ],
    handoffs: [{ fromAgentId: 'a', agentName: '复核', sessionId: 'shared', hostId: 'remote', directory: '/work-one', turnId: 'handoff-turn' }],
    comments: [
      { kind: 'changes_requested', body: '核对旧版本条目', reviewRunId: 'old-review-run', reviewTurnId: 'old-review-turn' },
      ...Array.from({ length: 20 }, (_, index) => ({ body: '新消息 ' + index, quote: '回复片段' })),
    ],
  }
  const parent = { title: '发布流程', deliverables: [{ path: 'plan.md' }], sessionId: 'parent-session', directory: '/parent-dir' }
  const prerequisites = [
    { title: '等待复核', id: 'upstream-first', status: 'review' },
    { title: '已完成', id: 'upstream-second', status: 'done', sessionId: 'upstream-session', directory: '/repo',
      attempts: [{ sessionId: 'upstream-session', hostId: 'remote', directory: '/upstream-worktree', turnId: 'upstream-turn' }] },
  ]
  const prompt = createWorkBriefing({ item, parent, prerequisites, agents: [{ id: 'a', name: '编写' }], hosts: [{ id: 'remote', alias: 'environment' }] })
  assert.match(prompt, /#4 · 卡片 ID child-card/)
  assert.match(prompt, /原始会话\nCodex 会话 original · 轮次 origin-turn/)
  assert.match(prompt, /建议后续阶段 · 已完成\n退回阶段 · 待办/)
  assert.match(prompt, /handoff-turn[^\n]+\/work-one/)
  assert.match(prompt, /编写 · 执行中断[^]*partial-turn/)
  assert.match(prompt, /部分结果\n执行错误\n缺少输入/)
  assert.match(prompt, /父任务\n发布流程[^]*parent-session[^]*plan.md/)
  assert.match(prompt, /等待复核[^]*状态 · 审核中/)
  assert.match(prompt, /upstream-turn[^\n]+\/upstream-worktree/)
  assert.match(prompt, /最新退回意见\n复核执行 old-review-run\n复核轮次 old-review-turn\n核对旧版本条目/)
  assert.match(prompt, /引用「回复片段」/)
  assert.doesNotMatch(prompt, /PRIVATE/)
})
