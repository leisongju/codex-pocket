'use strict'

const { parseWorkPlan, workerResultSchema } = require('./work-planning.cjs')
const { readablePlanInstructions } = require('./work-plan-markdown.cjs')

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
      directive: '成员工作已经返回。请逐项对照父任务验收要求，核对各成员的结果、证据与交付路径，综合成一份结论。分别填写每项检查，逐字引用验收条目并写清证据。遇到缺失或不一致的关键证据，返回 blocked 并指出下一步。' }
  }
  if (!members.length) throw new Error('小队缺少可派工的成员。请添加与此卡执行环境、项目匹配的成员，再重新派发。')
  return { squadId: squad.id, generation: current?.replan?.generation || 1, phase: 'planning',
    directive: [
      '你是这张任务卡的小队队长。根据成员职责拆出必要的工作。每张子卡指定下面的一名成员，写出明确的交付物、验收条件及实际存在的前置依赖。',
      '提交看板的分工，成员会在独立会话收到父卡公共背景及自己的工作。保持你的私人指令只在本会话使用。成员结果齐全后会回到本会话复核。',
      readablePlanInstructions,
      current?.replan && '本次是重新分工。根据最新目标重新核对任务与依赖。仍适用的已完成成员卡用沿用卡片字段引用，原有依赖会保留。其余工作另行分派，未引用的旧成员卡将移出当前计划。',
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
