import assert from 'node:assert/strict'
import test from 'node:test'
import type { WorkItem } from './desktop'
import { prepareWorkSearch, searchWorkItems } from './workFeatures.ts'

function task(number: number, title: string, description: string): WorkItem {
  return { id: String(number), number, title, description, workspaceId: 'personal', status: 'backlog', priority: 'normal',
    subscribers: [], labels: [], createdAt: 1, updatedAt: number }
}

test('task search preserves field precedence and Unicode matching for multiple terms', () => {
  const score = prepareWorkSearch('ＡＬＰＨＡ 关键')
  assert.equal(score(['ALPHA', '一个关键结果']), 38)
  assert.equal(score(['Alpha']), -1)
  const items = [task(1, 'ALPHA', '备注'.repeat(18) + '关键节点'), task(2, '任务', 'ALPHA 与关键节点'), task(3, 'Alpha', '说明')]
  const [match] = searchWorkItems(items, 'QA', 'ＡＬＰＨＡ 关键', { limit: 1 })
  assert.equal(match.item.id, '1')
  assert.ok(match.snippet.includes('关键节点'))
})

test('empty task search puts recent tasks ahead of activity-time order before limiting', () => {
  const items = [task(1, '第一张卡', '描述一'), task(2, '第二张卡', '描述二'), task(3, '第三张卡', '描述三')]
  const matches = searchWorkItems(items, 'QA', ' ', { recentIds: ['1'], limit: 2 })
  assert.deepEqual(matches.map(({ label, snippet, score }) => ({ label, snippet, score })), [
    { label: 'QA-1', snippet: '描述一', score: 0 },
    { label: 'QA-3', snippet: '描述三', score: 0 },
  ])
})

test('task body search identifies the section used for navigation', () => {
  const item = { ...task(1, '预处理验收', '检查输出目录'), acceptance: '保留配方校验记录', summary: '生成清单' }
  const [match] = searchWorkItems([item], 'QA', '配方校验')
  assert.equal(match.section, 'acceptance')
  assert.match(match.snippet, /配方校验/)
  assert.equal(searchWorkItems([item], 'QA', 'QA-1')[0].section, undefined)
})
