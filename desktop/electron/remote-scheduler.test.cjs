'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRemoteScheduler } = require('./remote-scheduler.cjs');
const { createAutomationScheduler } = require('./automation.cjs');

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
      '  FIXTURE_REPORT*fixture-output.md*) stage=report; case " $* " in *" --dangerously-bypass-approvals-and-sandbox "*) ;; *) exit 8 ;; esac ;;',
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

test('Python rules from the desktop and CLI share the SSH scheduler and history without Codex', { skip: !available, timeout: 16000 }, async (scope) => {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'pocket-python-timer-'));
  scope.after(() => fs.rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'loginctl'), '#!/bin/sh\nprintf "yes\\n"\n', { mode: 0o700 });
  await fs.writeFile(path.join(bin, 'systemctl'), [
    '#!/bin/sh',
    'case "$*" in',
    "  *fixture-observer.service) printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nExecMainStartTimestamp=@123\\n' ;;",
    'esac',
  ].join('\n') + '\n', { mode: 0o700 });
  const script = path.join(home, 'monitor.py');
  await fs.writeFile(script, [
    'import os, sys', 'print("monitor:", sys.argv[1], os.environ.get("CODEX_THREAD_ID"))',
    'raise SystemExit(int(sys.argv[2]))',
  ].join('\n'));
  const env = { ...process.env, HOME: home, PATH: bin + ':/usr/bin:/bin' };
  const host = { id: 'fixture', alias: 'fixture' };
  function run(program, args) {
    const result = spawnSync(program, args, { env, encoding: 'utf8' });
    if (result.status !== 0) throw Object.assign(new Error(result.stderr), { stderr: result.stderr });
    return result.stdout;
  }
  const remote = createRemoteScheduler({
    resolveHost: () => host,
    async runSsh(alias, command, args) {
      assert.equal(alias, host.alias);
      return run('/bin/sh', ['-c', command, 'fixture-ssh', ...args]);
    },
  });
  const desktop = createAutomationScheduler({ filename: path.join(home, 'desktop.json'), remoteScheduler: remote,
    launch() { assert.fail('remote Python must not use the desktop Codex launcher'); } });
  scope.after(() => desktop.shutdown());
  const wakeSessionId = 'fixture-chat';
  const cwd = home;
  const id = 'desktop-monitor';
  await desktop.save({ id, name: 'Desktop monitor', workspaceId: 'personal', runner: 'ssh', schedule: { type: 'interval', minutes: 3 },
    action: { type: 'script', hostId: host.id, cwd, entry: 'monitor.py', args: ['literal $; value', '0'], wakeSessionId } });
  const { filename } = await remote.installScriptCLI(host.id);
  const definition = path.join(home, 'cli-rule.json');
  await fs.writeFile(definition, JSON.stringify({ id: 'agent-monitor', name: 'Agent monitor', cwd, entry: 'monitor.py',
    args: ['Agent registered', '4'], schedule: { type: 'manual' }, heartbeatSeconds: 60,
    sourceSessionId: 'source-chat', sourceMessageId: 'source-message' }));
  run('python3', [filename, 'register', definition]);
  const { heartbeatAt } = JSON.parse(run('python3', [filename, 'heartbeat', 'agent-monitor']));
  const settings = await desktop.syncScripts({ workspaceId: 'personal', hosts: [host] });
  assert.deepEqual(settings.automations.map(rule => rule.id).sort(), ['agent-monitor', id]);
  assert.equal(settings.automations[0].action.wakeSessionId, wakeSessionId);
  assert.deepEqual((await remote.listScripts(host.id)).map(rule => rule.id).sort(), ['agent-monitor', id]);
  const agentRule = settings.automations.find(rule => rule.id === 'agent-monitor');
  assert.deepEqual(agentRule.source, { sessionId: 'source-chat', messageId: 'source-message', hostId: host.id, directory: cwd });
  assert.equal(agentRule.heartbeatAt, heartbeatAt);
  assert.equal(agentRule.heartbeatSeconds, 60);
  assert.deepEqual((await desktop.pauseUntil({ id, until: Date.now() + 60_000 })).failures, []);
  const desktopKey = require('node:crypto').createHash('sha256').update(id).digest('hex').slice(0, 32);
  const schedulerRoot = path.join(home, '.local/state/codex-pocket/scheduler');
  run('python3', [path.join(schedulerRoot, desktopKey, 'runner.py'), 'run', desktopKey]);
  assert.deepEqual((await remote.status({ ...settings.automations[0], remoteHostAlias: host.alias })).runs, []);
  assert.deepEqual((await desktop.pauseUntil({ id, until: null })).failures, []);

  for (const rule of settings.automations) {
    const { runId } = await desktop.runNow(rule.id);
    const { createHash } = require('node:crypto');
    const key = createHash('sha256').update(rule.id).digest('hex').slice(0, 32);
    const timer = path.join(home, '.config/systemd/user', 'codex-pocket-' + key + '.timer');
    if (rule.id === id) assert.match(await fs.readFile(timer, 'utf8'), /OnUnitInactiveSec=3min/);
    else await assert.rejects(fs.access(timer), { code: 'ENOENT' });
    run('python3', [path.join(home, '.local/state/codex-pocket/scheduler', key, 'runner.py'), 'run', key]);
    await desktop.refreshRemote();
    const attempt = desktop.load().runs.find(({ id }) => id === runId);
    assert.equal(attempt.status, rule.id === id ? 'succeeded' : 'failed');
    assert.equal(attempt.exitCode, rule.id === id ? 0 : 4);
    if (rule.id === id) {
      assert.equal(attempt.sessionId, wakeSessionId);
      assert.equal(attempt.resultSummary, 'monitor: literal $; value fixture-chat');
    }
  }

  const statusFile = path.join(home, 'external-status.json');
  await fs.writeFile(statusFile, JSON.stringify({ runs: [{ id: 'latest', startedAt: 150, status: 'running',
    resultSummary: 'training step 12', workflow: { workspaceId: 'personal' }, sessionId: 'fixture-chat' }] }));
  await fs.writeFile(definition, JSON.stringify({ id: 'existing-process', name: 'External runs', cwd, entry: statusFile, observer: 'json' }));
  run('python3', [filename, 'register', definition]);
  await desktop.syncScripts({ workspaceId: 'personal', hosts: [host] });
  assert.throws(() => desktop.runNow('existing-process'), /已有后台进程/);
  assert.equal(desktop.load().runs.find(({ id }) => id === 'existing-process:latest').resultSummary, 'training step 12');
  await fs.writeFile(statusFile, JSON.stringify({ runs: [{ id: 'latest', startedAt: 150, finishedAt: 200, status: 'succeeded',
    resultSummary: 'training completed' }] }));
  const refreshed = await desktop.syncScripts({ workspaceId: 'personal', hosts: [host], refresh: true });
  assert.equal(refreshed.runs.find(({ id }) => id === 'existing-process:latest').status, 'succeeded');
  await desktop.remove('existing-process');
  await fs.access(statusFile);

  const experiment = path.join(home, 'agent/runs/series/E05');
  const plan = path.join(home, 'agent/plans/series.md');
  await Promise.all([fs.mkdir(experiment, { recursive: true }), fs.mkdir(path.dirname(plan), { recursive: true })]);
  await Promise.all([
    fs.writeFile(path.join(home, 'agent/manage.py'), '# fixture'),
    fs.writeFile(path.join(experiment, '../batch.log'), 'evaluation complete'),
    fs.writeFile(path.join(experiment, '../notification.json'), JSON.stringify({ thread_id: 'a1111111-1111-4111-8111-111111111111', state: 'queued' })),
    fs.writeFile(path.join(experiment, 'progress.json'), JSON.stringify({ step: 20000, total: 20000 })),
    fs.writeFile(plan, '系列状态：待人审阅 · [系列分析](../analysis/series.md)\n'),
  ]);
  run('python3', [filename, 'watch-nnpd', cwd]);
  await desktop.syncScripts({ workspaceId: 'personal', hosts: [host] });
  const observed = desktop.load().runs.find(run => run.triggerDetail === 'series');
  assert.equal(observed.status, 'succeeded');
  assert.equal(observed.reportPath, await fs.realpath(plan));
  const source = { sessionId: wakeSessionId, hostId: host.id, directory: cwd };
  const watched = { name: 'Fixture observer', cwd, unit: 'fixture-observer.service', scriptPath: script,
    description: 'Wake the original chat on an alert', reportPath: statusFile, heartbeatSeconds: 45,
    heartbeatField: 'checked_utc', sessionId: wakeSessionId };
  const observedHeartbeat = Date.now() - 2000;
  await fs.writeFile(statusFile, JSON.stringify({ checked_utc: new Date(observedHeartbeat).toISOString() }));
  await desktop.observeService({ workspaceId: 'personal', host, service: watched, source });
  await desktop.observeService({ workspaceId: 'personal', host, service: watched, source });
  const imported = desktop.load().automations.filter(row => row.observer === 'systemd');
  assert.equal(imported.length, 1);
  assert.deepEqual(imported[0].source, source);
  assert.equal(imported[0].heartbeatAt, observedHeartbeat);
  assert.equal(imported[0].scriptPath, script);
  assert.equal(desktop.load().runs.find(row => row.automationId === imported[0].id).status, 'running');
  const systemctl = path.join(bin, 'systemctl');
  const saved = await fs.readFile(systemctl, 'utf8');
  const monitor = () => desktop.load().automations.find(row => row.id === imported[0].id);
  const status = () => desktop.load().runs.find(row => row.automationId === imported[0].id).status;
  await fs.writeFile(systemctl, '#!/bin/sh\necho "cannot contact bus" >&2\nexit 1\n');
  await desktop.refreshRemote();
  assert.match(monitor().remoteError, /cannot contact bus/);
  assert.equal(monitor().serviceMissing, undefined);
  assert.equal(status(), 'running');
  await fs.writeFile(systemctl, '#!/bin/sh\necho LoadState=not-found\n');
  await desktop.refreshRemote();
  assert.equal(monitor().serviceMissing, true);
  assert.equal(status(), 'interrupted');
  await fs.writeFile(systemctl, saved);
  await desktop.refreshRemote();
  assert.equal(monitor().serviceMissing, undefined);
  assert.equal(monitor().remoteError, undefined);
  assert.equal(status(), 'running');
  const elsewhere = createAutomationScheduler({ filename: path.join(home, 'other-desktop.json'), remoteScheduler: remote });
  scope.after(() => elsewhere.shutdown());
  assert(!(await elsewhere.syncScripts({ workspaceId: 'other', hosts: [host] })).automations.some(row => row.id === imported[0].id));
  assert.equal(observed.resultSummary, '待人审阅 · E05 20000/20000 步 · 已提交会话唤醒');
  assert.equal(observed.sessionId, 'a1111111-1111-4111-8111-111111111111');
});
