'use strict'

const { parseWorkPlan, workerResultSchema, workPlanRules } = require('./work-planning.cjs')

// A squad owns the parent. Both coordination turns use the leader's thread.
// Only a member's task and the shared card context travel to its execution.
function squadMemberIds(item, get) {
  const coordination = item.squadCoordination
  if (!coordination) return []
  return coordination.memberIds || (item.dependencies || []).filter((id) => {
    const card = get(id)
    return card?.parentId === item.id && card.planRequest?.squadId === coordination.squadId
  })
}

function squadTurnFor(item, selected, members, reusable = []) {
  if (!selected?.squad) return
  const { squad } = selected
  const current = item.squadCoordination?.squadId === squad.id && item.squadCoordination
  if (current && !current.replan) {
    return { squadId: squad.id, generation: current.generation || 1, phase: 'synthesis', schema: workerResultSchema,
      directive: '核对各成员证据，按父任务的验收项给出结论。关键证据缺失或不一致时标记阻塞。' }
  }
  if (!members.length) throw new Error('小队缺少可派工的成员。请添加与此卡执行环境、项目匹配的成员，再重新派发。')
  return { squadId: squad.id, generation: current?.replan?.generation || 1, phase: 'planning',
    directive: [
      '为每张子卡指派一名下列成员。',
      ...workPlanRules,
      current?.replan && '重分工时沿用仍适用的已完成子卡。',
      current?.replan?.note && '这次重新分工的要求\n' + current.replan.note,
      reusable.length && '可复用的已完成成员卡\n' + JSON.stringify(reusable),
      '可选成员\n' + JSON.stringify(members),
    ].filter(Boolean).join('\n\n') }
}

function memberPlan(output, members, leadId, reusable) {
  const plan = parseWorkPlan(output, members, leadId, reusable)
  if (plan.tasks.some((task) => !task.existingCardId && (!task.agentId || !task.acceptance))) {
    throw new Error('小队计划中的每张子卡都需要一名可用成员和具体的验收条件。')
  }
  return plan
}

module.exports = { squadMemberIds, squadTurnFor, memberPlan }
