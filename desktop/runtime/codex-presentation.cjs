'use strict';

const path = require('node:path');
const { validSkill } = require('./codex-extras.cjs');
const { visibleDelegationText } = require('./codex-delegation.cjs');
const { nativeTitle } = require('./codex-session-titles.cjs');

function describeThread(thread, host) {
  const rawStatus = thread.status;
  const spawn = thread.source?.subAgent?.thread_spawn;
  const preview = visibleDelegationText(thread.preview).trim().replace(/\s+/gu, ' ');
  return {
    id: thread.id,
    host,
    title: nativeTitle(thread),
    titleState: thread.name?.trim() ? 'synced' : 'preview',
    preview: [...preview.slice(0, 512)].slice(0, 180).join(''),
    agentNickname: thread.agentNickname || spawn?.agent_nickname || null,
    agentRole: thread.agentRole || spawn?.agent_role || null,
    cwd: thread.cwd || '',
    createdAt: thread.createdAt ?? 0,
    updatedAt: thread.updatedAt ?? thread.createdAt ?? 0,
    status: typeof rawStatus === 'string' ? rawStatus : rawStatus?.type || 'notLoaded',
    activeFlags: rawStatus?.activeFlags ?? [],
    model: thread.model ?? null,
    effort: thread.reasoningEffort ?? null,
    canAcceptDirectInput: thread.canAcceptDirectInput ?? null,
    parentThreadId: thread.parentThreadId || spawn?.parent_thread_id || null,
    archived: thread.archived === true || /(?:^|[/\\])archived_sessions(?:[/\\]|$)/u.test(thread.path || ''),
  };
}

function imageReference(source) {
  if (typeof source !== 'string' || !source || source.length > 12 * 1024 * 1024) return null;
  if (/^https?:\/\//i.test(source) || /^data:image\/(?:png|jpeg|webp|gif|bmp|avif);base64,/i.test(source)) {
    return { source, kind: 'url' };
  }
  if (source.includes('://') && !/^file:\/\//i.test(source)) return null;
  return { source, kind: 'local' };
}

function imageResult(item) {
  if (item.savedPath) return item.savedPath;
  if (typeof item.result === 'string' && item.result.startsWith('data:image/')) return item.result;
  if (typeof item.result === 'string' && item.result.length > 64 && /^[a-zA-Z0-9+/]+={0,2}$/.test(item.result)) {
    const mime = item.result.startsWith('/9j/') ? 'image/jpeg' : 'image/png';
    return 'data:' + mime + ';base64,' + item.result;
  }
  return null;
}

function trimText(value) {
  return typeof value === 'string' ? value.slice(0, 16000) : '';
}

function nativeTime(value, factor = 1) {
  return Number.isFinite(value) && value > 0 ? value * factor : null;
}

function describeTurnTimes(turn) {
  return {
    turnStartedAt: nativeTime(turn?.startedAt, 1000),
    turnCompletedAt: nativeTime(turn?.completedAt, 1000),
    turnDurationMs: turnDuration(turn?.durationMs),
  };
}

function turnDuration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function mergeTurnTimes(preferred, fallback) {
  return {
    turnStartedAt: preferred?.turnStartedAt ?? fallback?.turnStartedAt ?? null,
    turnCompletedAt: preferred?.turnCompletedAt ?? fallback?.turnCompletedAt ?? null,
    turnDurationMs: preferred?.turnDurationMs ?? fallback?.turnDurationMs ?? null,
  };
}

function describeNativeAgents(item) {
  if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string' && item.agentThreadId) {
    const kind = typeof item.kind === 'string' ? item.kind : item.kind?.type;
    const name = item.agentNickname || item.agentName || trimText(item.agentPath).split('/').filter(Boolean).at(-1);
    const status = ({ started: 'running', completed: 'completed', interrupted: 'interrupted' })[kind];
    return [{ id: item.agentThreadId, name: trimText(name) || undefined, status, model: trimText(item.model) || undefined }];
  }
  if (item.type !== 'collabAgentToolCall') return [];
  const states = item.agentsStates && typeof item.agentsStates === 'object' ? item.agentsStates : {};
  const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
  const ids = [...new Set([...receivers, ...Object.keys(states)])]
    .filter((id) => typeof id === 'string' && id && id !== item.senderThreadId).slice(0, 64);
  return ids.map((id) => ({
    id,
    status: typeof states[id]?.status === 'string' ? states[id].status : undefined,
    output: trimText(states[id]?.message) || undefined,
    model: item.tool === 'spawnAgent' ? trimText(item.model) || undefined : undefined,
  }));
}

function commandActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.flatMap((action) => ['read', 'listFiles', 'search', 'unknown'].includes(action?.type) ? [{ type: action.type }] : []);
}

