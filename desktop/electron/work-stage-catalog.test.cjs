'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createLocalTeam } = require('./local-team.cjs')
const { createWorkStageCatalog } = require('./work-stage-catalog.cjs')

test('an ordered Markdown stage directory is workspace-scoped and project copies keep their original behavior', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-stage-catalog-'))
  const team = createLocalTeam({ filename: path.join(directory, 'team.json'), hosts: () => [{ id: 'local', cwd: directory }], emit: () => {} })
  t.after(() => { team.shutdown(); fs.rmSync(directory, { recursive: true, force: true }) })
  const root = path.join(directory, 'catalog')
  const catalog = createWorkStageCatalog(root, team.load)
  const stages = [
    { id: 'triage', name: '待分诊', color: '#6f90ff', status: 'queued' },
    { id: 'quality-gate', name: '待审核', color: '#cc8855', status: 'review' },
  ]
  const before = catalog.load('personal')
  assert.deepEqual(before, { stages: [], revision: null })
  const first = catalog.save({ workspaceId: 'personal', stages, expectedRevision: before.revision })
  const detached = createWorkStageCatalog(root, team.load)
  assert.deepEqual(detached.load('personal'), first)
  assert.match(fs.readFileSync(path.join(root, 'personal.md'), 'utf8'), /工作区自定义阶段/)
  assert.throws(() => detached.load('other'), /不存在/)
  assert.throws(() => detached.save({ workspaceId: 'personal', stages, expectedRevision: null }), /已更新/)
  const project = (id, customStages) => ({ id, workspaceId: 'personal', name: id, hostId: 'local', directory, customStages })
  team.save({ kind: 'project', record: project('project-a', first.stages) })
  const changed = detached.save({ workspaceId: 'personal', expectedRevision: first.revision, stages: [
    first.stages[1], { ...first.stages[0], name: '等待规划', status: 'backlog' },
  ] })
  team.save({ kind: 'project', record: project('project-b', changed.stages) })
  assert.deepEqual(team.load().projects.find(({ id }) => id === 'project-a').customStages, stages)
  assert.deepEqual(team.load().projects.find(({ id }) => id === 'project-b').customStages, changed.stages)
  assert.throws(() => catalog.save({ workspaceId: 'personal', expectedRevision: changed.revision, stages: [stages[0], stages[0]] }), /执行行为/)
})
