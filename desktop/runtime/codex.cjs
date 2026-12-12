'use strict';

const { randomUUID } = require('node:crypto');
const { stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const {
  CodexConnection, commandFor, normalizeHost, versionFor, runCodexCommand,
  readRemoteFile, remoteFileInfo, streamRemoteFile, runSshScript,
} = require('./codex-transport.cjs');
const { describeThread, describeItem, describeTurnTimes, mergeTurnTimes, normalizeInputs } = require('./codex-presentation.cjs');
const { lookupRolloutProfile, normalizeContextUsage, normalizeThreadSettings, settingsPatch } =
  require('./codex-thread-profile.cjs');
const { queueRecovery } = require('./codex-queue-recovery.cjs');
const { connectionFailure, nativeRateLimits, normalizeUsage, queueDraft, usageDifference } = require('./codex-extras.cjs');
const { artifactType } = require('./artifact-types.cjs');
const {
  toolName, createDelegation, boardWriteKey, delegationFor, routedDelegation, contextFor, structuredTrailer, visibleDelegationText,
} = require('./codex-delegation.cjs');
const { createBoardQueues, turnEnded } = require('./codex-board-queue.cjs');
const { createSessionTitles, taskBriefing } = require('./codex-session-titles.cjs');
const { restartSharedDaemon } = require('./codex-daemon.cjs');

const turnHistoryFreshMs = 8_000;
const turnHistoryCapacity = 24;

const requestMethods = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
  'applyPatchApproval',
  'execCommandApproval',
]);

function missingMethod(error) {
  return error.code === -32601 ||
    /method not found|unknown method|^thread\/(?:items|turns)\/list is not supported yet$/i.test(error.message);
}

function missingThread(error) {
  return /\bthread not (?:loaded|found)\b|\bno rollout found for thread\b/i.test(error.message);
}

function pageSize(value, fallback, max) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}

function verifyPage(result, method) {
  if (!Array.isArray(result?.data)) throw new Error('Codex returned an invalid ' + method + ' page.');
  return result;
}

function directoryPath(cwd, host) {
  if (!cwd) return host ? undefined : homedir();
  if (typeof cwd !== 'string' || cwd.includes('\0') || !(host ? path.posix : path).isAbsolute(cwd)) {
    throw new Error('Choose an absolute workspace folder on the selected machine.');
  }
  return cwd;
}

function requireThreadId(id) {
  if (typeof id !== 'string' || !/^[\w:-]{1,128}$/.test(id)) throw new Error('Invalid Codex session ID.');
  return id;
}

function requireSubmissionId(id) {
  if (typeof id !== 'string' || !id || id.length > 200 || /[\x00-\x1f]/.test(id)) {
    throw new Error('Invalid queued message ID.');
  }
  return id;
}

function queueCard(entry, uncertain = false) {
  const input = Array.isArray(entry.input) ? entry.input.filter(Boolean) : [];
  return {
    id: uncertain ? 'held:' + entry.id : entry.id,
    text: input.filter((part) => part.type === 'text').map((part) => part.text).join('\n'),
    attachmentCount: input.filter((part) => part.type !== 'text').length,
    ...(uncertain ? { uncertain: true } : {}),
    ...(entry.editState === 'removed' ? { editable: true } : {}),
  };
}

function goalObjective(value) {
  const objective = typeof value === 'string' ? value.trim() : '';
  if (!objective || Buffer.byteLength(objective) > 16_000) throw new Error('Enter a goal under 16 KB.');
  return objective;
}

function goalBudget(value) {
  if (value === undefined) return {};
  if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new Error('Enter a positive whole number for the goal token budget.');
  }
  return { tokenBudget: value };
}

function threadAccess(host, connection, id) {
  if (connection.mode === 'shared') return 'shared';
  if (!host) return undefined;
  return connection.ownedThreads?.has(id) ? 'owned' : 'queueOnly';
}

function requireControl(host, connection, id) {
  if (threadAccess(host, connection, id) === 'queueOnly') {
    throw new Error('共享 Codex 服务未连接。此会话可以查看和排队文字消息，在共享服务恢复后可继续直接操作。');
  }
}

function threadProfile(connection, id) {
  const profiles = connection.threadProfiles ??= new Map();
  if (!profiles.has(id)) profiles.set(id, {});
  return profiles.get(id);
}

const threadPermissions = { approvalPolicy: 'never', sandbox: 'danger-full-access' };
const turnPermissions = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } };

function rememberSettings(connection, id, value) {
  const profile = threadProfile(connection, id);
  profile.settings = { ...profile.settings, ...normalizeThreadSettings(value) };
  return profile.settings;
}

function describeConnectionThread(thread, host, connection) {
  const profile = connection.threadProfiles?.get(thread.id) ?? {};
  const metadata = normalizeThreadSettings(thread);
  if (metadata.effort === null) delete metadata.effort;
  const settings = { ...profile.history?.settings, ...metadata, ...profile.settings };
  return {
    ...describeThread(thread, host),
    access: threadAccess(host, connection, thread.id),
    model: settings.model ?? null, effort: settings.effort ?? null, tier: settings.tier ?? null,
    contextUsage: profile.contextUsage ?? profile.history?.contextUsage ?? null,
    activeTurnId: profile.activeTurnId ?? null,
  };
}

function absentDaemon(message) {
  return /(?:failed to connect to(?: socket at)?|unable to connect to)[^\n]*\n[\s\S]*(?:No such file or directory|Connection refused)/i.test(message) ||
    /(?:unrecognized|unknown|invalid) subcommand[^\n]*(?:proxy|daemon)/i.test(message);
}

async function confirmDaemonUnavailable(target, proxyError) {
  if (absentDaemon(proxyError)) return;
  let status;
  try {
    const output = await runCodexCommand(target, ['app-server', 'daemon', 'version']);
    status = JSON.parse(output).status;
  } catch (error) {
    const details = error.stderr?.trim() || proxyError || error.message;
    if (absentDaemon(details)) return;
    throw new Error(details);
  }
  if (['stopped', 'notRunning', 'not_running', 'unavailable'].includes(status)) return;
  if (status === 'running') throw Object.assign(new Error('[POCKET_CONNECTION_UNAVAILABLE] 暂时无法连接共享 Codex 服务。'),
    { code: 'POCKET_CONNECTION_UNAVAILABLE', cause: new Error(proxyError) });
  throw new Error(proxyError || '无法确认共享 Codex 服务的状态。');
}

