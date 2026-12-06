'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRemoteScheduler } = require('./remote-scheduler.cjs');

const available = process.platform !== 'win32' && spawnSync('python3', ['--version']).status === 0;

test('SSH scheduler installs a timed DAG and reports exact isolated node outcomes', { skip: !available, timeout: 12000 }, async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-linux-timer-'));
  scope.after(() => fs.rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, 'home for fixture');
  const cwd = path.join(home, 'task directory');
  const bin = path.join(directory, 'bin');
  await Promise.all([fs.mkdir(cwd, { recursive: true }), fs.mkdir(bin)]);
  const tools = {
    loginctl: "printf 'yes\n'",
    systemctl: "if [ \"$3\" = '--value' ]; then printf 'inactive\n'; fi",
    'systemd-analyze': 'test "$1" = calendar',
    codex: [
      'test "$1" = exec || exit 6',
      'prompt=$(cat)',
      'case "$prompt" in',
      '  FIXTURE_PREP*) stage=prep; case " $* " in *" --dangerously-bypass-approvals-and-sandbox "*) ;; *) exit 7 ;; esac ;;',
      '  FIXTURE_REPORT*fixture-output.md*) stage=report; test "$2 $3 $4 $5" = \'--sandbox read-only -c approval_policy="never"\' || exit 8 ;;',
      "  FIXTURE_FAIL*) printf '%s\n' '{\"type\":\"turn.failed\",\"error\":{\"message\":\"fixture failure\"}}'; exit 4 ;;",
      '  *) exit 5 ;;',
      'esac',
      "printf '{\"type\":\"thread.started\",\"thread_id\":\"thread-%s\"}\n' \"$stage\"",
      "printf '%s\n' '{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"fixture-output.md\"}}'",
      "printf '{\"type\":\"turn.completed\",\"turn_id\":\"turn-%s\",\"usage\":{\"input_tokens\":4,\"output_tokens\":3}}\n' \"$stage\"",
    ].join('\n'),
  };
  await Promise.all(Object.entries(tools).map(([name, contents]) => fs.writeFile(path.join(bin, name), '#!/bin/sh\n' + contents + '\n', { mode: 0o700 })));
  const env = { ...process.env, HOME: home, PATH: bin + ':/usr/bin:/bin' };
  const rule = { id: 'fixture-rule', name: 'Fixture DAG', enabled: true, updatedAt: Date.now(), workspaceId: 'personal',
    action: { type: 'workflow', workflowId: 'flow' }, schedule: { type: 'weekly', days: [1], time: '09:00', timezone: 'UTC' } };
  const task = (id, prompt, dependencies = [], more = {}) => ({ id, title: id, prompt, dependencies, cwd, ...more });
  const scheduler = createRemoteScheduler({
    resolveHost: () => undefined,
    resolveWorkflow: () => ({
      workflowId: 'flow', title: 'Fixture flow', workspaceId: 'personal', hostId: 'fixture', hostAlias: 'local-fixture',
      directory: cwd, concurrency: 2, tasks: [
        task('prepare', 'FIXTURE_PREP', [], { deliverables: ['fixture-output.md'] }),
        task('fail', 'FIXTURE_FAIL'),
        task('report', 'FIXTURE_REPORT', ['prepare'], { handoff: 'outputs', readOnly: true }),
        task('blocked', 'SHOULD_NOT_RUN', ['fail']),
      ],
    }),
    async runSsh(host, script, args) {
      assert.equal(host, 'local-fixture');
      const result = spawnSync('/bin/sh', ['-c', script, 'fixture-ssh', ...args], { env, encoding: 'utf8' });
      if (result.status !== 0) throw Object.assign(new Error('fixture failed'), { stderr: result.stderr });
      return result.stdout;
    },
  });
  const result = await scheduler.save(rule);
  assert.equal(result.revision, rule.updatedAt);
  const state = path.join(home, '.local/state/codex-pocket/scheduler');
  const [key] = await fs.readdir(state);
  const timer = path.join(home, '.config/systemd/user', 'codex-pocket-' + key + '.timer');
  assert.match(await fs.readFile(timer, 'utf8'), /OnCalendar=Mon \*-\*-\* 09:00:00 UTC[\s\S]*Persistent=true/);

  const service = spawnSync('python3', [path.join(state, key, 'runner.py'), 'run', key], { env, encoding: 'utf8' });
  assert.equal(service.status, 0, service.stderr);
  const { runs } = await scheduler.status(rule);
  const [run] = runs;
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.workflow.tasks.map(({ status }) => status), ['completed', 'failed', 'completed', 'blocked']);
  assert.equal(run.workflow.tasks[2].sessionId, 'thread-report');
  assert.equal(run.workflow.tasks[2].turnId, 'turn-report');
  assert.equal(run.workflow.tasks[2].usage.totalTokens, 7);
  assert.equal(await scheduler.remove(rule).then(({ installed }) => installed), false);
  await assert.rejects(fs.access(timer), { code: 'ENOENT' });
});
