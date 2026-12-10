'use strict';

const path = require('node:path');

const tokenFields = ['totalTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens'];

function normalizeUsage(snapshot) {
  const usage = Object.fromEntries(tokenFields.flatMap((name) => {
    const value = snapshot?.[name] ?? snapshot?.[name.replace(/[A-Z]/g, (char) => '_' + char.toLowerCase())];
    return Number.isSafeInteger(value) && value >= 0 ? [[name, value]] : [];
  }));
  return 'totalTokens' in usage ? usage : null;
}

function usageDifference(after, before) {
  if (!after || !before || after.totalTokens < before.totalTokens) return null;
  return Object.fromEntries(tokenFields.flatMap((field) =>
    !(field in after) || !(field in before) || after[field] < before[field]
      ? [] : [[field, after[field] - before[field]]]));
}

function nativeRateLimits(result) {
  function window(value) {
    if (!Number.isFinite(value?.usedPercent)) return undefined;
    return { usedPercent: value.usedPercent,
      ...(Number.isFinite(value.windowDurationMins) ? { windowDurationMins: value.windowDurationMins } : {}),
      ...(Number.isFinite(value.resetsAt) ? { resetsAt: value.resetsAt } : {}) };
  }
  const buckets = Object.entries(result?.rateLimitsByLimitId ?? {}).filter(([, item]) => item);
  if (!buckets.length && result?.rateLimits) buckets.push([result.rateLimits.limitId || 'codex', result.rateLimits]);
  return { limits: buckets.map(([key, item]) => ({
    id: item.limitId || key, name: item.limitName || undefined, primary: window(item.primary), secondary: window(item.secondary),
  })) };
}

function validSkill(entry) {
  return typeof entry?.name === 'string' && entry.name.trim() && entry.name.length <= 180 &&
    typeof entry.path === 'string' && !entry.path.includes('\0') && entry.path.length <= 4096 &&
    (path.posix.isAbsolute(entry.path) || path.win32.isAbsolute(entry.path));
}

function queueDraft(entry) {
  const text = [];
  const images = [];
  const skills = [];
  for (const item of entry.input ?? []) {
    if (item?.type === 'text' && typeof item.text === 'string' && !item.text_elements?.length) text.push(item.text);
    else if (item?.type === 'image' && typeof item.url === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(item.url) && !item.detail) images.push(item.url);
    else if (item?.type === 'localImage' && typeof item.path === 'string' && !item.detail &&
        (path.posix.isAbsolute(item.path) || path.win32.isAbsolute(item.path))) images.push(item.path);
    else if (item?.type === 'skill' && validSkill(item)) skills.push({ name: item.name, path: item.path });
    else throw new Error('该排队消息含当前编辑器无法无损恢复的输入。');
  }
  if (!text.length && !images.length && !skills.length) throw new Error('Codex 未提供完整的排队消息。');
  return { text: text.join('\n\n'), images, skills };
}

function connectionFailure(error) {
  return ['EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNREFUSED', 'ENETUNREACH', 'ENOTFOUND', 'POCKET_CONNECTION_UNAVAILABLE'].includes(error?.code) ||
    /connection (?:timed out|refused|reset|closed)|operation timed out|no route to host|network is unreachable|could not resolve hostname|broken pipe|codex (?:app-server|daemon) disconnected/i.test(error?.message || '');
}

module.exports = { connectionFailure, nativeRateLimits, normalizeUsage, queueDraft, usageDifference, validSkill };