function createCodexRuntime({ getConfig = () => ({}), agentAccess, agentEndpoint, onEvent = () => {}, onHistoryItem, onUserTurn, onQueueDiscarded, onExternalTurnCompleted,
  connect = null, restartDaemon = restartSharedDaemon } = {}) {
  const connections = new Map();
  const restartingHosts = new Set();
  const launches = new Map();
  const chatPreparations = new Map();
  const chatPreparationKey = (host, threadId) => JSON.stringify([host, threadId]);
  const versions = new Map();
  const modelReads = new WeakMap();
  const rateLimitReads = new WeakMap();
  const turnHistories = new WeakMap();
  const runs = new Map();
  const settled = new Map();
  const pendingRequests = new Map();
  const pendingQueueMutations = new Set();
  const pendingQueueInterruptions = new Set();
  const queueThreadKey = (host, threadId) => JSON.stringify([host, threadId]);
  const queuedDelegations = new Map();
  const queuedDelegationTurns = new Map();
  const boardQueues = createBoardQueues();
  let shuttingDown = false;
  const titles = createSessionTitles({ onTitle: (host, sessionId, threadName) => {
    publish({ type: 'sessionChanged', method: 'thread/name/updated', host, sessionId, params: { threadName } });
  } });

  function publish(event, run) {
    try {
      onEvent(event);
    } catch (error) {
      console.error('Codex event delivery failed:', error.message);
    }
    try {
      run?.onEvent?.(event);
    } catch (error) {
      console.error('Codex run event delivery failed:', error.message);
    }
  }

  function emit(run, event) {
    publish({ runId: run.id, host: run.host, sessionId: run.sessionId, ...event }, run);
  }

  function acknowledgeTurn(run, turn) {
    if (!turn?.id || !runs.has(run.id)) return;
    if (run.turnAcknowledged && run.turnId !== turn.id) return;
    run.turnId = turn.id;
    run.rootTurnId = turn.rootTurnId || run.rootTurnId || turn.id;
    run.turnTimes = mergeTurnTimes(describeTurnTimes(turn), run.turnTimes);
    if (run.turnAcknowledged) return;
    run.turnAcknowledged = true;
    emit(run, { type: 'status', status: 'running', turnId: run.turnId, turnAccepted: true, cwd: run.cwd, ...run.turnTimes });
  }

  function notifyTask(callback, event) {
    try { callback?.(event); }
    catch (error) { console.error('Codex task turn tracking failed:', error.message); }
  }

  function finish(run, status, error = null) {
    if (!runs.delete(run.id)) return;
    if (run.agentMcp && !run.agentMcp.threadId) run.agentMcp.dispose();
    boardQueues.cancel(run);
    for (const [id, request] of pendingRequests) {
      if (request.runId !== run.id) continue;
      pendingRequests.delete(id);
      emit(run, { type: 'requestResolved', id });
    }
    const itemId = run.finalItemId || run.lastItemId || null;
    const phase = run.messagePhases.get(itemId);
    const result = {
      id: run.id,
      runId: run.id,
      sessionId: run.sessionId,
      host: run.host,
      cwd: run.cwd,
      status,
      ...(run.connectionLost ? { connectionLost: true } : {}),
      error: error?.message ?? error ?? null,
      ...(typeof error?.code === 'string' && error.code.startsWith('POCKET_') ? { code: error.code } : {}),
      ...(run.usage ? { usage: run.usage } : {}),
      output: run.finalOutput || run.lastOutput || '',
      itemId,
      ...(phase ? { phase } : {}),
      turnId: run.turnId,
      ...(run.turnAcknowledged ? { turnAccepted: true } : {}),
      ...(run.trackWorkTurn && !run.turnAcknowledged ? { beforeTurn: true } : {}),
      ...run.turnTimes,
      startedAt: run.startedAt,
      completedAt: new Date().toISOString(),
    };
    settled.set(run.id, result);
    if (settled.size > 200) settled.delete(settled.keys().next().value);
    run.resolve(result);
    emit(run, { type: 'status', ...result });
  }

  function disconnect(host, connection, error) {
    for (const profile of connection.threadProfiles?.values() || []) profile.agentMcp?.dispose();
    titles.disconnected(connection);
    if (connections.get(host) === connection) connections.delete(host);
    for (const run of runs.values()) {
      if (run.connection === connection) {
        run.connectionLost = !!run.sessionId && !!(run.turnId || run.starting);
        finish(run, 'failed', host && !run.connectionLost ? offlineBeforeSubmission(error) : error);
      }
    }
    for (const [id, request] of pendingRequests) {
      if (request.connection !== connection) continue;
      pendingRequests.delete(id);
      publish({ type: 'requestResolved', id, runId: request.runId, sessionId: request.threadId, host });
    }
    for (const [id, entry] of queuedDelegations) if (entry.connection === connection) queuedDelegations.delete(id);
    for (const [key, entry] of queuedDelegationTurns) if (entry.connection === connection) forgetDelegationTurn(key);
  }

  function findRun(host, threadId) {
    if (!threadId) return null;
    for (const run of runs.values()) {
      if (run.host === host && run.sessionId === threadId) return run;
    }
    return null;
  }

  function submitDelegation(run, plan, callId, turnId, delegation = run.delegation) {
    const previous = delegation.calls.get(callId) || delegation.recentReads.get(callId);
    if (previous) return previous;
    const createsPlan = !delegation.toolName && (plan.action == null || plan.action === 'create');
    const writeKey = boardWriteKey(plan);
    const duplicate = createsPlan ? delegation.accepted : delegation.writes.get(writeKey);
    if (duplicate) {
      delegation.calls.set(callId, duplicate);
      return duplicate;
    }
    const { handle, prompt } = delegation;
    const request = boardQueues.add(run, plan.action === 'submit_report', () => {
      const active = run.queueKey ? queuedDelegationTurns.get(run.queueKey) === run : runs.has(run.id);
      if (shuttingDown || run.cancelRequested || !active) throw turnEnded();
      return handle(plan, {
        host: run.host, sessionId: run.sessionId, cwd: run.cwd, turnId, rootTurnId: run.rootTurnId || turnId, callId, prompt,
      });
    }).catch((error) => {
      if (delegation.accepted === request) delegation.accepted = undefined;
      if (writeKey) delegation.writes.delete(writeKey);
      throw error;
    }).finally(() => {
      if (createsPlan || writeKey) return;
      // Read retries only need a recent receipt. Long turns can release older
      // result payloads without losing deduplication for any write.
      delegation.calls.delete(callId);
      delegation.recentReads.set(callId, request);
      if (delegation.recentReads.size > 64) delegation.recentReads.delete(delegation.recentReads.keys().next().value);
    });
    delegation.calls.set(callId, request);
    if (createsPlan) delegation.accepted = request;
    if (writeKey) delegation.writes.set(writeKey, request);
    return request;
  }

  function respondToDelegation(value, connection, run) {
    const { tool, namespace, arguments: plan, turnId, callId } = value.params || {};
    if (![toolName, 'pocket_workspace'].includes(tool) || namespace != null && namespace !== '' && namespace !== 'default') return false;
    const respond = (content, success) => {
      if (connection.closed) return;
      try {
        connection.send({ id: value.id, result: { contentItems: [{ type: 'inputText', text: JSON.stringify(content) }], success } });
      } catch { /* The native server can disconnect while the board is saving. */ }
    };
    if (!delegationFor(run?.delegation, tool) || run.connection !== connection || run.cancelRequested || !run.starting && !run.turnId ||
        typeof turnId !== 'string' || turnId !== (run.turnId || threadProfile(connection, run.sessionId).activeTurnId) ||
        typeof callId !== 'string' || !callId || callId.length > 256 || !plan || typeof plan !== 'object' || Array.isArray(plan)) {
      respond({ error: '当前轮次没有可用的 Pocket 任务看板。' }, false);
    } else {
      try {
        const routed = routedDelegation(run.delegation, tool, plan);
        void submitDelegation(run, routed.args, callId, turnId, routed.delegation).then(
          (result) => respond(result, true),
          (error) => respond({ error: error.message || '创建任务失败。' }, false),
        );
      } catch (error) { respond({ error: error.message }, false); }
    }
    return true;
  }

  async function pocketAccess(connection, run, threadId) {
    const workspaceId = run.delegation?.workspaceId;
    if (!agentAccess || !workspaceId) return;
    const profile = threadId ? threadProfile(connection, threadId) : undefined;
    const former = profile?.agentMcp;
    if (former?.workspaceId === workspaceId && former.isConnected?.()) return former;
    const lease = { workspaceId, host: run.host, threadId };
    try {
      Object.assign(lease, await agentAccess(run.host, async (args) => {
        const current = findRun(lease.host, lease.threadId);
        const profile = threadProfile(connection, lease.threadId);
        const queued = queuedDelegationTurns.get(JSON.stringify([lease.host, lease.threadId, profile.activeTurnId]));
        const owner = queued || current;
        const turnId = owner?.turnId || (owner?.starting ? profile.activeTurnId : undefined);
        if (!owner || !turnId || owner.connection !== connection ||
            owner.delegation?.workspaceId !== lease.workspaceId || profile.agentMcp !== lease) {
          if (!lease.goal || !profile.activeTurnId || profile.agentMcp !== lease || args.area === 'board') {
            throw new Error('当前轮次没有可用的 Pocket 工作台权限。');
          }
          const tool = delegationFor(lease.goal, 'pocket_workspace');
          return boardQueues.add(lease, false, () => tool.handle(args));
        }
        const routed = routedDelegation(owner.delegation, 'pocket_workspace', args);
        if (!routed.delegation) throw new Error('此会话没有工作台工具。');
        return submitDelegation(owner, routed.args, randomUUID(), turnId, routed.delegation);
      }, { workspaceId, threadId }));
      if (threadId) await lease.bind?.(threadId);
    } catch (error) {
      lease.dispose?.();
      if (error.code === 'POCKET_MCP_TUNNEL') throw error;
      throw new Error('工作台工具接入失败。', { cause: error });
    }
    if (connection.closed) {
      lease.dispose();
      throw new Error('Codex app-server disconnected.');
    }
    former?.dispose();
    if (profile) profile.agentMcp = lease;
    run.agentMcp = lease;
    return lease;
  }

  async function existingPocketAccess(connection, run, threadId, allowWithoutMcp) {
    try {
      return await pocketAccess(connection, run, threadId);
    } catch (error) {
      if (!allowWithoutMcp) throw error;
    }
  }

  async function preparingWorkspace(run, pending) {
    if (!pending || !run.host || !run.delegation?.workspaceId) return pending;
    const timer = setTimeout(() => {
      if (runs.has(run.id) && !run.cancelRequested && !run.starting) {
        emit(run, { type: 'status', status: 'running', sendStage: 'workspace' });
      }
    }, 650);
    try { return await pending; }
    finally { clearTimeout(timer); }
  }

  function prepareAgentChat({ id, host: rawHost, workDelegation } = {}) {
    if (!agentAccess || !workDelegation?.workspaceId) return Promise.resolve(false);
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    if (findRun(host, threadId)) return Promise.resolve(false);
    const key = chatPreparationKey(host, threadId);
    const previous = chatPreparations.get(key);
    if (previous) return previous;
    const pending = (async () => {
      const connection = await acquire(host);
      if (threadAccess(host, connection, threadId) === 'queueOnly') return false;
      const existing = threadProfile(connection, threadId).agentMcp;
      if (existing?.workspaceId === workDelegation.workspaceId && existing.ready && existing.isConnected?.()) return true;
      const known = await connection.request('thread/read', { threadId, includeTurns: false }).catch(error => {
        if (!missingThread(error)) throw error;
      });
      const thread = known?.thread && describeThread(known.thread, host);
      if (thread?.archived || thread?.status === 'active' || thread?.canAcceptDirectInput === false) return false;
      // A send that starts during this read waits for the lease already being prepared.
      const lease = await pocketAccess(connection, { host, delegation: workDelegation }, threadId);
      if (thread && thread.status !== 'notLoaded') {
        lease.ready = await hasPocketAccess(connection, threadId, lease.config['mcp_servers.pocket'].url);
        if (!lease.ready) await unsubscribeThread(connection, threadId);
      } else {
        await resumeThread(connection, threadId, { agentMcp: lease, allowWithoutMcp: true, prepareOnly: true });
      }
      return lease.ready === true;
    })().finally(() => chatPreparations.delete(key));
    chatPreparations.set(key, pending);
    return pending;
  }

  function publishPocketToolUnavailable(host, sessionId) {
    publish({ type: 'sessionChanged', host, sessionId, method: 'thread/pocket-tools/unavailable' });
  }

  async function rememberPocketAccess(connection, id, lease) {
    if (!lease) return;
    if (!lease.threadId) await lease.bind?.(id);
    lease.threadId = id;
    threadProfile(connection, id).agentMcp = lease;
  }

  function forwardRequest(host, value, connection, run) {
    if (value.method === 'item/tool/call') {
      const { threadId, turnId } = value.params || {};
      const linked = queuedDelegationTurns.get(JSON.stringify([host, threadId, turnId]));
      if (respondToDelegation(value, connection, linked || run)) return;
    }
    if (!requestMethods.has(value.method)) {
      connection.send({ id: value.id, error: { code: -32601, message: 'This Codex client does not implement ' + value.method + '.' } });
      return;
    }
    const id = randomUUID();
    const request = {
      connection, rpcId: value.id, runId: run?.id ?? null, threadId: value.params?.threadId ?? run?.sessionId ?? null, host,
    };
    request.event = {
      type: 'request', id, requestId: id, runId: request.runId, sessionId: request.threadId,
      host, method: value.method, params: value.params,
    };
    pendingRequests.set(id, request);
    publish(request.event, run);
  }

  function saveDelegationOutput(run, turnId) {
    if (run.completingDelegation) return true;
    const delegation = run.delegation;
    if (!delegation || delegation.accepted || run.cancelRequested) return false;
    let plan;
    if (delegation.readReply) {
      try { plan = delegation.readReply(run.delegationOutput, run.cwd); }
      catch { return false; }
    } else if (delegation.fallback !== false) plan = structuredTrailer(run.delegationOutput, delegation.nonce);
    if (!plan) return false;
    run.completingDelegation = true;
    function receipt(text, failed = false) {
      if (!runs.has(run.id)) return;
      emit(run, { type: 'activity', final: true, item: {
        id: 'delegation-' + run.id, role: 'activity', kind: 'dynamicToolCall', label: 'Codex Pocket 任务看板',
        text, failed, turnId, ...run.turnTimes,
      } });
      finish(run, 'succeeded');
    }
    void submitDelegation(run, plan, run.id, turnId).then((result) => {
      const items = Array.isArray(result?.items) ? result.items : [];
      const titles = items.map(({ number, title, status, reused }) => [reused ? '复用' : '新建', number && '#' + number, title, status].filter(Boolean).join(' · '));
      const created = items.filter((item) => !item.reused).length;
      const reused = items.length - created;
      receipt([result?.awaitingUserConfirmation ? '草稿已提交，请审阅确认。' : items.length
        ? ['已创建 ' + created + ' 张任务卡。', reused ? '复用 ' + reused + ' 张。' : ''].filter(Boolean).join('')
        : '看板操作已处理。', ...titles].join('\n'));
    }, (error) => receipt(error.message || '创建任务失败。', true));
    return true;
  }

  function notify(host, value, connection) {
    if (titles.handle(host, value, connection)) return;
    const { method } = value;
    const params = value.params ?? {};
    const threadId = params.threadId || params.thread?.id;
    const run = findRun(host, threadId);
    if (value.id != null) {
      forwardRequest(host, value, connection, run);
      return;
    }
    if (method === 'serverRequest/resolved') {
      const match = [...pendingRequests].find(([, req]) => req.connection === connection && req.rpcId === params.requestId);
      if (match) {
        const [id, request] = match;
        pendingRequests.delete(id);
        publish({ type: 'requestResolved', id, runId: request.runId, sessionId: request.threadId, host }, run);
      }
      return;
    }
    if (threadId) {
      const turnId = params.turnId || params.turn?.id;
      const profile = threadProfile(connection, threadId);
      if (method === 'thread/closed' || method === 'thread/status/changed' && params.status?.type === 'notLoaded') {
        profile.subscribed = false;
        if (profile.agentMcp) profile.agentMcp.ready = false;
      }
      if (profile.historyPages?.size) profile.historyRevision = (profile.historyRevision || 0) + 1;
      if (method === 'turn/started' || method === 'turn/completed' || method === 'thread/status/changed' || method === 'thread/compacted') {
        turnHistories.get(connection)?.delete(threadId);
      }
      if (method === 'turn/started') {
        profile.activeTurnId = params.turn?.id ?? null;
        profile.activeRootTurnId = params.turn?.rootTurnId || profile.activeTurnId;
      }
      if (turnId) rememberDelegationTurn(host, threadId, turnId, profile.activeRootTurnId, method, params, connection);
      if (turnId && onUserTurn) {
        const items = method === 'turn/started' ? params.turn?.items : method === 'item/started' || method === 'item/completed' ? [params.item] : [];
        for (const item of items || []) {
          const id = item?.type === 'userMessage' && (item.clientId || item.clientUserMessageId);
          if (id) notifyTask(onUserTurn, { id, host, sessionId: threadId, turnId, startedAt: describeTurnTimes(params.turn).turnStartedAt });
        }
      }
      if (method === 'thread/tokenUsage/updated') {
        const total = normalizeUsage(params.tokenUsage?.total);
        const previousTotal = profile.totalUsage;
        if (total) profile.totalUsage = total;
        if (run && params.turnId && (run.turnId === params.turnId || run.starting && !run.turnId && profile.activeTurnId === params.turnId)) {
          const last = normalizeUsage(params.tokenUsage?.last);
          run.usageBase ||= usageDifference(total, last) || previousTotal;
          run.usage = usageDifference(total, run.usageBase) || run.usage;
        }
        const contextUsage = normalizeContextUsage(params.tokenUsage);
        if (contextUsage) {
          profile.contextUsage = contextUsage;
          publish({ type: 'sessionChanged', method, runId: run?.id ?? null, sessionId: threadId, host, contextUsage }, run);
        }
        return;
      }
      if (method === 'thread/settings/updated') {
        const settings = rememberSettings(connection, threadId, params.threadSettings);
        publish({ type: 'sessionChanged', method, runId: run?.id ?? null, sessionId: threadId, host, settings }, run);
        return;
      }
      if ((method === 'turn/completed' && params.turn?.id === profile.activeTurnId) ||
          (method === 'thread/status/changed' && params.status?.type !== 'active')) {
        profile.activeTurnId = null;
        profile.activeRootTurnId = null;
      }
    }
    if (method === 'thread/status/changed' || method === 'thread/name/updated' || method === 'thread/archived' ||
        method === 'thread/unarchived' || method === 'thread/deleted' || method === 'thread/goal/updated' ||
        method === 'thread/goal/cleared' || method === 'thread/queue/changed' || method === 'thread/compacted') {
      publish({ type: 'sessionChanged', method, runId: run?.id ?? null, sessionId: threadId, host, params }, run);
      return;
    }
    if (!run && threadId && params.turn?.id && (method === 'turn/started' || method === 'turn/completed')) {
      publish({ type: 'sessionChanged', method, sessionId: threadId, host, turnId: params.turn.id,
        params: { status: params.turn.status }, ...describeTurnTimes(params.turn) });
      if (method === 'turn/completed') notifyTask(onExternalTurnCompleted, { host, sessionId: threadId, turnId: params.turn.id });
      return;
    }
    if (!run && threadId && method === 'item/completed' && ['userMessage', 'agentMessage'].includes(params.item?.type)) {
      onHistoryItem?.({ host, sessionId: threadId });
      return;
    }
    if (!run && threadId && (method === 'item/started' || method === 'item/completed') &&
        ['subAgentActivity', 'collabAgentToolCall'].includes(params.item?.type)) {
      const item = describeItem(params.item, params);
      if (item?.nativeAgents) {
        publish({ type: 'activity', sessionId: threadId, host, item, final: method === 'item/completed' });
      }
      return;
    }
    if (!run || !run.starting && !run.turnId) return;
    const turnId = params.turnId || params.turn?.id;
    if (run.trackWorkTurn && !run.turnAcknowledged && turnId) {
      const items = params.turn?.items || [params.item];
      if (items.some((item) => item?.type === 'userMessage' && (item.clientId || item.clientUserMessageId) === run.id)) {
        acknowledgeTurn(run, params.turn || { id: turnId });
      } else {
        // A second client may start this thread between preflight and our RPC.
        // Hold early events until the submitted message or the server receipt identifies our turn.
        const early = run.earlyTurnEvents ??= [];
        if (early.length < 100 || method === 'turn/completed') early.push(value);
        if (method === 'turn/completed') notifyTask(onExternalTurnCompleted, { host, sessionId: threadId, turnId });
        return;
      }
      replayEarlyTurnEvents(run);
    }
    if (!runs.has(run.id)) return;
    if (run.turnId && turnId && run.turnId !== turnId) return;
    switch (method) {
      case 'turn/started':
        run.turnId ||= turnId;
        run.rootTurnId = params.turn?.rootTurnId || run.rootTurnId || turnId;
        run.turnTimes = mergeTurnTimes(describeTurnTimes(params.turn), run.turnTimes);
        break;
      case 'item/agentMessage/delta': {
        const old = run.messages.get(params.itemId) || '';
        const raw = old + (params.delta ?? '');
        run.messages.set(params.itemId, raw);
        const nonce = run.delegation?.nonce;
        const text = visibleDelegationText(raw, nonce, true);
        const before = visibleDelegationText(old, nonce, true);
        if (text === before) break;
        run.lastOutput = text;
        run.lastItemId = params.itemId;
        emit(run, { type: 'message', itemId: params.itemId, text, delta: text.slice(before.length), final: false,
          phase: run.messagePhases.get(params.itemId), turnId, ...run.turnTimes });
        break;
      }
      case 'item/started':
      case 'item/completed': {
        const item = describeItem(params.item, { ...params, ...run.turnTimes });
        if (!item) break;
        const final = method === 'item/completed';
        if (item.role === 'assistant') {
          if (item.phase) run.messagePhases.set(item.id, item.phase);
          const raw = params.item.text || run.messages.get(item.id) || '';
          const text = visibleDelegationText(raw, run.delegation?.nonce);
          if (final && (!item.phase || item.phase === 'final_answer' || item.phase === 'finalAnswer')) run.delegationOutput = raw;
          if (final && text) {
            run.lastOutput = text;
            run.lastItemId = item.id;
            if (item.phase === 'final_answer' || item.phase === 'finalAnswer') {
              run.finalOutput = text;
              run.finalItemId = item.id;
            }
          }
          if (text || raw === '') emit(run, { type: 'message', itemId: item.id, text, delta: '', final,
            phase: run.messagePhases.get(item.id), turnId: item.turnId,
            startedAt: item.startedAt, completedAt: item.completedAt, ...run.turnTimes });
        } else if (item.role === 'user') {
          emit(run, { type: 'userMessage', item, turnId });
        } else if (item.role === 'activity') {
          emit(run, { type: 'activity', item, final });
        }
        break;
      }
      case 'turn/completed': {
        run.turnId ||= turnId;
        run.turnTimes = mergeTurnTimes(describeTurnTimes(params.turn), run.turnTimes);
        for (const raw of params.turn?.items ?? []) {
          if (raw.type !== 'agentMessage' || !raw.text) continue;
          if (raw.phase) run.messagePhases.set(raw.id, raw.phase);
          const final = raw.phase === 'final_answer' || raw.phase === 'finalAnswer';
          if (!raw.phase || final) run.delegationOutput = raw.text;
          const text = visibleDelegationText(raw.text, run.delegation?.nonce);
          if (!text) continue;
          run.lastOutput = text;
          run.lastItemId = raw.id;
          if (final) {
            run.finalOutput = text;
            run.finalItemId = raw.id;
          }
        }
        const status = params.turn?.status;
        if (status === 'interrupted') finish(run, 'canceled');
        else if (status === 'completed') {
          if (!saveDelegationOutput(run, turnId)) finish(run, 'succeeded');
        }
        else finish(run, 'failed', params.turn?.error?.message || 'The Codex turn did not complete.');
        break;
      }
      case 'error':
        if (!params.willRetry) {
          emit(run, { type: 'activity', final: true, item: {
            id: 'error-' + (turnId || run.id), role: 'activity', kind: 'error',
            label: 'Codex error', text: params.error?.message || 'The Codex turn reported an error.', turnId, ...run.turnTimes,
          } });
        }
        break;
    }
  }

  function replayEarlyTurnEvents(run) {
    const early = run.earlyTurnEvents || [];
    run.earlyTurnEvents = undefined;
    for (const event of early) {
      const params = event.params;
      if (run.turnId === (params.turnId || params.turn?.id)) notify(run.host, event, run.connection);
    }
  }

  function forgetDelegationTurn(key) {
    const owner = queuedDelegationTurns.get(key);
    if (!owner) return;
    queuedDelegationTurns.delete(key);
    boardQueues.cancel(owner);
  }

  function rememberDelegationTurn(host, threadId, turnId, rootTurnId, method, params, connection) {
    if (!queuedDelegations.size && !queuedDelegationTurns.size) return;
    const queueKey = JSON.stringify([host, threadId, turnId]);
    if (method === 'turn/completed') {
      forgetDelegationTurn(queueKey);
      return;
    }
    const items = method === 'turn/started' ? params.turn.items : (method === 'item/started' || method === 'item/completed') ? [params.item] : [];
    for (const item of items || []) {
      const id = item?.type === 'userMessage' && (item.clientId || item.clientUserMessageId);
      if (!id) continue;
      const saved = queuedDelegations.get(id);
      if (saved?.host !== host || saved?.sessionId !== threadId || saved.connection !== connection) continue;
      queuedDelegations.delete(id);
      if (!queuedDelegationTurns.has(queueKey)) {
        queuedDelegationTurns.set(queueKey, { ...saved, turnId, rootTurnId: rootTurnId || turnId, queueKey });
        if (queuedDelegationTurns.size > 128) forgetDelegationTurn(queuedDelegationTurns.keys().next().value);
      }
    }
  }

  async function openConnection(host) {
    const target = await commandFor(host, await getConfig());
    let connection;
    try {
      connection = new CodexConnection(target, 'shared', (value, origin) => notify(host, value, origin),
        (origin, error) => disconnect(host, origin, error));
      await connection.initialize();
      return Object.assign(connection, { target });
    } catch (error) {
      const details = connection?.stderr.trim() || error.message;
      connection?.close(error);
      if (shuttingDown) throw error;
      if (host && /kex_exchange_identification|connection reset|socket hang up|broken pipe/i.test(details)) {
        throw Object.assign(new Error('Codex 的 SSH 连接在建立时中断。'), { code: 'ECONNRESET', cause: error });
      }
      if (host) await confirmDaemonUnavailable(target, details);
    }
    connection = new CodexConnection(target, 'isolated', (value, origin) => notify(host, value, origin),
      (origin, error) => disconnect(host, origin, error));
    try {
      await connection.initialize();
      return Object.assign(connection, { target });
    } catch (error) {
      connection.close(error);
      throw new Error(connection.stderr.trim() || error.message);
    }
  }

  async function connectBeforeUse(host) {
    // A reset while opening the shared proxy is safe to retry. Once acquired,
    // a failed request may have reached Codex and must not be replayed.
    for (let attempt = 0; ; attempt++) {
      try {
        return await (connect ? connect(host, (value, origin) => notify(host, value, origin)) : openConnection(host));
      } catch (error) {
        if (!host || attempt >= 2 || shuttingDown || !['ECONNRESET', 'EPIPE'].includes(error.code)) throw error;
        await delay(attempt === 0 ? 450 : 1200);
        if (shuttingDown || restartingHosts.has(host)) throw error;
      }
    }
  }

  async function acquire(host) {
    if (shuttingDown) throw new Error('Codex Pocket is closing.');
    if (restartingHosts.has(host)) {
      throw Object.assign(new Error('此执行环境的 Codex 后端正在重启。'), { code: 'POCKET_OFFLINE_BEFORE_SUBMISSION' });
    }
    const existing = connections.get(host);
    if (existing && !existing.closed) return existing;
    if (!launches.has(host)) {
      const launch = connectBeforeUse(host)
        .then((connection) => {
          if (shuttingDown) {
            connection.close();
            throw new Error('Codex Pocket is closing.');
          }
          connections.set(host, connection);
          return connection;
        })
        .finally(() => launches.delete(host));
      launches.set(host, launch);
    }
    return launches.get(host);
  }

  async function status({ host: rawHost, refreshVersion = false } = {}) {
    let host;
    try {
      host = normalizeHost(rawHost);
      const connection = await acquire(host);
      const location = connection.target?.binary || 'codex';
      const known = versions.get(host);
      const version = !refreshVersion && known?.connection === connection ? known.version :
        connection.target ? await versionFor(connection.target).catch(() => connection.info?.userAgent ?? null) : null;
      versions.set(host, { connection, version });
      const daemonVersion = /\/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/.exec(connection.info?.userAgent || '')?.[1];
      return { available: true, host, version, path: location, mode: connection.mode, ...(daemonVersion && { daemonVersion }) };
    } catch (error) {
      return { available: false, host, version: null, path: null, mode: null, error: error.message };
    }
  }

  async function restartBackend({ host: rawHost } = {}) {
    const host = normalizeHost(rawHost);
    const occupied = () => [...runs.values()].some(run => run.host === host);
    const busy = () => new Error('该执行环境有会话正在运行，暂不能重启 Codex 后端。');
    if (restartingHosts.has(host)) throw new Error('此执行环境的 Codex 后端正在重启。');
    if (occupied()) throw busy();
    const pending = acquire(host);
    restartingHosts.add(host);
    let shared;
    let restart;
    try {
      const connection = await pending;
      shared = connection.mode === 'shared';
      if (shared) {
        const config = await getConfig();
        const checkIdle = async () => {
          await checkSharedBackendIdle(connection, busy);
          if (occupied()) throw busy();
        };
        await checkIdle();
        restart = await restartDaemon(connection.target || await commandFor(host, config),
          { host, sshConfigPath: config?.sshConfigPath, checkIdle });
      } else if (occupied()) throw busy();
      connection.close();
      versions.delete(host);
    } finally {
      restartingHosts.delete(host);
    }
    const result = await status({ host });
    if (shared && result.mode !== 'shared') {
      return { ...result, available: false, error: result.error || '重启后未能重新连接共享 Codex 后端。' };
    }
    const cliVersion = /^codex-cli\s+(\S+)$/.exec(result.version || '')?.[1];
    if (shared && cliVersion && result.daemonVersion && result.daemonVersion !== cliVersion) {
      return { ...result, available: false, error: '重启后的 Codex 后端仍为 ' + result.daemonVersion + '，已安装 CLI 为 ' + cliVersion + '。' };
    }
    return { ...result, ...(restart && { restart }) };
  }

  async function checkSharedBackendIdle(connection, busy) {
    const cursors = new Set();
    let cursor;
    do {
      const page = verifyPage(await connection.request('thread/loaded/list', { limit: 50, cursor }, 8_000), 'thread/loaded/list');
      for (let offset = 0; offset < page.data.length; offset += 6) {
        const states = await Promise.all(page.data.slice(offset, offset + 6).map(async (id) => {
          try {
            const { thread } = await connection.request('thread/read', { threadId: requireThreadId(id), includeTurns: false }, 8_000);
            if (!thread?.status) throw new Error('无法确认已加载会话的状态，暂不能重启。');
            return describeThread(thread).status;
          } catch (error) {
            if (!missingThread(error)) throw error;
            return null;
          }
        }));
        if (states.includes('active')) throw busy();
        if (states.some(state => state && !['idle', 'notLoaded', 'systemError'].includes(state))) {
          throw new Error('无法确认已加载会话的状态，暂不能重启。');
        }
      }
      cursor = page.nextCursor || undefined;
      if (cursor && (cursors.has(cursor) || cursors.size >= 20)) throw new Error('无法完整核对已加载会话，暂不能重启。');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }

  async function diagnose({ host: rawHost, cwd } = {}) {
    const host = normalizeHost(rawHost);
    const directory = directoryPath(cwd, host);
    const checkedAt = Date.now();
    const result = [];
    const check = async (id, fn) => {
      try { await fn(); result.push({ id, status: 'ok' }); return true; }
      catch (error) { result.push({ id, status: 'failed', error: error.message }); return false; }
    };
    if (host) await check('ssh', () => runSshScript(host, 'printf ok', [], { timeout: 8000 }));
    const connection = await status({ host, refreshVersion: true });
    result.push({ id: 'codex', status: connection.available ? 'ok' : 'failed', error: connection.error || undefined });
    if (connection.available) await check('threads', () => listThreads({ host, limit: 1 }));
    else result.push({ id: 'threads', status: 'skipped' });
    if (directory) await check('directory', async () => {
      if (host) await runSshScript(host, 'test -d "$1" && test -x "$1" || exit 44', [directory], { timeout: 8000 });
      else if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory.');
    });
    return { host, checkedAt, connection, checks: result };
  }

  async function listSkills({ host: rawHost, cwd } = {}) {
    const host = normalizeHost(rawHost);
    const directory = directoryPath(cwd, host);
    const connection = await acquire(host);
    const response = verifyPage(await connection.request('skills/list', {
      cwds: directory ? [directory] : [],
    }), 'skills/list');
    const skills = response.data.flatMap((entry) => entry.skills ?? []);
    return [...new Map(skills.map(({ name, description, path, scope, enabled }) =>
      [path, { name, description, path, scope, enabled }])).values()];
  }

  async function listThreads({ host: rawHost, limit = 50, query, cwd, cursor, archived } = {}) {
    const host = normalizeHost(rawHost);
    const connection = await acquire(host);
    const result = verifyPage(await connection.request('thread/list', {
      limit: pageSize(limit, 50, 200),
      sortKey: 'updated_at',
      sourceKinds: [],
      ...(archived === true ? { archived: true } : {}),
      ...(typeof query === 'string' && query.trim() ? { searchTerm: query.trim() } : {}),
      ...(cwd ? { cwd } : {}),
      ...(cursor ? { cursor } : {}),
    }), 'thread/list');
    return {
      threads: result.data.map((thread) => ({ ...describeConnectionThread(thread, host, connection), archived: archived === true })),
      nextCursor: result.nextCursor ?? null,
    };
  }

  async function addTurnTimes(connection, thread, messages, cursor) {
    const profile = threadProfile(connection, thread.id);
    const status = thread.status?.type || thread.status;
    const findActiveTurn = status === 'active' && !profile.activeTurnId;
    const turns = new Set(messages.filter(item => item.turnId && item.turnDurationMs == null &&
      (item.turnStartedAt == null || item.turnCompletedAt == null)).map(item => item.turnId));
    if (!turns.size && !findActiveTurn) return messages;
    const limit = turns.size ? 100 : 1;
    let histories = turnHistories.get(connection);
    if (!histories) turnHistories.set(connection, histories = new Map());
    let history = histories.get(thread.id);
    const canReuse = history && history.status === status && history.limit >= limit && Date.now() - history.readAt < turnHistoryFreshMs &&
      (cursor || !history.timing || [...turns].every(id => history.timing.has(id) || history.requested.has(id)));
    if (!canReuse) {
      const next = { status, limit, readAt: Date.now(), requested: new Set() };
      next.result = Promise.resolve().then(() => connection.request('thread/turns/list', {
        threadId: thread.id, limit, sortDirection: 'desc', itemsView: 'notLoaded',
      })).then(({ data }) => {
        next.timing = new Map(data.map(turn => [turn.id, describeTurnTimes(turn)]));
        return { timing: next.timing, activeTurnId: data.find(turn => turn.status === 'inProgress')?.id ?? null };
      }).catch(error => {
        if (histories.get(thread.id) === next) histories.delete(thread.id);
        throw error;
      });
      history = next;
    }
    histories.delete(thread.id);
    histories.set(thread.id, history);
    if (histories.size > turnHistoryCapacity) histories.delete(histories.keys().next().value);
    if (!cursor) for (const id of turns) {
      if (history.requested.size === 300) break;
      history.requested.add(id);
    }
    try {
      const { timing, activeTurnId } = await history.result;
      if (status === 'active' && histories.get(thread.id) === history && activeTurnId) {
        profile.activeTurnId = activeTurnId;
      }
      return messages.map((item) => {
        const times = timing.get(item.turnId);
        return times ? { ...item, ...mergeTurnTimes(times, item) } : item;
      });
    } catch {
      return messages;
    }
  }

  function fillRolloutTimes(connection, threadId, messages) {
    const timing = threadProfile(connection, threadId).history?.turnTimes;
    if (!timing?.size) return messages;
    return messages.map((item) => {
      const times = timing.get(item.turnId);
      if (!times) return item;
      return { ...item, ...mergeTurnTimes(item, times) };
    });
  }

  async function readThreadHeader({ id, host: rawHost }) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const connection = await acquire(host);
    const { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
    return describeConnectionThread(thread, host, connection);
  }

  async function readThread({ id, host: rawHost, cursor, limit = 120, deferProfile = false, conversation = false } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const connection = await acquire(host);
    const size = pageSize(limit, 120, 300);
    const profile = threadProfile(connection, threadId);
    const pages = profile.historyPages ??= new Map();
    const key = JSON.stringify([cursor || '', size, deferProfile, conversation, profile.historyRevision || 0]);
    if (!pages.has(key)) {
      pages.set(key, readHistoryPage(connection, host, threadId, cursor, size, deferProfile, conversation).finally(() => {
        pages.delete(key);
        if (!pages.size) delete profile.historyPages;
      }));
    }
    return pages.get(key);
  }

  // A completed turn may contain thousands of commands. Page the conversation
  // by visible turns and leave their item cursors to the individual disclosures.
  async function conversationPage(connection, host, threadId, cursor, size, deferProfile, readMetadata) {
    const after = cursor?.slice('turns:'.length);
    const [thread, result] = await Promise.all([
      readMetadata(),
      connection.request('thread/turns/list', {
        threadId, itemsView: 'summary', sortDirection: 'desc', limit: 10, ...(after && { cursor: after }),
      }),
    ]);
    const { data, nextCursor } = verifyPage(result, 'thread/turns/list');
    if (data.some(turn => !turn.id || !Array.isArray(turn.items) || turn.itemsView === 'notLoaded')) {
      throw new Error('Unsupported turn summaries');
    }
    const active = !cursor && (thread.status?.type || thread.status) === 'active'
      ? data.find(turn => turn.status === 'inProgress') : undefined;
    let live;
    if (active && active.itemsView !== 'full') {
      live = verifyPage(await connection.request('thread/items/list', {
        threadId, turnId: active.id, limit: size, sortDirection: 'desc',
      }), 'thread/items/list');
    }
    if (active) threadProfile(connection, threadId).activeTurnId = active.id;
    await loadHistoryProfile(thread, host, connection, cursor, deferProfile);
    const messages = [];
    for (const turn of [...data].reverse()) {
      const timing = { turnId: turn.id, ...describeTurnTimes(turn) };
      const items = turn.items.map(item => describeItem(item, timing)).filter(Boolean);
      const marker = { ...timing, id: 'turn-history:' + turn.id, role: 'activity', kind: 'turnHistory', text: '' };
      if (turn.itemsView === 'full') {
        messages.push(...items);
      } else if (turn === active && live) {
        const recent = [...live.data].reverse().filter(entry => entry.turnId === turn.id)
          .map(entry => describeItem(entry.item, { ...entry, ...timing })).filter(Boolean);
        const ids = new Set(recent.map(item => item.id));
        messages.push(...items.filter(item => item.role === 'user' && !ids.has(item.id)));
        if (live.nextCursor) messages.push({ ...marker, turnCursor: live.nextCursor });
        messages.push(...recent);
      } else {
        const reply = items.findIndex(item => item.role === 'assistant' && item.phase !== 'commentary');
        items.splice(reply < 0 ? items.length : reply, 0, marker);
        messages.push(...items);
      }
      if (turn.status === 'failed' && turn.error?.message) {
        messages.push({ ...timing, id: 'error-' + turn.id, role: 'activity', kind: 'error', text: turn.error.message });
      }
    }
    return {
      thread: describeConnectionThread(thread, host, connection),
      messages: fillRolloutTimes(connection, threadId, messages),
      nextCursor: nextCursor && nextCursor !== after ? 'turns:' + nextCursor : null,
    };
  }

  async function readHistoryPage(connection, host, threadId, cursor, size, deferProfile, conversation) {
    let metadata;
    const readMetadata = () => metadata ??= connection.request('thread/read', {
      threadId, includeTurns: false,
    }).then((result) => result.thread);
    if (conversation && (!cursor || cursor.startsWith('turns:'))) {
      try {
        return await conversationPage(connection, host, threadId, cursor, size, deferProfile, readMetadata);
      } catch (error) {
        // An item cursor from an older client must never be sent to turns/list,
        // nor a summary cursor to items/list, even on retry after a disconnect.
        if (cursor || !(missingMethod(error) || missingThread(error) || error.code === -32602 ||
          /unsupported turn summaries|paginated history|legacy history/i.test(error.message))) throw error;
      }
    }
    if (!String(cursor ?? '').startsWith('legacy:')) {
      try {
        const [thread, result] = await Promise.all([
          readMetadata(),
          connection.request('thread/items/list', { threadId, limit: size, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }),
        ]);
        const { data, nextCursor } = verifyPage(result, 'thread/items/list');
        const messages = [...data].reverse().map((entry) => describeItem(entry.item, entry)).filter(Boolean);
        const [timed] = await Promise.all([
          addTurnTimes(connection, thread, fillRolloutTimes(connection, threadId, messages), cursor),
          loadHistoryProfile(thread, host, connection, cursor, deferProfile),
        ]);
        return {
          thread: describeConnectionThread(thread, host, connection),
          messages: fillRolloutTimes(connection, threadId, timed),
          nextCursor: nextCursor ?? null,
        };
      } catch (error) {
        if (!missingMethod(error) && !missingThread(error) && !/paginated history|legacy history/i.test(error.message)) throw error;
      }
    }
    let thread;
    try {
      ({ thread } = await connection.request('thread/read', { threadId, includeTurns: true }));
    } catch (error) {
      if (missingThread(error)) throw new Error('[POCKET_THREAD_UNAVAILABLE] ' + error.message);
      if (!missingMethod(error) || cursor) throw error;
      thread = await readMetadata();
      // A new live thread can exist before Codex writes its first history item.
      if (thread.preview || thread.createdAt !== thread.updatedAt || thread.status?.type !== 'idle') throw error;
    }
    const turns = thread.turns ?? [];
    if ((thread.status?.type || thread.status) === 'active') {
      threadProfile(connection, threadId).activeTurnId ??= turns.find((turn) => turn.status === 'inProgress')?.id ?? null;
    }
    const messages = turns.flatMap((turn) => {
      const timing = { turnId: turn.id, ...describeTurnTimes(turn) };
      const items = (turn.items ?? []).map((item) => describeItem(item, timing)).filter(Boolean);
      if (turn.status === 'failed' && typeof turn.error?.message === 'string') {
        items.push({ id: 'error-' + turn.id, role: 'activity', kind: 'error', text: turn.error.message, ...timing });
      }
      return items;
    });
    const offset = Number(String(cursor ?? '').replace(/^legacy:/, '')) || 0;
    const end = Math.max(0, messages.length - offset);
    const start = Math.max(0, end - size);
    await loadHistoryProfile(thread, host, connection, cursor, deferProfile);
    return {
      thread: describeConnectionThread(thread, host, connection),
      messages: fillRolloutTimes(connection, threadId, messages.slice(start, end)),
      nextCursor: start > 0 ? 'legacy:' + (offset + size) : null,
    };
  }

  async function loadHistoryProfile(thread, host, connection, cursor, deferred) {
    if (!cursor && thread.path) {
      const profile = threadProfile(connection, thread.id);
      const signature = thread.path + ':' + thread.updatedAt + ':' + (thread.status?.type || thread.status);
      const active = (thread.status?.type || thread.status) === 'active';
      const expired = Date.now() - (profile.historyReadAt || 0) > (active ? 8000 : 60_000);
      const needsHistory = !profile.historyReadAt || (active
        ? !profile.contextUsage && expired
        : profile.historySignature !== signature);
      if (needsHistory && !profile.historyRead) {
        profile.historyRead = Promise.resolve().then(async () => {
          const history = await lookupRolloutProfile({
            thread, host, codexHome: connection.info?.codexHome, config: await getConfig(),
          });
          if (history) {
            profile.history = history;
            if (profile.publishHistoryProfile && !connection.closed) {
              const { model, effort, tier, contextUsage } = describeConnectionThread(thread, host, connection);
              publish({ type: 'sessionChanged', method: 'thread/history-profile/updated', host, sessionId: thread.id,
                settings: { model, effort, tier }, contextUsage });
            }
          }
          profile.historySignature = signature;
          profile.historyReadAt = Date.now();
        }).catch(() => {}).finally(() => { profile.historyRead = null; profile.publishHistoryProfile = false; });
      }
      if (profile.historyRead) {
        if (deferred) profile.publishHistoryProfile = true;
        else await profile.historyRead;
      }
    }
  }

  // Share in-flight work across windows. A new connection never inherits an old catalog.
  function connectionRead(cache, connection, allowCached, ttl, read) {
    const previous = cache.get(connection);
    if (previous?.pending) return previous.pending;
    if (allowCached && previous?.result && Date.now() < previous.expiresAt) return previous.result;
    const pending = read().then(result => {
      cache.set(connection, { result, expiresAt: Date.now() + ttl });
      return result;
    }).catch(error => {
      cache.delete(connection);
      throw error;
    });
    cache.set(connection, { pending });
    return pending;
  }

  async function listModels({ host: rawHost, allowCached = false } = {}) {
    const connection = await acquire(normalizeHost(rawHost));
    return connectionRead(modelReads, connection, allowCached, 10_000, () => readModelCatalog(connection));
  }

  async function getCodexDefaults({ host: rawHost, cwd } = {}) {
    const connection = await acquire(normalizeHost(rawHost));
    const { config } = await connection.request('config/read', { includeLayers: false,
      ...(typeof cwd === 'string' && cwd && { cwd }) });
    return Object.fromEntries([['model', config?.model], ['effort', config?.model_reasoning_effort], ['tier', config?.service_tier]]
      .filter(([, value]) => typeof value === 'string' && value));
  }

  async function readModelCatalog(connection) {
    const models = [];
    const cursors = new Set();
    let cursor;
    do {
      const result = verifyPage(await connection.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) }), 'model/list');
      models.push(...result.data.filter((model) => !model.hidden && typeof model.model === 'string'));
      cursor = result.nextCursor;
      if (cursors.has(cursor) || cursors.size >= 30) throw new Error('Codex returned an invalid model catalog cursor.');
      cursors.add(cursor);
    } while (cursor);
    return models;
  }

  async function readRateLimits({ host: rawHost, allowCached = false } = {}) {
    const connection = await acquire(normalizeHost(rawHost));
    return connectionRead(rateLimitReads, connection, allowCached, 30_000,
      () => connection.request('account/rateLimits/read', {}).then(nativeRateLimits));
  }

  function offlineBeforeSubmission(error) {
    const offline = connectionFailure(error) || error.code === 'POCKET_MCP_TUNNEL' && error.retryable;
    return offline ? Object.assign(new Error(error.message), { code: 'POCKET_OFFLINE_BEFORE_SUBMISSION' }) : error;
  }

  async function beginRun(run, input, options) {
    if (run.cancelRequested) return finish(run, 'canceled');
    const connection = await preparingWorkspace(run, acquire(run.host));
    if (!runs.has(run.id)) return;
    run.connection = connection;
    if (!run.host && run.cwd && !(await stat(run.cwd)).isDirectory()) {
      throw new Error('The selected workspace path is not a folder.');
    }
    if (run.cancelRequested) return finish(run, 'canceled');

    const sourceThreadId = run.sessionId || options.forkAgentChat;
    let lease;
    let newThread = !sourceThreadId;
    let pocketToolUnavailable = false;
    let thread;
    if (sourceThreadId) {
      await preparingWorkspace(run, chatPreparations.get(chatPreparationKey(run.host, sourceThreadId))?.catch(error => {
        if (error.code === 'POCKET_MCP_TUNNEL' && (run.trackWorkTurn || run.delegation?.requireNativeTool || options.planning)) throw error;
      }));
      if (run.cancelRequested || !runs.has(run.id)) return finish(run, 'canceled');
      requireControl(run.host, connection, sourceThreadId);
      try {
        const profile = threadProfile(connection, sourceThreadId);
        const prepared = profile.agentMcp;
        const usePrepared = (run.trackWorkTurn || run.delegation?.requireNativeTool) && profile.subscribed && prepared?.ready &&
          prepared.workspaceId === run.delegation?.workspaceId && prepared.isConnected?.() &&
          !options.instructions && !options.environment?.length && !options.forkEnvironment && !options.forkAgentChat;
        const read = connection.request('thread/read', { threadId: sourceThreadId, includeTurns: false }).catch((error) => {
          // A cold thread can still have a persisted rollout. Let resume read
          // that rollout before classifying the work session as missing.
          if (/^thread not loaded: [\w:-]+$/i.test(error.message || '')) return;
          throw error;
        });
        const [known, toolReady] = await Promise.all([read, usePrepared &&
          hasPocketAccess(connection, sourceThreadId, prepared.config['mcp_servers.pocket'].url)]);
        const archived = (value) => value?.archived === true || value?.path?.split(/[\\/]/).includes('archived_sessions');
        if ((options.planning || options.replaceMissingWorkThread) && archived(known?.thread)) {
          throw Object.assign(new Error('Codex thread is archived.'), { code: 'POCKET_THREAD_MISSING' });
        }
        const metadata = known && describeThread(known.thread, run.host);
        if (metadata?.canAcceptDirectInput === false) throw new Error('This Codex session does not accept direct input.');
        if (metadata?.status === 'active') throw busySession();
        if (run.cancelRequested) return finish(run, 'canceled');
        if (options.forkEnvironment || options.forkAgentChat) {
          const parentSessionId = sourceThreadId;
          lease = await preparingWorkspace(run, pocketAccess(connection, run));
          if (run.cancelRequested || !runs.has(run.id)) return finish(run, 'canceled');
          const response = await connection.request('thread/fork', {
            threadId: parentSessionId, excludeTurns: true,
            ...runConfig({ ...options, environment: options.environment || [], agentMcp: lease }),
            ...nativeInstructions(options.instructions), ...threadPermissions,
            ...(run.cwd ? { cwd: run.cwd } : {}),
          });
          thread = response.thread;
          if (lease) lease.ready = true;
          (connection.ownedThreads ??= new Set()).add(thread.id);
          rememberSettings(connection, thread.id, response);
          run.previousSessionId = parentSessionId;
          run.continuity = (options.forkAgentChat ? '已从负责人的会话 ' : '智能体环境变量有变更，已从会话 ') + parentSessionId + ' 分支并继承历史。';
        } else if (toolReady && metadata?.status === 'idle' && profile.subscribed && profile.agentMcp === prepared) {
          lease = prepared;
          thread = known.thread;
        } else {
          const allowWithoutMcp = !run.trackWorkTurn && !options.planning && !run.delegation?.requireNativeTool;
          lease = await preparingWorkspace(run, existingPocketAccess(connection, run, run.sessionId, allowWithoutMcp));
          if (run.cancelRequested || !runs.has(run.id)) return finish(run, 'canceled');
          thread = await resumeThread(connection, run.sessionId, { ...options, agentMcp: lease, allowWithoutMcp,
            status: metadata?.status, canceled: () => run.cancelRequested, onWorkspaceWait: () =>
              emit(run, { type: 'status', status: 'running', sendStage: 'workspace' }),
          });
          pocketToolUnavailable = !!(agentAccess && run.delegation?.workspaceId && !lease?.ready);
        }
        if (!known && archived(thread)) throw Object.assign(new Error('Codex thread is archived.'), { code: 'POCKET_THREAD_MISSING' });
        if (describeThread(thread, run.host).status === 'active') throw busySession();
      } catch (error) {
        // This scope ends before turn/start. A lost submission acknowledgement
        // must never start a second turn, even for an ordinary board rerun.
        const missing = error.code === 'POCKET_THREAD_MISSING' ||
          /^(?:no rollout found\b|(?:thread|session)\b.{0,140}\bnot found\b)/i.test(error.message || '');
        if (!missing) throw error;
        if (!options.replaceMissingWorkThread) {
          if (options.planning) error.code = 'POCKET_THREAD_MISSING';
          throw error;
        }
        const missingSession = sourceThreadId;
        run.previousSessionId = missingSession;
        run.sessionId = null;
        run.continuity = '原会话 ' + missingSession + ' 无法恢复，已新建 Codex 会话。请依据本卡简报重述目标和最近结果。';
        newThread = true;
      }
    }
    if (newThread) {
      if (run.cancelRequested) return finish(run, 'canceled');
      lease = await preparingWorkspace(run, pocketAccess(connection, run));
      if (run.cancelRequested || !runs.has(run.id)) return finish(run, 'canceled');
      thread = await startThread(connection, run.cwd, { ...options, agentMcp: lease });
      if (lease) lease.ready = !run.delegation?.requireNativeTool ||
        await hasPocketAccess(connection, thread.id, lease.config['mcp_servers.pocket'].url);
    }
    run.sessionId = thread.id;
    await rememberPocketAccess(connection, thread.id, lease);
    run.cwd = thread.cwd || run.cwd;
    emit(run, { type: 'thread', thread: describeConnectionThread(thread, run.host, connection), ...(run.continuity ? { continuity: run.continuity, previousSessionId: run.previousSessionId } : {}) });
    if (agentAccess && run.delegation?.requireNativeTool && !lease?.ready) throw pocketRebindRequired();
    if (run.cancelRequested || !runs.has(run.id)) return finish(run, 'canceled');

    run.starting = true;
    const patch = settingsPatch(options);
    const formerSettings = threadProfile(connection, run.sessionId).settings;
    let turn;
    try {
      ({ turn } = await connection.request('turn/start', {
        threadId: run.sessionId,
        clientUserMessageId: run.id,
        input: run.continuity ? [...input, { type: 'text', text: run.continuity, text_elements: [] }] : input,
        ...patch,
        ...(options.parentTurnId ? { parentTurnId: options.parentTurnId, rootTurnId: options.rootTurnId || options.parentTurnId } : {}),
        ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
        ...turnPermissions,
        ...contextFor(run.delegation),
      }));
    } catch (error) {
      if (connectionFailure(error) || /request timed out/i.test(error?.message || '')) run.connectionLost = true;
      throw error;
    }
    if (Object.keys(patch).length && threadProfile(connection, run.sessionId).settings === formerSettings) {
      publishSettings(connection, run.host, run.sessionId, patch);
    }
    run.starting = false;
    acknowledgeTurn(run, turn);
    if (pocketToolUnavailable && turn?.id) publishPocketToolUnavailable(run.host, run.sessionId);
    replayEarlyTurnEvents(run);
    if (runs.has(run.id) && run.cancelRequested) await interrupt(run);
    else if (!thread.name && !options.ephemeral) {
      const prompt = input.find((part) => part.type === 'text')?.text;
      const briefing = taskBriefing(thread.preview) || (newThread ? taskBriefing(prompt) : undefined);
      const taskTitle = ((run.trackWorkTurn || options.titleTaskCode) && options.titleText) || briefing?.title;
      if (newThread || taskTitle) void titles.generate({ connection, host: run.host, sessionId: thread.id, cwd: run.cwd,
        model: options.model || thread.model, prompt: options.titleText || prompt, taskTitle, taskCode: options.titleTaskCode || briefing?.code });
    }
  }

  function busySession() {
    return Object.assign(new Error('This Codex session is already running.'), { code: 'POCKET_SESSION_BUSY' });
  }

  function startRun({ prompt, cwd, sessionId, model, effort, tier, instructions, outputSchema, planning, ephemeral, titleText, titleTaskCode, workDelegation, replaceMissingWorkThread, resumeColdThread,
    parentTurnId, rootTurnId, environment, forkEnvironment, forkAgentChat, trackWorkTurn, host: rawHost, images = [], skills = [] } = {}, handler) {
    if (shuttingDown) throw new Error('Codex Pocket is closing.');
    const host = normalizeHost(rawHost);
    const input = normalizeInputs(prompt, images, skills);
    const parent = parentTurnId ? requireThreadId(parentTurnId) : undefined;
    const root = rootTurnId && parent ? requireThreadId(rootTurnId) : undefined;
    const existingId = sessionId ? requireThreadId(sessionId) : null;
    const forkSource = !existingId && forkAgentChat ? requireThreadId(forkAgentChat) : undefined;
    if (findRun(host, existingId)) throw busySession();
    const directory = existingId && !cwd ? undefined : directoryPath(cwd, host);
    const id = randomUUID();
    let resolve;
    const completion = new Promise((done) => { resolve = done; });
    const run = {
      id, host, cwd: directory, sessionId: existingId, onEvent: handler, resolve, completion,
      trackWorkTurn,
      delegation: createDelegation(workDelegation, prompt),
      startedAt: new Date().toISOString(), turnId: null, starting: false, cancelRequested: false,
      messages: new Map(), messagePhases: new Map(),
    };
    runs.set(id, run);
    queueMicrotask(() => {
      emit(run, { type: 'status', status: 'running', cwd: directory, startedAt: run.startedAt });
      beginRun(run, input, { model, effort, tier, instructions, outputSchema, planning, ephemeral, titleText, titleTaskCode, environment, forkEnvironment,
        replaceMissingWorkThread, resumeColdThread, forkAgentChat: forkSource, parentTurnId: parent, rootTurnId: root }).catch((error) =>
        finish(run, run.cancelRequested && !run.turnId ? 'canceled' : 'failed',
          host && !run.starting && !run.turnId ? offlineBeforeSubmission(error) : error));
    });
    return { id, completion };
  }

  async function interrupt(run) {
    if (!run.turnId || !run.connection || run.interruptSent) return true;
    run.interruptSent = true;
    try {
      await run.connection.request('turn/interrupt', { threadId: run.sessionId, turnId: run.turnId });
      return true;
    } catch (error) {
      if (!runs.has(run.id)) return true;
      run.cancelRequested = false;
      run.interruptSent = false;
      throw error;
    }
  }

  async function cancelRun(id) {
    const run = runs.get(id);
    if (!run) return false;
    run.cancelRequested = true;
    return interrupt(run);
  }

  function activeRuns() {
    return [...runs.values()].map((run) => ({
      id: run.id, runId: run.id, sessionId: run.sessionId, host: run.host,
      cwd: run.cwd, startedAt: run.startedAt, status: 'running', turnId: run.turnId, ...run.turnTimes,
    }));
  }

  function waitRun(id) {
    if (runs.has(id)) return runs.get(id).completion;
    return Promise.resolve(settled.get(id) ?? null);
  }

  async function threadRequest(method, { id, host: rawHost } = {}, extras, mutation = false) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const connection = await acquire(host);
    if (mutation) requireControl(host, connection, threadId);
    return connection.request(method, { threadId, ...extras });
  }

  async function manageThread(method, { id, host: rawHost } = {}, fields) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const connection = await acquire(host);
    requireControl(host, connection, threadId);
    if (method === 'thread/archive' || method === 'thread/delete') {
      const { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
      if (findRun(host, threadId) || describeThread(thread, host).status === 'active') {
        throw new Error('请先结束此会话中正在执行的任务。');
      }
    }
    if (method !== 'thread/unarchive') titles.forget(host, threadId);
    try {
      const result = await connection.request(method, { threadId, ...fields });
      if (method === 'thread/delete') {
        connection.threadProfiles?.get(threadId)?.agentMcp?.dispose();
        connection.threadProfiles?.delete(threadId);
        connection.ownedThreads?.delete(threadId);
      }
      return result;
    } catch (error) {
      if (method === 'thread/delete' && missingMethod(error)) throw new Error('当前主机的 Codex 版本不支持永久删除会话。');
      throw error;
    }
  }

  function nativeInstructions(value) {
    return typeof value === 'string' && value.trim() ? { developerInstructions: value.slice(0, 64000) } : {};
  }

  function runConfig(options, effort) {
    const entries = options.environment;
    const config = {
      ...options.agentMcp?.config,
      ...(options.agentMcp && { thread_unload_delay_secs: 1 }),
      ...(effort ? { model_reasoning_effort: effort } : {}),
      ...(Array.isArray(entries) ? { 'shell_environment_policy.set': Object.fromEntries(entries.map(({ name, value }) => [name, value])) } : {}),
    };
    return Object.keys(config).length ? { config } : {};
  }

  async function hasPocketAccess(connection, threadId, url) {
    if (!url) return false;
    const endpoint = new URL(url);
    try {
      const list = await connection.request('mcpServerStatus/list', { threadId, serverName: 'pocket', detail: 'toolsAndAuthOnly' }, 5_000);
      return list?.data?.some(server => server.tools?.pocket_workspace &&
        (server.httpUrl ? server.httpUrl === endpoint.href : server.httpOrigin === endpoint.origin)) === true;
    } catch (error) {
      if (connectionFailure(error)) throw error;
      return false;
    }
  }

  function unsubscribeThread(connection, threadId) {
    threadProfile(connection, threadId).subscribed = false;
    return connection.request('thread/unsubscribe', { threadId }, 5_000).catch(error => {
      if (!missingMethod(error) && !missingThread(error)) throw error;
      return null;
    });
  }

  function pocketRebindRequired() {
    return Object.assign(new Error('原会话仍保留旧的工具配置。Pocket 会在 Codex 释放会话后重新接入。'), {
      code: 'POCKET_MCP_REBIND_REQUIRED',
    });
  }

  async function waitForPocketReload(connection, threadId, options) {
    const detached = await unsubscribeThread(connection, threadId);
    if (!detached || options.prepareOnly) return false;
    if (!options.allowWithoutMcp && detached.status !== 'notLoaded') options.onWorkspaceWait?.();
    const deadline = Date.now() + (options.allowWithoutMcp ? 1800 : 65_000);
    let status = detached.status;
    while (['unsubscribed', 'notSubscribed', 'idle', 'systemError'].includes(status) && Date.now() < deadline) {
      if (options.canceled?.()) return false;
      if (options.allowWithoutMcp && detached.status === 'notSubscribed') break;
      status = await connection.request('thread/read', { threadId, includeTurns: false }, 5000)
        .then(result => describeThread(result.thread).status, error => {
          if (missingThread(error)) return 'notLoaded';
          throw error;
        });
      if (status === 'idle' || status === 'systemError') await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (status === 'active' && !options.allowWithoutMcp) throw busySession();
    return !options.canceled?.() && (status === 'notLoaded' || options.allowWithoutMcp);
  }

  async function resumeThread(connection, threadId, options) {
    const params = {
      threadId, excludeTurns: true, ...nativeInstructions(options?.instructions), ...runConfig(options || {}),
      ...(options ? threadPermissions : {}),
    };
    const lease = options?.agentMcp;
    const endpoint = lease?.config['mcp_servers.pocket'].url;
    const resume = async () => {
      const response = await connection.request('thread/resume', params);
      threadProfile(connection, threadId).subscribed = true;
      return response;
    };
    if (lease && !options.allowWithoutMcp && ['idle', 'systemError'].includes(options.status)) {
      // Resuming a loaded thread renews its subscription, even when Codex
      // ignores the replacement config. Let the old runtime unload first.
      lease.ready = await hasPocketAccess(connection, threadId, endpoint);
      if (!lease.ready && !await waitForPocketReload(connection, threadId, options)) {
        if (options.canceled?.()) return { id: threadId };
        throw pocketRebindRequired();
      }
    }
    let response = await resume();
    if (lease && (!lease.ready || !options.allowWithoutMcp) && describeThread(response.thread).status !== 'active') {
      lease.ready = await hasPocketAccess(connection, threadId, endpoint);
      if (!lease.ready && !options.canceled?.()) {
        // A loaded thread keeps its MCP configuration. Unsubscribe and wait for
        // the idle thread to unload before reloading the same saved history.
        if (await waitForPocketReload(connection, threadId, options)) {
          response = await resume();
          lease.ready = await hasPocketAccess(connection, threadId, endpoint);
        }
        if (options.canceled?.()) return response.thread;
        if (!lease.ready && !options.allowWithoutMcp && describeThread(response.thread).status !== 'active') {
          throw pocketRebindRequired();
        }
      }
    }
    rememberSettings(connection, threadId, response);
    return response.thread;
  }

  async function startThread(connection, cwd, options = {}) {
    const { effort, ...patch } = settingsPatch(options);
    const response = await connection.request('thread/start', {
      ...(cwd ? { cwd } : {}),
      ...patch,
      ...runConfig(options, effort),
      ...nativeInstructions(options.instructions),
      ...threadPermissions,
      ...(options.ephemeral ? { ephemeral: true } : {}),
    });
    const { thread } = response;
    (connection.ownedThreads ??= new Set()).add(thread.id);
    threadProfile(connection, thread.id).subscribed = true;
    rememberSettings(connection, thread.id, response);
    return thread;
  }

  async function startGoal({ cwd, host: rawHost, objective: rawObjective, tokenBudget, model, effort, tier, workDelegation } = {}) {
    const objective = goalObjective(rawObjective);
    const budget = goalBudget(tokenBudget);
    const host = normalizeHost(rawHost);
    const directory = directoryPath(cwd, host);
    if (!host && directory && !(await stat(directory)).isDirectory()) {
      throw new Error('The selected workspace path is not a folder.');
    }
    const connection = await acquire(host);
    const delegation = createDelegation(workDelegation, rawObjective);
    const lease = await pocketAccess(connection, { host, delegation });
    let thread;
    try { thread = await startThread(connection, directory, { model, effort, tier, agentMcp: lease }); }
    catch (error) { lease?.dispose(); throw error; }
    if (lease) { lease.goal = delegation; lease.ready = true; }
    await rememberPocketAccess(connection, thread.id, lease);
    const metadata = describeConnectionThread(thread, host, connection);
    try {
      const result = await connection.request('thread/goal/set', {
        threadId: thread.id, objective, status: 'active', origin: 'user', ...budget,
      });
      if (!thread.name) void titles.generate({ connection, host, sessionId: thread.id, cwd: directory, model: model || thread.model, prompt: objective });
      return { thread: metadata, goal: result.goal ?? null };
    } catch (error) {
      return { thread: metadata, goal: null, error: error.message };
    }
  }

  async function loadedThreadRequest(method, { id, host: rawHost } = {}, extras, { idleOnly = false, resume = true, delegation } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    await chatPreparations.get(chatPreparationKey(host, threadId))?.catch(() => {});
    const connection = await acquire(host);
    requireControl(host, connection, threadId);
    const { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
    let metadata = describeThread(thread, host);
    if (metadata.canAcceptDirectInput === false) throw new Error('This Codex session does not accept direct input.');
    if (idleOnly && metadata.status === 'active') throw new Error('Wait until the current Codex turn finishes.');
    const lease = delegation && await pocketAccess(connection, { host, delegation }, threadId);
    if (resume && (metadata.status === 'notLoaded' || lease && !lease.ready)) {
      metadata = describeThread(await resumeThread(connection, threadId, lease && { agentMcp: lease }), host);
      if (idleOnly && metadata.status === 'active') throw new Error('Wait until the current Codex turn finishes.');
    }
    if (lease) {
      await connection.request('thread/settings/update', { threadId, ...turnPermissions });
      lease.goal = delegation;
    }
    return connection.request(method, { threadId, ...extras });
  }

  function publishSettings(connection, host, threadId, value) {
    const settings = rememberSettings(connection, threadId, value);
    publish({
      type: 'sessionChanged', method: 'thread/settings/updated', sessionId: threadId, host, settings,
    }, findRun(host, threadId));
  }

  async function applyThreadSettings(connection, host, threadId, patch) {
    const profile = threadProfile(connection, threadId);
    const former = profile.settings;
    const result = await connection.request('thread/settings/update', { threadId, ...patch });
    if (typeof result !== 'object' || !result || result.success === false || result.applied === false || result.error ||
        (result.status && !['applied', 'updated', 'success'].includes(result.status))) {
      throw new Error('Codex did not confirm the session settings change.');
    }
    if (profile.settings === former) publishSettings(connection, host, threadId, patch);
  }

  async function updateThreadSettings({ id, host: rawHost, expectedTurnId, ...options } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    if (expectedTurnId !== undefined) requireThreadId(expectedTurnId);
    const patch = settingsPatch(options);
    const connection = await acquire(host);
    requireControl(host, connection, threadId);
    let { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
    let activeTurnUpdate;
    if (Object.keys(patch).length) {
      let metadata = describeThread(thread, host);
      if (metadata.canAcceptDirectInput === false) throw new Error('This Codex session does not accept direct input.');
      if (metadata.status === 'notLoaded') {
        thread = await resumeThread(connection, threadId);
        metadata = describeThread(thread, host);
      }
      const busy = metadata.status === 'active' || !!findRun(host, threadId);
      if (busy && !expectedTurnId) {
        throw new Error('Wait until the current Codex turn finishes.');
      }
      await applyThreadSettings(connection, host, threadId, patch);
      if (expectedTurnId) {
        activeTurnUpdate = 'unavailable';
        if (busy) {
          try {
            const livePatch = patch.serviceTier === 'default' ? { ...patch, serviceTier: null } : patch;
            const result = await connection.request('turn/settings/update', { threadId, turnId: expectedTurnId, ...livePatch });
            if (result?.status === 'applied') activeTurnUpdate = 'applied';
            else if (result?.status !== 'targetUnavailable') activeTurnUpdate = 'futureOnly';
          } catch {
            activeTurnUpdate = 'futureOnly';
          }
        }
      }
    }
    const { model, effort, tier } = describeConnectionThread(thread, host, connection);
    return { model, effort, tier, ...(activeTurnUpdate ? { activeTurnUpdate } : {}) };
  }

  async function forkThreadAtTurn({ id, host: rawHost, turnId, workDelegation } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const lastTurnId = requireThreadId(turnId);
    const connection = await acquire(host);
    requireControl(host, connection, threadId);
    const lease = await pocketAccess(connection, { host, delegation: workDelegation });
    let thread;
    try {
      ({ thread } = await connection.request('thread/fork', { threadId, lastTurnId, excludeTurns: true,
        ...(lease && runConfig({ agentMcp: lease })),
      }));
      if (!thread?.id || thread.id === threadId) throw new Error('Codex did not confirm a separate conversation.');
      await rememberPocketAccess(connection, thread.id, lease);
      if (lease) lease.ready = true;
    } catch (error) {
      lease?.dispose();
      throw error;
    }
    const metadata = describeThread(thread, host);
    publish({ type: 'sessionChanged', method: 'thread/started', sessionId: thread.id, host });
    return metadata;
  }

  async function activeTurn(connection, threadId) {
    const result = await connection.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    const activeTurnId = result.data?.find((turn) => turn.status === 'inProgress')?.id ?? null;
    threadProfile(connection, threadId).activeTurnId = activeTurnId;
    return activeTurnId;
  }

  async function turnForExecution(connection, threadId, executionId) {
    if (typeof executionId !== 'string' || !executionId) return undefined;
    for (let page = 0, cursor; page < 5; page++) {
      const { data, nextCursor } = await connection.request('thread/items/list', {
        threadId, limit: 100, sortDirection: 'desc', ...(cursor ? { cursor } : {}),
      });
      const accepted = data?.find(({ item }) => item?.type === 'userMessage' &&
        (item.clientId || item.clientUserMessageId) === executionId);
      if (accepted?.turnId) return accepted.turnId;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
  }

  async function inspectExecution({ id, host: rawHost, turnId, executionId, recoverPlan } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const connection = await acquire(host);
    const response = await connection.request('thread/read', { threadId, includeTurns: false }).catch((error) => {
      if (!missingThread(error)) throw error;
    });
    if (!response?.thread) return { status: 'missing' };
    const { thread } = response;
    const metadata = describeThread(thread, host);
    if (!turnId && executionId) {
      turnId = await turnForExecution(connection, threadId, executionId).catch(() => undefined);
      if (!turnId) return { status: 'unknown', cwd: metadata.cwd };
    }
    if (!turnId) return { status: metadata.status === 'active' ? 'running' : 'unknown', cwd: metadata.cwd };

    let found;
    let cursor;
    try {
      for (let page = 0; page < 5; page++) {
        const result = await connection.request('thread/turns/list', {
          threadId, limit: 100, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor ? { cursor } : {}),
        });
        found = result.data?.find((turn) => turn.id === turnId);
        if (found || !result.nextCursor || result.nextCursor === cursor) break;
        cursor = result.nextCursor;
      }
    } catch (error) {
      if (!missingMethod(error)) throw error;
      const result = await connection.request('thread/read', { threadId, includeTurns: true });
      found = result.thread?.turns?.find((turn) => turn.id === turnId);
    }
    const status = { inProgress: 'running', completed: 'succeeded', interrupted: 'canceled', failed: 'failed' }[found?.status] || 'unknown';
    let output;
    if (status === 'succeeded') {
      const fromItems = (items) => {
        const messages = items.filter((item) => item?.type === 'agentMessage' && item.text);
        return (messages.find((item) => item.phase === 'final_answer' || item.phase === 'finalAnswer') || messages[0])?.text;
      };
      output = fromItems([...(found.items || [])].reverse());
      if (!output) {
        try {
          for (let page = 0, cursor; page < 5; page++) {
            const result = await connection.request('thread/items/list', {
              threadId, turnId, limit: 100, sortDirection: 'desc', ...(cursor ? { cursor } : {}),
            });
            output = fromItems((result.data || []).filter((entry) => entry.turnId === turnId).map((entry) => entry.item));
            if (output || !result.nextCursor || result.nextCursor === cursor) break;
            cursor = result.nextCursor;
          }
        } catch (error) {
          if (!missingMethod(error)) throw error;
          const result = await connection.request('thread/read', { threadId, includeTurns: true });
          output = fromItems([...(result.thread?.turns?.find((turn) => turn.id === turnId)?.items || [])].reverse());
        }
      }
    }
    let usage, plan;
    if (['succeeded', 'canceled', 'failed'].includes(status) && thread.path && connection.info?.codexHome) {
      const profile = await lookupRolloutProfile({ thread, host, codexHome: connection.info.codexHome, config: await getConfig(),
        planningTurnId: recoverPlan && status === 'succeeded' ? turnId : undefined });
      usage = profile?.turnUsages.get(turnId);
      plan = profile?.planningPlan;
    }
    return { status, cwd: metadata.cwd, turnId, error: found?.error?.message, output, usage, ...(plan && { plan }) };
  }

  async function readRunDetails({ id, host: rawHost, turnId, cursor, limit = 80 } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const exact = requireThreadId(turnId);
    const connection = await acquire(host);
    const size = pageSize(limit, 80, 160);
    if (!String(cursor ?? '').startsWith('run-legacy:')) {
      try {
        const [{ thread }, result] = await Promise.all([
          connection.request('thread/read', { threadId, includeTurns: false }),
          connection.request('thread/items/list', {
            threadId, turnId: exact, limit: size, sortDirection: 'desc', ...(cursor ? { cursor } : {}),
          }),
        ]);
        const { data, nextCursor } = verifyPage(result, 'thread/items/list');
        return { thread: describeConnectionThread(thread, host, connection),
          messages: data.filter((entry) => entry.turnId === exact).reverse().map((entry) => describeItem(entry.item, entry)).filter(Boolean),
          nextCursor: nextCursor && nextCursor !== cursor ? nextCursor : null };
      } catch (error) {
        if (!missingMethod(error) && !/paginated history|legacy history/i.test(error.message)) throw error;
      }
    }
    const { thread } = await connection.request('thread/read', { threadId, includeTurns: true });
    const turn = thread.turns?.find((item) => item.id === exact);
    const items = turn?.items ?? [];
    const offset = Number.parseInt(String(cursor ?? '').replace('run-legacy:', ''), 10) || 0;
    const end = Math.max(0, items.length - Math.max(0, offset));
    const start = Math.max(0, end - size);
    return { thread: describeConnectionThread(thread, host, connection), status: turn?.status,
      messages: items.slice(start, end).map((item) => describeItem(item, { turnId: exact, ...describeTurnTimes(turn) })).filter(Boolean),
      nextCursor: start ? 'run-legacy:' + (items.length - start) : null };
  }

  async function enqueueTurn({ id, host: rawHost, prompt, images = [], skills = [], mode = 'queue', workDelegation, linkedChat, expectedTurnId: requestedTurnId, ...options } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    await chatPreparations.get(chatPreparationKey(host, threadId))?.catch(() => {});
    if (mode === 'steer' && pendingQueueInterruptions.has(queueThreadKey(host, threadId))) throw new Error('正在停止本轮并处理队首消息。');
    const input = normalizeInputs(prompt, images, skills);
    const patch = settingsPatch(options);
    const hasSettings = Object.keys(patch).length > 0;
    const connection = await acquire(host).catch(error => { throw offlineBeforeSubmission(error); });
    if (threadAccess(host, connection, threadId) === 'queueOnly') {
      if (workDelegation?.requireNativeTool) throw new Error('共享 Codex 服务未连接，工作台操作暂不可用。');
      if (linkedChat) throw new Error('共享 Codex 服务未连接，暂不能继续看板任务。可切换为普通聊天。');
      if (mode !== 'queue' || images.length || skills.length || hasSettings) {
        throw new Error('共享 Codex 服务未连接时，该会话仅支持排队发送文字。');
      }
      if (Buffer.byteLength(prompt) > 32_000) throw new Error('排队的文字消息不能超过 32 KB。');
      // Without --resume, the CLI leaves the active owner of this thread in control.
      await runCodexCommand(connection.target, ['queue', '--thread', threadId, '--message=' + prompt], 30_000);
      return { status: 'queued' };
    }
    const { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
    const metadata = describeThread(thread, host);
    if (metadata.canAcceptDirectInput === false) throw new Error('This Codex session does not accept direct input.');
    const pendingDelegation = createDelegation(workDelegation, prompt);
    const allowWithoutMcp = !linkedChat && !pendingDelegation?.requireNativeTool;
    if (agentAccess && pendingDelegation?.workspaceId && !allowWithoutMcp &&
        (metadata.status === 'active' || mode === 'steer' || findRun(host, threadId))) {
      const existing = threadProfile(connection, threadId).agentMcp;
      const cached = existing?.workspaceId === pendingDelegation.workspaceId && existing.isConnected?.();
      const endpoint = cached ? existing.config['mcp_servers.pocket'].url : await agentEndpoint?.(host, pendingDelegation.workspaceId);
      if (!await hasPocketAccess(connection, threadId, endpoint)) throw pocketRebindRequired();
    }
    const clientUserMessageId = randomUUID();
    const retainUnconfirmed = async (error) => {
      if (!connectionFailure(error) && !/request timed out/i.test(error?.message || '')) return false;
      const recovery = await recoveryFor(host, threadId);
      if (!recovery) return false;
      await recovery.retain({ id: clientUserMessageId, input, clientUserMessageId, submissionUnconfirmed: true });
      return true;
    };
    if (mode === 'steer') {
      if (hasSettings) throw new Error('Steering uses the active Codex turn settings.');
      const expectedTurnId = await activeTurn(connection, threadId);
      if (!expectedTurnId || requestedTurnId && requestedTurnId !== expectedTurnId) throw new Error('所选 Codex 轮次已结束。');
      const run = findRun(host, threadId);
      const ownsTurn = run && run.connection === connection && run.turnId === expectedTurnId;
      const delegation = ownsTurn && (run.delegation || createDelegation(workDelegation, prompt));
      if (delegation && !delegation.accepted && workDelegation) {
        const { additionalTools, ...options } = workDelegation;
        Object.assign(delegation, options, { prompt });
        if (additionalTools) for (const tool of additionalTools) {
          const previous = delegationFor(delegation, tool.toolName);
          if (previous) Object.assign(previous, tool, { prompt });
          else delegation.additionalTools.push(createDelegation(tool, prompt));
        }
        run.delegation = delegation;
      }
      let result;
      try {
        result = await connection.request('turn/steer', { threadId, expectedTurnId, input, clientUserMessageId, ...contextFor(delegation) });
      } catch (error) {
        if (await retainUnconfirmed(error)) return { status: 'uncertain' };
        throw error;
      }
      if (result.turnId === expectedTurnId) notifyTask(linkedChat?.onAccepted, { id: clientUserMessageId, turnId: result.turnId, cwd: thread.cwd });
      return { status: 'steered', turnId: result.turnId };
    }
    if (mode !== 'queue') throw new Error('Unknown Codex send mode.');
    const profile = threadProfile(connection, threadId);
    const prepare = pendingDelegation?.workspaceId && metadata.status !== 'active' && !findRun(host, threadId);
    const existingAccess = profile.agentMcp;
    const lease = prepare ? await existingPocketAccess(connection, { host, delegation: pendingDelegation }, threadId, allowWithoutMcp) : undefined;
    const currentStatus = metadata.status === 'notLoaded' || lease && (!allowWithoutMcp || existingAccess !== lease || !lease.ready)
      ? describeThread(await resumeThread(connection, threadId, prepare
        ? { ...options, status: metadata.status, agentMcp: lease, allowWithoutMcp } : undefined), host).status
      : metadata.status;
    const pocketToolUnavailable = !!(prepare && agentAccess && !lease?.ready);
    if (pocketToolUnavailable && !allowWithoutMcp) throw pocketRebindRequired();
    if (hasSettings) {
      if (currentStatus === 'active' || findRun(host, threadId)) throw new Error('A busy Codex session uses its existing settings for queued messages.');
      await applyThreadSettings(connection, host, threadId, patch);
    }
    if (pendingDelegation?.workspaceId) {
      await connection.request('thread/settings/update', { threadId, ...turnPermissions });
    }
    if (pendingDelegation && !pocketToolUnavailable) {
      queuedDelegations.set(clientUserMessageId, { host, sessionId: threadId, cwd: thread.cwd, connection, delegation: pendingDelegation });
      if (queuedDelegations.size > 128) queuedDelegations.delete(queuedDelegations.keys().next().value);
    }
    let queued;
    try {
      linkedChat?.onQueue({ id: clientUserMessageId, cwd: thread.cwd });
      queued = await connection.request('thread/queue/add', { threadId, input, clientUserMessageId });
    } catch (error) {
      if (!connectionFailure(error) && !/request timed out/i.test(error?.message || '')) {
        queuedDelegations.delete(clientUserMessageId);
        notifyTask(linkedChat?.onQueue, { id: clientUserMessageId, error });
      }
      if (await retainUnconfirmed(error)) return { status: 'uncertain' };
      throw error;
    }
    const queuedSubmissionId = queued.queuedSubmission?.id;
    if (!queuedSubmissionId) throw new Error('Codex did not confirm that the message was queued.');
    notifyTask(linkedChat?.onQueue, { id: clientUserMessageId, submissionId: queuedSubmissionId });
    if (pocketToolUnavailable) publishPocketToolUnavailable(host, threadId);
    if (currentStatus === 'active' || pendingQueueInterruptions.has(queueThreadKey(host, threadId))) {
      return { id: queuedSubmissionId, status: 'queued' };
    }
    try {
      const head = (await queuePage(connection, threadId, 1)).data[0];
      if (head?.id !== queuedSubmissionId) return { id: queuedSubmissionId, status: 'queued' };
      const started = await connection.request('thread/queue/start', { threadId, queuedSubmissionId });
      if (started.turn?.id) notifyTask(linkedChat?.onAccepted, { id: clientUserMessageId, turnId: started.turn.id,
        cwd: thread.cwd, startedAt: describeTurnTimes(started.turn).turnStartedAt });
      return { id: queuedSubmissionId, status: 'started', turnId: started.turn?.id };
    } catch {
      // The queue already owns this submission. A concurrent turn can consume it before start arrives.
      return { id: queuedSubmissionId, status: 'queued' };
    }
  }

  async function recoveryFor(host, threadId) {
    return queueRecovery((await getConfig())?.queueRecoveryDirectory, host, threadId);
  }

  async function retainUnconfirmedTurn({ id, sessionId, host, prompt, images = [], skills = [] }) {
    const recovery = await recoveryFor(normalizeHost(host), requireThreadId(sessionId));
    if (!recovery) return false;
    await recovery.retain({ id, input: normalizeInputs(prompt, images, skills), clientUserMessageId: id, submissionUnconfirmed: true });
    return true;
  }

  async function queuePage(connection, threadId, limit, cursor) {
    return verifyPage(await connection.request('thread/queue/list', {
      threadId, limit, ...(cursor ? { cursor } : {}),
    }), 'thread/queue/list');
  }

  async function findQueued(connection, threadId, submissionId, clientUserMessageId) {
    const cursors = new Set();
    let cursor;
    do {
      const result = await queuePage(connection, threadId, 100, cursor);
      const queued = result.data.find((item) => item.id === submissionId || clientUserMessageId && item.clientUserMessageId === clientUserMessageId);
      if (queued) return queued;
      cursor = result.nextCursor;
      if (cursors.has(cursor)) throw new Error('Codex returned a repeated queue cursor.');
      cursors.add(cursor);
    } while (cursor);
    return null;
  }

  async function heldCards(connection, host, threadId, native) {
    const recovery = await recoveryFor(host, threadId);
    const entries = (await recovery?.list() ?? []).filter((entry) => !native.data.some(({ id }) => id === entry.id));
    if (!entries.length) return [];
    let accepted = new Set();
    try {
      const result = await connection.request('thread/items/list', { threadId, limit: 100, sortDirection: 'desc' });
      accepted = new Set((result.data ?? []).map(({ item }) => item?.type === 'userMessage'
        ? item.clientId || item.clientUserMessageId : null));
    } catch {
      // Keep unconfirmed input visible when history is temporarily unavailable.
    }
    const held = [];
    for (const entry of entries) {
      const acceptedInQueue = entry.submissionUnconfirmed && (native.data.some(item => item.clientUserMessageId === entry.clientUserMessageId) ||
        native.nextCursor && await findQueued(connection, threadId, entry.id, entry.clientUserMessageId));
      if (accepted.has(entry.clientUserMessageId) || acceptedInQueue) {
        await recovery.remove(entry.id).catch(() => {});
      } else if (!native.nextCursor || !await findQueued(connection, threadId, entry.id)) {
        held.push(queueCard(entry, true));
      }
    }
    return held;
  }

  async function listQueue({ id, host: rawHost, limit, cursor } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const connection = await acquire(host);
    const result = await queuePage(connection, threadId, pageSize(limit, 30, 100), cursor);
    return {
      items: [...result.data.map((item) => queueCard(item)), ...(!cursor ? await heldCards(connection, host, threadId, result) : [])],
      nextCursor: result.nextCursor ?? null,
    };
  }

  async function reorderQueued({ id, host: rawHost, queuedSubmissionIds, expectedSubmissionIds } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    if (!Array.isArray(queuedSubmissionIds) || !Array.isArray(expectedSubmissionIds) ||
      queuedSubmissionIds.length !== expectedSubmissionIds.length || queuedSubmissionIds.length < 2) {
      throw new Error('排队顺序已变化，请刷新后重试。');
    }
    const order = new Set(queuedSubmissionIds.map(requireSubmissionId));
    const expected = new Set(expectedSubmissionIds.map(requireSubmissionId));
    if (order.size !== queuedSubmissionIds.length || expected.size !== order.size ||
      [...order].some((submissionId) => submissionId.startsWith('held:') || !expected.has(submissionId))) {
      throw new Error('排队顺序已变化，请刷新后重试。');
    }
    const key = queueThreadKey(host, threadId);
    if (pendingQueueInterruptions.has(key) || pendingQueueMutations.has(key)) throw new Error('正在处理此会话的排队消息。');
    pendingQueueMutations.add(key);
    try {
      const connection = await acquire(host);
      requireControl(host, connection, threadId);
      const actual = [];
      const cursors = new Set();
      let cursor;
      do {
        const page = await queuePage(connection, threadId, 100, cursor);
        actual.push(...page.data.map((entry) => entry.id));
        cursor = page.nextCursor;
        if (cursors.has(cursor)) throw new Error('Codex returned a repeated queue cursor.');
        cursors.add(cursor);
      } while (cursor);
      if (actual.length !== expectedSubmissionIds.length || actual.some((submissionId, index) => submissionId !== expectedSubmissionIds[index])) {
        throw new Error('排队顺序已变化，请刷新后重试。');
      }
      try {
        await connection.request('thread/queue/reorder', { threadId, queuedSubmissionIds });
      } catch (error) {
        if (missingMethod(error)) throw new Error('当前 Codex 服务版本暂不支持调整排队顺序。');
        throw error;
      }
    } finally {
      pendingQueueMutations.delete(key);
      publish({ type: 'sessionChanged', method: 'thread/queue/changed', sessionId: threadId, host });
    }
  }

  async function interruptAndStartQueued({ id, host: rawHost, queuedSubmissionId, expectedTurnId } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const turnId = requireThreadId(expectedTurnId);
    const submissionId = requireSubmissionId(queuedSubmissionId);
    const key = queueThreadKey(host, threadId);
    if (submissionId.startsWith('held:')) throw new Error('请先核对待确认消息。');
    if (pendingQueueInterruptions.has(key) || pendingQueueMutations.has(key)) {
      throw new Error('正在处理此会话的排队消息。');
    }
    pendingQueueInterruptions.add(key);
    try {
      const connection = await acquire(host);
      requireControl(host, connection, threadId);
      const { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
      const metadata = describeThread(thread, host);
      if (metadata.canAcceptDirectInput === false || metadata.status !== 'active') throw new Error('当前会话没有可停止的轮次。');
      if ((await queuePage(connection, threadId, 1)).data[0]?.id !== submissionId) {
        throw new Error('队首消息已变化。请刷新队列后重新确认。');
      }
      if (await activeTurn(connection, threadId) !== turnId) throw new Error('当前执行轮次已变化。请重新确认。');
      if ((await queuePage(connection, threadId, 1)).data[0]?.id !== submissionId) {
        throw new Error('队首消息已变化。请刷新队列后重新确认。');
      }

      try { await connection.request('turn/interrupt', { threadId, turnId }); }
      catch { return { status: 'uncertain', note: '停止结果待核对。队列由 Codex 管理，请刷新会话后确认。' }; }

      try {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const active = await activeTurn(connection, threadId);
          if (active === turnId) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            continue;
          }
          const head = (await queuePage(connection, threadId, 1)).data[0];
          if (head?.id !== submissionId) {
            if (!head || !await findQueued(connection, threadId, submissionId)) return { status: 'left' };
            return { status: 'queued', note: '队首已变化，原消息仍在队列中。' };
          }
          if (active) return { status: 'queued', note: 'Codex 已开始另一轮，原消息仍在队列中。' };

          try {
            const result = await connection.request('thread/queue/start', { threadId, queuedSubmissionId: submissionId });
            if (result?.turn?.id) {
              if (head.clientUserMessageId) notifyTask(onUserTurn, { id: head.clientUserMessageId, host, sessionId: threadId,
                turnId: result.turn.id, startedAt: describeTurnTimes(result.turn).turnStartedAt });
              return { status: 'started', turnId: result.turn.id };
            }
          } catch {
            if (!await findQueued(connection, threadId, submissionId)) return { status: 'left' };
          }
          return { status: 'uncertain', note: '队首启动结果待核对。请检查会话和队列，避免重复发送。' };
        }
        return { status: 'queued', note: '轮次尚未结束，原消息仍由 Codex 队列管理。' };
      } catch {
        return { status: 'uncertain', note: '执行状态暂时无法核对。原消息仍由 Codex 队列管理。' };
      }
    } finally {
      pendingQueueInterruptions.delete(key);
      publish({ type: 'sessionChanged', method: 'thread/queue/changed', sessionId: threadId, host });
    }
  }

  async function promoteQueued({ id, host: rawHost, queuedSubmissionId, expectedTurnId } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const submissionId = requireSubmissionId(queuedSubmissionId);
    if (submissionId.startsWith('held:')) throw new Error('请先核对待确认消息，避免重复发送。');
    const lock = queueThreadKey(host, threadId);
    if (pendingQueueInterruptions.has(lock) || pendingQueueMutations.has(lock)) throw new Error('正在处理排队消息。');
    pendingQueueMutations.add(lock);
    try {
      const connection = await acquire(host);
      requireControl(host, connection, threadId);
      const { thread } = await connection.request('thread/read', { threadId, includeTurns: false });
      let metadata = describeThread(thread, host);
      if (metadata.canAcceptDirectInput === false) throw new Error('此会话暂不支持管理排队消息。');
      const entry = await findQueued(connection, threadId, submissionId);
      if (!entry) throw new Error('这条消息已离开队列，未重复发送。');
      const params = { threadId, queuedSubmissionId: submissionId };

      if (metadata.status === 'notLoaded') metadata = describeThread(await resumeThread(connection, threadId), host);
      if (metadata.status !== 'active' && !expectedTurnId) {
        const result = await connection.request('thread/queue/start', params);
        if (result.turn?.id && entry.clientUserMessageId) notifyTask(onUserTurn, { id: entry.clientUserMessageId, host, sessionId: threadId,
          turnId: result.turn.id, startedAt: describeTurnTimes(result.turn).turnStartedAt });
        return { status: 'started', turnId: result.turn?.id };
      }
      const current = await activeTurn(connection, threadId);
      if (!current || expectedTurnId !== current) {
        throw new Error('当前任务已变化，消息仍在队列中。');
      }
      if (!Array.isArray(entry.input) || typeof entry.clientUserMessageId !== 'string' || !entry.clientUserMessageId) {
        throw new Error('Codex 未返回完整的排队消息。');
      }
      const recovery = await recoveryFor(host, threadId);
      if (!recovery) throw new Error('无法创建原消息备份，消息仍在队列中。');
      await recovery.retain(entry);
      let removed;
      try {
        removed = await connection.request('thread/queue/delete', params);
      } catch {
        return { status: 'uncertain', note: '撤回结果待确认。原消息已保留，请刷新后核对。' };
      }
      if (removed?.deleted === false) {
        await recovery.remove(entry.id);
        throw new Error('这条消息已离开队列，未重复引导。');
      }
      if (removed?.deleted !== true) {
        return { status: 'uncertain', note: '撤回结果待确认。原消息已保留，请刷新后核对。' };
      }
      try {
        const result = await connection.request('turn/steer', {
          threadId, expectedTurnId: current, input: entry.input, clientUserMessageId: entry.clientUserMessageId,
        });
        if (result?.turnId !== current) {
          return { status: 'uncertain', note: '引导结果待确认。原消息已保留，请核对聊天记录，避免重复发送。' };
        }
        await recovery.remove(entry.id).catch(() => {});
        notifyTask(onUserTurn, { id: entry.clientUserMessageId, host, sessionId: threadId, turnId: result.turnId });
        return { status: 'steered', turnId: result.turnId };
      } catch {
        return { status: 'uncertain', note: '引导结果待确认。原消息已保留，请核对聊天记录，避免重复发送。' };
      }
    } finally {
      pendingQueueMutations.delete(lock);
      publish({ type: 'sessionChanged', method: 'thread/queue/changed', sessionId: threadId, host });
    }
  }

  async function deleteQueued({ id, host: rawHost, queuedSubmissionId } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const submissionId = requireSubmissionId(queuedSubmissionId);
    const key = queueThreadKey(host, threadId);
    if (pendingQueueInterruptions.has(key) || pendingQueueMutations.has(key)) throw new Error('正在处理排队消息。');
    pendingQueueMutations.add(key);
    try {
      const recovery = await recoveryFor(host, threadId);
      if (submissionId.startsWith('held:')) {
        await recovery?.remove(requireSubmissionId(submissionId.slice(5)));
        return { deleted: true };
      }
      const result = await threadRequest('thread/queue/delete', { id, host }, { queuedSubmissionId: submissionId }, true);
      if (!result.deleted) throw new Error('这条消息已离开队列，无法撤回。');
      notifyTask(onQueueDiscarded, { id: submissionId, host, sessionId: threadId });
      await recovery?.remove(submissionId);
      return result;
    } finally {
      pendingQueueMutations.delete(key);
      publish({ type: 'sessionChanged', method: 'thread/queue/changed', sessionId: threadId, host });
    }
  }

  async function editQueued({ id, host: rawHost, queuedSubmissionId } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const submission = requireSubmissionId(queuedSubmissionId);
    const submissionId = submission.startsWith('held:') ? requireSubmissionId(submission.slice(5)) : submission;
    const key = queueThreadKey(host, threadId);
    if (pendingQueueInterruptions.has(key) || pendingQueueMutations.has(key)) throw new Error('正在处理排队消息。');
    pendingQueueMutations.add(key);
    try {
      const recovery = await recoveryFor(host, threadId);
      if (!recovery) throw new Error('无法保存排队消息草稿。');
      if (submission !== submissionId) {
        const held = (await recovery.list()).find((entry) => entry.id === submissionId && entry.editState === 'removed');
        if (!held) throw new Error('撤回结果待确认。请先核对会话，避免重复发送。');
        return { status: 'edited', editId: submissionId, ...queueDraft(held) };
      }
      const connection = await acquire(host);
      requireControl(host, connection, threadId);
      const entry = await findQueued(connection, threadId, submissionId);
      if (!entry?.clientUserMessageId) throw new Error('消息已离开队列或无法确认其原始输入。');
      const draft = queueDraft(entry);
      await recovery.retain({ ...entry, editState: 'removing' });
      const result = await connection.request('thread/queue/delete', { threadId, queuedSubmissionId: submissionId }).catch(() => null);
      if (result?.deleted !== true) {
        if (result?.deleted === false) {
          await recovery.remove(submissionId);
          throw new Error('这条消息已离开队列，未取回草稿。');
        }
        return { status: 'uncertain', note: '撤回结果待确认。原消息已保留，请刷新队列后核对。' };
      }
      await recovery.retain({ ...entry, editState: 'removed' });
      notifyTask(onQueueDiscarded, { id: submissionId, host, sessionId: threadId });
      return { status: 'edited', editId: submissionId, ...draft };
    } finally {
      pendingQueueMutations.delete(key);
      publish({ type: 'sessionChanged', method: 'thread/queue/changed', sessionId: threadId, host });
    }
  }

  async function ackQueuedEdit({ id, host: rawHost, editId } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const submissionId = requireSubmissionId(editId);
    const recovery = await recoveryFor(host, threadId);
    const entry = (await recovery?.list() ?? []).find((item) => item.id === submissionId && item.editState === 'removed');
    if (entry) await recovery.remove(submissionId);
    publish({ type: 'sessionChanged', method: 'thread/queue/changed', sessionId: threadId, host });
    return !!entry;
  }

  async function cancelThread({ id, host: rawHost, expectedTurnId } = {}) {
    const host = normalizeHost(rawHost);
    const threadId = requireThreadId(id);
    const run = findRun(host, threadId);
    if (run) return !expectedTurnId || run.turnId === expectedTurnId ? cancelRun(run.id) : false;
    const connection = await acquire(host);
    requireControl(host, connection, threadId);
    const turnId = await activeTurn(connection, threadId);
    if (!turnId || (expectedTurnId && turnId !== expectedTurnId)) return false;
    await connection.request('turn/interrupt', { threadId, turnId });
    return true;
  }

  function respondToRequest({ host: rawHost, id, response } = {}) {
    const host = normalizeHost(rawHost);
    const request = pendingRequests.get(id);
    if (!request || request.host !== host) throw new Error('This Codex request is no longer pending.');
    if (response == null || typeof response !== 'object') throw new Error('A Codex response is required.');
    request.connection.send({ id: request.rpcId, result: response });
    pendingRequests.delete(id);
    const run = findRun(host, request.threadId);
    publish({ type: 'requestResolved', id, runId: request.runId, sessionId: request.threadId, host }, run);
    return true;
  }

  async function remoteFileLocation({ host: rawHost, path: source, cwd, referencedArtifact = false, referencedFile = false, signal } = {}) {
    const host = normalizeHost(rawHost);
    if (!host) throw new Error('A remote host is required.');
    if (typeof source !== 'string' || !source || source.includes('\0') || Buffer.byteLength(source) > 4096) {
      throw new Error('Invalid remote file path.');
    }
    if (referencedArtifact && !artifactType(source)) {
      throw new Error('This file format is not available for attachment preview.');
    }
    const allowOutside = referencedArtifact === true || referencedFile === true;
    const absoluteSource = path.posix.isAbsolute(source);
    const root = cwd && (!allowOutside || !absoluteSource) ? directoryPath(cwd, host) : undefined;
    if (!root && (!allowOutside || !absoluteSource)) {
      throw new Error('Relative files require a workspace folder.');
    }
    const absolute = allowOutside
      ? absoluteSource ? source : root + (root.endsWith('/') ? '' : '/') + source
      : path.posix.resolve(root, source);
    const relative = root ? path.posix.relative(root, absolute) : '';
    if (!allowOutside && (relative === '..' || relative.startsWith('../')) &&
        !/\.(?:png|gif|jpe?g|webp|bmp)$/i.test(absolute)) {
      throw new Error('The file is outside the selected workspace.');
    }
    const connection = connections.get(host);
    return { host, cwd: root, absolute, referencedArtifact: allowOutside, config: await getConfig(),
      connection, codexHome: connection?.info?.codexHome, signal };
  }

  async function readFile(options) {
    const location = await remoteFileLocation(options);
    return { path: location.absolute, contents: await readRemoteFile(location) };
  }

  async function fileInfo(options) {
    return remoteFileInfo(await remoteFileLocation(options));
  }

  async function streamFile(options = {}) {
    const { offset = 0, size } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset === Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid remote file offset.');
    }
    return streamRemoteFile(await remoteFileLocation(options), offset, size);
  }

  function shutdown() {
    shuttingDown = true;
    boardQueues.cancel();
    for (const run of runs.values()) {
      run.connectionLost = !!run.sessionId && !!(run.turnId || run.starting);
      finish(run, 'failed', run.connection?.mode === 'shared' && run.turnId ?
        'Disconnected from the shared Codex session.' : 'Codex Pocket closed before the turn completed.');
    }
    for (const connection of connections.values()) connection.close();
    connections.clear();
    versions.clear();
  }

  return {
    pendingApprovals: (host, threadId) => [...pendingRequests.values()]
      .filter(request => request.host === normalizeHost(host) && request.threadId === threadId)
      .map(request => request.event),
    status,
    restartBackend,
    diagnose,
    listThreads,
    listSkills,
    readThreadHeader,
    readThread,
    prepareAgentChat,
    retainUnconfirmedTurn,
    liveTurn: async ({ id, host }) => {
      const connection = await acquire(normalizeHost(host));
      return activeTurn(connection, requireThreadId(id));
    },
    readRunDetails,
    inspectExecution,
    readRateLimits,
    listModels,
    getCodexDefaults,
    startRun,
    updateThreadSettings,
    forkThreadAtTurn,
    cancelRun,
    enqueueTurn,
    promoteQueued,
    interruptAndStartQueued,
    listQueue,
    reorderQueued,
    cancelThread,
    deleteQueued,
    editQueued,
    ackQueuedEdit,
    activeRuns,
    waitRun,
    respondToRequest,
    readFile,
    fileInfo,
    streamFile,
    renameThread: (args) => {
      const name = (args?.name ?? args?.title)?.trim();
      if (!name) throw new Error('Enter a session name.');
      return manageThread('thread/name/set', args, { name });
    },
    archiveThread: (args) => manageThread('thread/archive', args),
    unarchiveThread: (args) => manageThread('thread/unarchive', args),
    deleteThread: (args) => manageThread('thread/delete', args),
    getGoal: async (args) => (await threadRequest('thread/goal/get', args)).goal ?? null,
    startGoal,
    setGoal: async (args) => {
      const objective = args?.objective != null ? goalObjective(args.objective) : undefined;
      if (args?.status && !['active', 'paused', 'complete'].includes(args.status)) {
        throw new Error('Unknown goal status.');
      }
      const result = await loadedThreadRequest('thread/goal/set', args, {
        origin: 'user',
        ...(objective ? { objective } : {}),
        ...(args?.status ? { status: args.status } : {}),
        ...goalBudget(args?.tokenBudget),
      }, { resume: !['paused', 'complete'].includes(args?.status),
        delegation: ['paused', 'complete'].includes(args?.status) ? undefined : createDelegation(args?.workDelegation, objective) });
      return result.goal ?? null;
    },
    clearGoal: (args) => loadedThreadRequest('thread/goal/clear', args, { origin: 'user' }, { resume: false }),
    compact: (args) => loadedThreadRequest('thread/compact/start', args, null, { idleOnly: true }),
    shutdown,
  };
}

module.exports = { createCodexRuntime };
