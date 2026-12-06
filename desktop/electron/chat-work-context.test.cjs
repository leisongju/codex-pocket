const test = require('node:test')
const assert = require('node:assert/strict')
const { currentExecutionChat, originatingChat, linkedWork, taskChatChoices, defaultTaskChatTarget, followUpContext } = require('../dist/chat-work-context.cjs')

const team = { workspaces: [{ id:'design',taskPrefix:'DG' }], agents: [{ id:'pat', name:'交付复核员', workspaceId:'design' }], squads:[], members:[], projects:[] }
const card = { workspaceId:'design', id:'b', title:'复核清单', number:2, status:'review', hostId:'ssh', updatedAt:1,
  dependencies:['a'], assignee:{kind:'agent',id:'pat'}, sourceSessionId:'plan', sourceHostId:'local', sourceDirectory:'/project',
  planRequest:{ sessionId:'plan',hostId:'local' }, sessionId:'worker', sessionHostId:'ssh', directory:'/project',
  runId:'new', attempts:[{id:'old',sessionId:'old-worker',hostId:'legacy'}, {id:'new',sessionId:'worker',hostId:'ssh',directory:'/trees/review',prompt:'PRIVATE_ROLE'}],
  summary:'清单已核对', acceptance:'逐条复现', comments:[{kind:'changes_requested',body:'补上版本'}], deliverables:[{hostId:'ssh',directory:'/trees/review',path:'result.md'}] }
const prior = { workspaceId:'design', id:'a', number:1, title:'整理', status:'running' }
const data = {items:[card, prior, {...card,id:'wrong',workspaceId:'elsewhere',summary:'PRIVATE_OTHER_WORKSPACE'}]}

test('one card per relationship; scope by workspace and SSH host, keep historical and archived attempts', () => {
  const [link] = linkedWork(data,team,'design','local','plan')
  assert.deepEqual(link.roles,['发起','规划'])
  assert.equal(link.owner, '交付复核员')
  assert.deepEqual(link.waiting,['#1 整理'])
  assert.deepEqual(linkedWork(data,team,'design','legacy','old-worker')[0].roles,['历史执行'])
  assert.deepEqual(linkedWork(data,team,'design','other','worker'),[])
  assert.equal(linkedWork({items:[],archived:[card]},team,'design','ssh','worker').length,1)
  assert.deepEqual(currentExecutionChat(card),{id:'worker',hostId:'ssh',directory:'/trees/review'})
  assert.deepEqual(originatingChat(card),{id:'plan',hostId:'local',directory:'/project'})
})
test('follow-up reflects accepted state, current dependency state and public feedback only', () => {
  const done = {...card,status:'done',allowCanceledDependencies:true}
  const updated = {items:[done,{...prior,status:'canceled'}]}
  assert.deepEqual(linkedWork(updated,team,'design','local','plan')[0].waiting,[])
  const context = followUpContext(updated,team,'design','local','plan')
  for (const fact of ['已完成','交付复核员','#1 已取消','清单已核对','逐条复现','补上版本','/trees/review','result.md']) assert.ok(context.includes(fact))
  assert.doesNotMatch(context,/PRIVATE_ROLE|PRIVATE_OTHER_WORKSPACE/)
  assert.equal(followUpContext(data,team,'design','ssh','plan'),'')
})
test('focus on actionable cards, limit large reports and disclose omissions', () => {
  const items = Array.from({length:30}, (_,i) => ({...card, id:String(i), number:i, status:i === 0 ? 'review' : 'done', updatedAt:i, summary:'长'.repeat(18000)}))
  const context = followUpContext({items},team,'design','ssh','worker')
  assert.match(context, /#0 复核清单/)
  assert.match(context, /另有 \d+ 张关联卡/)
  assert.ok(context.length < 6200)
  assert.equal(linkedWork({items},team,'design','ssh','worker')[0].item.number,0)
})

test('a replacement discussion inherits its task context as a follow-up', () => {
  const work = {items:[{...card, sourceChats:[{sessionId:'replacement',hostId:'ssh',followUp:true}]}]}
  assert.deepEqual(linkedWork(work,team,'design','ssh','replacement')[0].roles,['追问'])
  assert.match(followUpContext(work,team,'design','ssh','replacement'), /复核清单（追问/)
})

test('older reused card stays reachable from both the requesting chat and the dedicated planner', () => {
  const reused = {items:[{...card, sourceChats:[{sessionId:'reuse',hostId:'local'}, {sessionId:'dedicated',hostId:'ssh',planner:true}]}]}
  assert.deepEqual(linkedWork(reused,team,'design','local','reuse')[0].roles,['发起'])
  assert.deepEqual(linkedWork(reused,team,'design','ssh','dedicated')[0].roles,['规划'])
  assert.deepEqual(linkedWork(reused,team,'design','local','plan')[0].roles,['发起','规划'])
  assert.deepEqual(linkedWork(reused,team,'design','ssh','reuse'),[])
})

test('send targets include only current executions and use their recorded host', () => {
  const detached = { ...card, id:'detached', number:3, runId:undefined, sessionId:undefined }
  const sameIdOnAnotherHost = { ...card, id:'other-host', number:4, sessionHostId:'local' }
  const sharedThread = { ...card, id:'shared', number:5 }
  const work = { items:[card, detached, sameIdOnAnotherHost, sharedThread] }
  assert.deepEqual(linkedWork(work, team, 'design', 'ssh', 'worker').find(({ item }) => item.id === 'detached').roles, ['历史执行'])
  assert.deepEqual(taskChatChoices(work, team, 'design', 'ssh', 'worker').map(({ id, label }) => [id,label]), [['b','DG-2'],['shared','DG-5']])
  assert.deepEqual(taskChatChoices(work, team, 'design', 'local', 'worker').map(({ id }) => id), ['other-host'])
  assert.equal(followUpContext(work, team, 'design', 'ssh', 'worker', 'detached'), '')
})

test('the default follows live task status and never guesses between two tasks awaiting input', () => {
  const choices = (...items) => taskChatChoices({ items }, team, 'design', 'ssh', 'worker')
  const completed = { ...card, status: 'done' }
  const blocked = { ...card, id: 'blocked', status: 'blocked' }
  const running = { ...card, status: 'running' }
  assert.equal(defaultTaskChatTarget(choices(card)), card.id)
  assert.equal(defaultTaskChatTarget(choices(blocked)), blocked.id)
  assert.equal(defaultTaskChatTarget(choices(completed), card.id), undefined)
  assert.equal(defaultTaskChatTarget(choices(completed)), undefined)
  assert.equal(defaultTaskChatTarget(choices(completed, blocked), card.id), undefined)
  assert.equal(defaultTaskChatTarget(choices(completed, blocked)), blocked.id)
  assert.equal(defaultTaskChatTarget(choices(card, blocked)), undefined)
  assert.equal(defaultTaskChatTarget(choices(card, blocked), blocked.id), blocked.id)
  assert.equal(defaultTaskChatTarget(choices(running), card.id), card.id)
  assert.equal(defaultTaskChatTarget([], card.id), card.id)
})