function activityText(item) {
  switch (item.type) {
    case 'commandExecution': {
      const actions = commandActions(item.commandActions);
      return { label: 'Command', text: trimText(item.command), detail: trimText(item.aggregatedOutput),
        ...(actions.length ? { commandActions: actions } : {}) };
    }
    case 'fileChange':
      return {
        label: 'File changes',
        text: (item.changes || []).map((change) => change.path).filter(Boolean).join('\n'),
      };
    case 'reasoning':
      return { label: 'Reasoning', text: (item.summary || []).map(trimText).join('\n') };
    case 'mcpToolCall':
      return { label: 'Tool', text: [item.server, item.tool].filter(Boolean).join(' · ') };
    case 'dynamicToolCall':
      return { label: 'Tool', text: item.tool || '' };
    case 'collabAgentToolCall': {
      const agentAction = trimText(item.tool) || undefined;
      return { label: 'Codex agent', text: [agentAction, item.status].filter(Boolean).join(' · '), agentAction };
    }
    case 'subAgentActivity': {
      const agentAction = trimText(typeof item.kind === 'string' ? item.kind : item.kind?.type) || undefined;
      return { label: 'Codex agent', text: [item.agentPath, agentAction].filter(Boolean).join(' · '), agentAction };
    }
    case 'webSearch':
      return { label: 'Web search', text: item.query || '' };
    case 'plan':
      return { label: 'Plan', text: trimText(item.text) };
    case 'contextCompaction':
      return { label: 'Context compacted', text: '' };
    case 'imageView':
      return { label: 'Image', text: '' };
    case 'imageGeneration':
      return { label: 'Image generation', text: trimText(item.revisedPrompt) };
    default:
      return null;
  }
}

function describeItem(item, envelope = {}) {
  if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') return null;
  const cwd = item.cwd || envelope.cwd;
  const base = {
    id: item.id,
    kind: item.type,
    ...(typeof cwd === 'string' && path.isAbsolute(cwd) ? { cwd } : {}),
    turnId: envelope.turnId ?? null,
    startedAt: nativeTime(envelope.startedAtMs) ?? nativeTime(item.startedAtMs),
    completedAt: nativeTime(envelope.completedAtMs) ?? nativeTime(item.completedAtMs),
    turnStartedAt: envelope.turnStartedAt ?? null,
    turnCompletedAt: envelope.turnCompletedAt ?? null,
    turnDurationMs: turnDuration(envelope.turnDurationMs),
    images: [],
  };
  if (item.type === 'userMessage') {
    const parts = item.content ?? [];
    return {
      ...base,
      role: 'user',
      clientId: item.clientId ?? item.clientUserMessageId ?? null,
      text: parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n'),
      images: parts.filter((part) => part.type === 'image' || part.type === 'localImage')
        .map((part) => imageReference(part.path || part.url)).filter(Boolean),
    };
  }
  if (item.type === 'agentMessage') {
    return { ...base, role: 'assistant', text: visibleDelegationText(item.text), phase: item.phase ?? null };
  }
  const activity = activityText(item);
  if (!activity) return null;
  const nativeAgents = describeNativeAgents(item);
  const image = imageReference(item.type === 'imageGeneration' ? imageResult(item) : item.type === 'imageView' ? item.path : null);
  return {
    ...base,
    ...activity,
    ...(nativeAgents.length ? { nativeAgents } : {}),
    role: 'activity',
    status: item.status ?? (item.type === 'subAgentActivity' ? nativeAgents[0]?.status : undefined) ?? null,
    exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
    failed: item.status === 'failed' || item.status === 'declined' || item.result?.isError === true || item.success === false,
    images: image ? [image] : [],
  };
}

function normalizeInputs(prompt, images, skills = []) {
  const input = [];
  if (typeof prompt === 'string' && prompt.trim()) {
    input.push({ type: 'text', text: prompt, text_elements: [] });
  }
  if (!Array.isArray(images) || images.length > 6) throw new Error('Attach up to six images per message.');
  for (const image of images) {
    if (typeof image !== 'string') throw new Error('Invalid image attachment.');
    if (/^data:image\/(?:png|jpeg|webp|gif);base64,[a-zA-Z0-9+/]+=*$/i.test(image)) {
      if (Buffer.byteLength(image) > 12 * 1024 * 1024) throw new Error('Each image attachment must be smaller than 8 MB.');
      input.push({ type: 'image', url: image });
    } else if (path.isAbsolute(image) && !image.includes('\0')) {
      input.push({ type: 'localImage', path: image });
    } else {
      throw new Error('Image attachments must use an absolute path or image data.');
    }
  }
  if (!Array.isArray(skills) || skills.length > 12 || !skills.every(validSkill)) throw new Error('Invalid Codex Skill selection.');
  for (const { name, path: filename } of skills) input.push({ type: 'skill', name, path: filename });
  if (!input.length) throw new Error('Enter a message or attach an image.');
  return input;
}

module.exports = { describeThread, describeItem, describeTurnTimes, mergeTurnTimes, normalizeInputs };
