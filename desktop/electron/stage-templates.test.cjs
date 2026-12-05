const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { stageTemplates } = require('./stage-templates.cjs')

test('project stage templates round-trip human-readable instructions and keep workspace boundaries', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-stages-'))
  t.after(() => fs.rmSync(root, {recursive:true,force:true}))
  const templates = stageTemplates(root, () => ({ workspaces:[{id:'one'},{id:'two'}], agents:[{id:'lead', workspaceId:'one'}] }))
  const rules = {review:{instructions:'逐项核对\n记录结果',assignee:{kind:'agent',id:'lead'},next:'done',returnTo:'queued',autoDispatch:true}}
  const result = templates.save({workspaceId:'one', name:'常规复核', rules})
  assert.deepEqual(templates.list('one'),[result])
  assert.deepEqual(templates.list('two'),[])
  assert.equal(templates.save({workspaceId:'one', name:'常规复核',rules}).id,result.id)
  assert.match(fs.readFileSync(path.join(root,'one',result.id+'.md'),'utf8'),/逐项核对\n记录结果/)
  assert.throws(() => templates.save({workspaceId:'two', name:'copy', rules}),/接手人/)
})
