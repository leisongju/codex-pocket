'use strict';

function parseWorkerResult(output) {
  try {
    const value = typeof output === 'string' ? JSON.parse(output) : output;
    if (!['completed', 'blocked'].includes(value?.outcome) || typeof value.summary !== 'string' || !value.summary.trim() || !Array.isArray(value.checks) ||
        value.checks.length > 40 || value.checks.some((check) => typeof check?.criterion !== 'string' ||
          !check.criterion.trim() || typeof check.evidence !== 'string' || typeof check.passed !== 'boolean' ||
          (check.criterionId != null && (typeof check.criterionId !== 'string' || !/^acceptance-[a-f0-9]{16}$/.test(check.criterionId))) ||
          (check.evidenceRef != null && typeof check.evidenceRef !== 'string') ||
          (check.passed && !check.evidence.trim()))) return;
    const deliverables = [];
    if (Array.isArray(value.deliverables)) {
      for (const entry of value.deliverables.slice(0, 60)) {
        const file = typeof entry?.path === 'string' && entry.path.trim();
        if (!file || file.length > 3000 || /[\u0000-\u001f\u007f]/.test(entry.path) ||
            file.startsWith('#') || /^(?:~(?:[^/\\]*)[/\\]|[/\\]{2})/.test(file) ||
            /^[^/\\\s@]+@[^/\\\s:]+:/.test(file) ||
            (/^[a-z][a-z\d+.-]*:/i.test(file) && !/^[a-z]:[/\\]/i.test(file)) ||
            /(?:^|[/\\])\.{1,2}$|[/\\]$/.test(file)) continue;
        const label = typeof entry.label === 'string' ? entry.label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 250) : '';
        deliverables.push({ path: file, label: label || undefined });
      }
    }
    return { outcome: value.outcome, summary: value.summary, checks: value.checks, deliverables };
  } catch { /* Old runtimes can return ordinary text. */ }
}

function formatWorkerReport({ summary, checks }) {
  if (!checks.length) return summary;
  const lines = checks.map(({ criterion, evidence, evidenceRef, passed }) => {
    const title = criterion.trim().replace(/\s*\r?\n\s*/g, ' ');
    const detail = evidence.trim().replace(/\r?\n/g, '\n  ');
    const ref = evidenceRef?.trim().replace(/\r?\n/g, '\n  ');
    return '- ' + (passed ? '通过' : '待解决') + ' · ' + title + (detail ? ' · ' + detail : '') + (ref ? '\n  证据位置 · ' + ref : '');
  });
  return summary.trimEnd() + '\n\n### 核验记录\n\n' + lines.join('\n');
}

module.exports = { parseWorkerResult, formatWorkerReport };
