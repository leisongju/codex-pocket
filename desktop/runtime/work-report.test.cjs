'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { buildSync } = require('esbuild');

const [{ text: bundle }] = buildSync({
  entryPoints: [path.join(__dirname, '../src/workReportPresentation.ts')],
  bundle: true, write: false, platform: 'node', format: 'esm',
}).outputFiles;
const presentation = import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const reportText = JSON.stringify({
  outcome: 'completed',
  summary: '## 审计报告\n\n- [核对记录](/project/audit.md)\n\n> 保留代码里的 `\\n`',
  checks: [
    { criterion: '数据可复现', evidence: '检查日志\n记录已核对', passed: true },
    { criterion: '补充采样', evidence: '', passed: false },
  ],
  deliverables: [{ path: '/project/source.c', label: '修改文件' }],
});

test('presents only a confirmed task response as Markdown, with checks and without the JSON envelope', async () => {
  const { taskReportText } = await presentation;
  const reply = { role: 'assistant', phase: 'final_answer', text: reportText };
  const text = taskReportText(reply, true);
  assert.match(text, /^## 审计报告\n\n- \[核对记录\]\(\/project\/audit\.md\)/);
  assert.ok(text.includes('### 核验记录\n\n- 通过 · 数据可复现 · 检查日志\n  记录已核对\n- 待解决 · 补充采样'));
  assert.ok(text.includes('`\\n`'));
  assert.doesNotMatch(text, /"outcome"|修改文件/);
  assert.equal(taskReportText(reply, false), reportText);
  assert.equal(taskReportText({ ...reply, role: 'user' }, true), reportText);
  assert.equal(taskReportText({ ...reply, phase: 'commentary' }, true), reportText);
  const partial = { ...reply, streaming: true, text: reportText.slice(0, 40) };
  assert.equal(taskReportText(partial, true), '正在生成任务报告…');
  assert.equal(taskReportText({ ...partial, streaming: false }, true), partial.text);
  const legacy = { outcome: 'blocked', summary: '旧版验收结论', checks: [] };
  assert.equal(taskReportText({ role: 'assistant', text: JSON.stringify(legacy) }, true), legacy.summary);
});

test('indexes report turns by execution host and session, including archived reports', async () => {
  const { workReportIndex, workReportSessionKey } = await presentation;
  const index = workReportIndex({
    items: [{ hostId: 'local', sessionId: 'session', sessionHostId: 'wgc', acceptance: '核对审核证据', attempts: [
      { sessionId: 'session', turnId: 'report', structuredReport: true },
      { sessionId: 'session', turnId: 'chat-follow-up', structuredReport: false },
      { sessionId: 'old-session', hostId: 'local', turnId: 'old-report', structuredReport: true },
      { sessionId: 'old-session', hostId: 'local', turnId: 'untagged-legacy' },
      { sessionId: 'session', turnId: 'native-markdown', structuredReport: true, reportChannel: 'tool' },
    ] }],
    archived: [{ attempts: [{ sessionId: 'session', hostId: 'local', turnId: 'archived-report', report: {} }] }],
  });
  assert.deepEqual([...index.get(workReportSessionKey('wgc', 'session'))], ['report']);
  assert.deepEqual([...index.get(workReportSessionKey('local', 'session'))], ['archived-report']);
  assert.deepEqual([...index.get(workReportSessionKey('local', 'old-session'))], ['old-report', 'untagged-legacy']);
});
