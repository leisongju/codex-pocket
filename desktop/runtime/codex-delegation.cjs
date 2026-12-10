'use strict';

const { createHash, randomUUID } = require('node:crypto');

const toolName = 'pocket_delegate_work';
const marker = '[[codex-pocket-delegation:';
const terminator = '\n[[/codex-pocket-delegation]]';
const boardWrites = new Set(['comment', 'deliver', 'remember', 'propose', 'consult', 'relay', 'submit_report']);
const workspaceReads = new Set(['list', 'read', 'describe', 'history', 'version', 'notes', 'context', 'ranges', 'plan_preview', 'binding_options', 'export']);

function createDelegation(options, prompt) {
  if (!options || typeof options.handle !== 'function' || !options.schema) return null;
  const additionalTools = (options.additionalTools || []).map(tool => createDelegation(tool, prompt)).filter(Boolean);
  return { ...options, additionalTools, prompt, nonce: randomUUID(), calls: new Map(), writes: new Map(), recentReads: new Map() };
}

function boardWriteKey(request) {
  const legacyWorkspace = ['people', 'list'].includes(request.action) && typeof request.query === 'string' && request.query.startsWith('pocket-workspace:');
  if (legacyWorkspace) {
    try {
      const call = JSON.parse(request.query.slice('pocket-workspace:'.length));
      if (call?.area) return boardWriteKey(call);
    } catch { /* The tool handler reports the invalid request. */ }
    return;
  }
  if (!boardWrites.has(request.action) && (!request.area || !request.action || workspaceReads.has(request.action))) return;
  const canonical = JSON.stringify(request, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function delegationTools(delegation) {
  return delegation ? [delegation, ...(delegation.additionalTools || [])] : [];
}

function delegationFor(delegation, name) {
  return delegationTools(delegation).find(tool => (tool.toolName || toolName) === name);
}

function routedDelegation(root, name, args) {
  const route = delegationFor(root, name);
  if (route && root.singleWorkspaceTool && name === 'pocket_workspace' && args?.area === 'board' &&
      args.action && args.action !== 'describe') {
    const { data = {}, id, query, action } = args;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('看板操作的 data 必须是对象。');
    return { delegation: root, args: { ...data, ...(id && { cardId: id }), ...(query && { query }), action } };
  }
  return { delegation: route, args };
}

function contextFor(delegation) {
  const value = delegation?.instructions;
  if (!value) return {};
  return { additionalContext: {
    'codex-pocket-work-board': {
      kind: 'application',
      value,
    },
  } };
}

function structuredTrailer(text, nonce) {
  if (!nonce || typeof text !== 'string') return null;
  const header = marker + nonce + ']]\n';
  const start = text.lastIndexOf(header);
  if (start < 0 || start > 0 && text[start - 1] !== '\n' || !text.trimEnd().endsWith(terminator)) return null;
  const content = text.trimEnd().slice(start + header.length, -terminator.length);
  if (!content || Buffer.byteLength(content) > 512 * 1024) return null;
  try {
    const value = JSON.parse(content);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function recordedPlanCall({ type, name, arguments: args, input } = {}) {
  let literal;
  if (type === 'function_call' && name === toolName) literal = args;
  if (type === 'custom_tool_call' && name === 'exec' && typeof input === 'string' && input.length <= 512 * 1024) {
    const call = input.match(/^\s*text\(\s*await\s+tools\.pocket_delegate_work\(\s*(\{[\s\S]*\})\s*\)\s*\)\s*;?\s*$/);
    // The tool bridge records JavaScript object literals. Accept only data that can be parsed as JSON.
    literal = call?.[1].replace(/"(?:[^"\\]|\\.)*"|[A-Za-z_$][\w$]*(?=\s*:)/g,
      (token) => token.startsWith('"') ? token : JSON.stringify(token));
  }
  if (typeof literal !== 'string' || literal.length > 512 * 1024) return;
  try {
    const { action, plan } = JSON.parse(literal) || {};
    if (action === 'create' && Array.isArray(plan?.tasks)) return plan;
  } catch { /* The recorded call was not a literal plan. */ }
}

function visibleDelegationText(text, nonce, streaming = false) {
  if (typeof text !== 'string') return '';
  const header = nonce ? marker + nonce + ']]' : marker;
  const atStart = text.startsWith(header);
  const atLine = atStart ? 0 : text.indexOf('\n' + header);
  if (atLine !== -1) {
    if (nonce || /^\[\[codex-pocket-delegation:[a-f0-9-]{36}\]\]\n[\s\S]+\n\[\[\/codex-pocket-delegation\]\]\s*$/.test(text.slice(atStart ? 0 : atLine + 1))) {
      return text.slice(0, atLine).trimEnd();
    }
  }
  if (!streaming || !nonce) return text;
  const start = text.lastIndexOf('\n') + 1;
  const tail = text.slice(start);
  if (tail && header.startsWith(tail)) return text.slice(0, start);
  return text;
}

module.exports = { toolName, createDelegation, boardWriteKey, delegationFor, routedDelegation, contextFor, structuredTrailer, visibleDelegationText, recordedPlanCall };
