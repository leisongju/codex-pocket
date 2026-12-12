'use strict';

const { constants } = require('node:fs');
const { open, realpath } = require('node:fs/promises');
const path = require('node:path');
const transport = require('./codex-transport.cjs');
const { normalizeUsage, usageDifference } = require('./codex-extras.cjs');
const { recordedPlanCall } = require('./codex-delegation.cjs');

const tailLimit = 2 * 1024 * 1024;
// Keep the remote filter in sync with the events the local parser consumes.
const profileEvent = /"(token_count|turn_context|task_started|task_complete|turn_started|turn_completed|turn_aborted)"/;
const planCall = 'pocket_delegate_work';
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = (value) => typeof value === 'string' && value.trim() ? value : null;

function usageFrom(last, capacity) {
  const used = count(last);
  if (used === null) return null;
  const limit = count(capacity);
  return { used, capacity: limit > 0 ? limit : null };
}

function normalizeContextUsage(value) {
  return usageFrom(value?.last?.totalTokens, value?.modelContextWindow);
}

function normalizeThreadSettings(value) {
  const settings = {};
  if (typeof value !== 'object' || !value) return settings;
  if (text(value.model)) settings.model = value.model;
  const effort = value.effort ?? value.reasoningEffort ?? value.modelReasoningEffort;
  if (text(effort)) settings.effort = effort;
  else if (value.effort === null || value.reasoningEffort === null) settings.effort = null;
  if (text(value.serviceTier)) settings.tier = value.serviceTier;
  else if (value.serviceTier === null) settings.tier = 'default';
  return settings;
}

function settingsPatch(value) {
  const settings = {};
  for (const [key, native] of [['model', 'model'], ['effort', 'effort'], ['tier', 'serviceTier']]) {
    const entry = value?.[key];
    if (entry === undefined || entry === '') continue;
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 160 || /[\x00-\x1f]/.test(entry)) {
      throw new Error('Codex model settings are invalid.');
    }
    settings[native] = entry.trim();
  }
  return settings;
}

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 100_000_000_000 ? value * 1000 : value;
  if (typeof value === 'string') {
    const valueMs = Date.parse(value);
    if (Number.isFinite(valueMs)) return valueMs;
  }
  return null;
}

function readRolloutProfile(data, planningTurnId) {
  const result = { settings: {}, contextUsage: null, turnTimes: new Map(), turnUsages: new Map() };
  if (!data?.length) return result;
  const lines = data.toString('utf8').split('\n');
  let foundSettings = false;
  let turnUsage;
  let readingPlan = false;
  let plan;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!profileEvent.test(line) && !(readingPlan && line.includes(planCall))) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const payload = event?.payload;
    if (event?.type === 'event_msg' && payload) {
      if (['task_complete', 'turn_completed', 'turn_aborted'].includes(payload.type)) {
        turnUsage = typeof payload.turn_id === 'string' ? { id: payload.turn_id } : undefined;
        if (planningTurnId) {
          readingPlan = payload.turn_id === planningTurnId && payload.type !== 'turn_aborted';
          plan = undefined;
        }
      } else if (payload.type === 'token_count' && turnUsage && (!payload.turn_id || payload.turn_id === turnUsage.id)) {
        const total = normalizeUsage(payload.info?.total_token_usage);
        if (total) {
          turnUsage.end ??= total;
          turnUsage.start = usageDifference(total, normalizeUsage(payload.info?.last_token_usage));
        }
      } else if (['task_started', 'turn_started'].includes(payload.type)) {
        if (readingPlan && payload.turn_id === planningTurnId && plan) result.planningPlan = plan;
        readingPlan = false;
        if (turnUsage && turnUsage.id === payload.turn_id) {
          const usage = usageDifference(turnUsage.end, turnUsage.start);
          if (usage) result.turnUsages.set(turnUsage.id, usage);
        }
        turnUsage = undefined;
      }
    }
    if (readingPlan && !plan && event?.type === 'response_item' && payload) plan = recordedPlanCall(payload);
    if (event?.type === 'turn_context' && !foundSettings && payload) {
      foundSettings = true;
      result.settings = normalizeThreadSettings({
        model: payload.model,
        effort: payload.effort ?? payload.reasoning_effort,
        serviceTier: Object.hasOwn(payload, 'service_tier') ? payload.service_tier : payload.serviceTier,
      });
    }
    if (event?.type === 'event_msg' && !result.contextUsage && payload?.type === 'token_count') {
      result.contextUsage = usageFrom(payload.info?.last_token_usage?.total_tokens, payload.info?.model_context_window);
    }
    if (typeof payload?.turn_id === 'string') {
      const times = result.turnTimes.get(payload.turn_id) ?? {};
      if (event?.type === 'turn_context') times.turnStartedAt ??= timestamp(event.timestamp);
      if (event?.type === 'event_msg') {
        if (payload.type === 'task_started' || payload.type === 'turn_started') {
          times.turnStartedAt = timestamp(payload.started_at) ?? timestamp(event.timestamp) ?? times.turnStartedAt;
        } else if (['task_complete', 'turn_completed', 'turn_aborted'].includes(payload.type)) {
          times.turnStartedAt ??= timestamp(payload.started_at);
          times.turnCompletedAt ??= timestamp(payload.completed_at) ?? timestamp(event.timestamp);
          times.turnDurationMs ??= count(payload.duration_ms);
        }
      }
      if (times.turnStartedAt != null || times.turnCompletedAt != null || times.turnDurationMs != null) result.turnTimes.set(payload.turn_id, times);
    }
  }
  return result;
}

async function readLocalRolloutTail(home, filename) {
  const [root, resolved] = await Promise.all([realpath(home), realpath(filename)]);
  const relative = path.relative(root, resolved);
  if (!['sessions', 'archived_sessions'].includes(relative.split(path.sep, 1)[0])) return null;
  const handle = await open(resolved, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(info.size, tailLimit));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, info.size - bytes.length + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function lookupRolloutProfile({ thread, host, codexHome, config, planningTurnId }) {
  const filename = thread.path;
  const paths = host ? path.posix : path;
  if (typeof codexHome !== 'string' || !paths.isAbsolute(codexHome) ||
      typeof filename !== 'string' || !paths.isAbsolute(filename) || paths.extname(filename) !== '.jsonl') return null;
  try {
    const bytes = host
      ? await transport.readRemoteRolloutTail({ host, codexHome, filename, config, limit: tailLimit,
          pattern: profileEvent.source + (planningTurnId ? '|' + planCall : '') })
      : await readLocalRolloutTail(codexHome, filename);
    return readRolloutProfile(bytes, planningTurnId);
  } catch {
    return null;
  }
}

module.exports = {
  lookupRolloutProfile, normalizeContextUsage, normalizeThreadSettings, readRolloutProfile, settingsPatch,
};
