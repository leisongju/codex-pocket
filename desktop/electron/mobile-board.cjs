'use strict';

const path = require('node:path');
const { taskCode } = require('./task-code.cjs');

const relative = 'codex-pocket-board.md';
const marker = '<!-- codex-pocket-board:v1 ';
const maximumBytes = 1024 * 1024;

function escapeHeading(text) {
  return String(text || '').replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}[\]<>#]/g, '\\$&');
}

function boardMarkdown({ project, items, hostId, prefix, statusLabels, now = new Date() }) {
  const tasks = items.filter((item) => item.workspaceId === project.workspaceId && item.projectId === project.id && !item.archivedAt && !item.trashedAt)
    .sort((a, b) => a.number - b.number).map((item) => {
      const attempt = item.attempts?.find(({ id }) => id === item.runId);
      const sessionHost = item.sessionHostId || attempt?.hostId || item.hostId || project.hostId;
      const directory = attempt?.directory || item.directory || '';
      const customLabel = project.customStages?.find(({ id }) => id === item.customStageId)?.label;
      const session = sessionHost === hostId && /^[\w-]{1,128}$/.test(item.sessionId || '') && path.posix.isAbsolute(directory)
        ? { id: item.sessionId, directory } : undefined;
      return { id: item.id, number: taskCode(item, prefix), title: item.title, status: customLabel || statusLabels[item.status] || item.status,
        description: item.description?.slice(0, 2800) || '', session };
    });
  const snapshot = { projectId: project.id, project: project.name, updatedAt: now.toISOString(), tasks };
  const text = [marker + Buffer.from(JSON.stringify(snapshot)).toString('base64url') + ' -->',
    '# ' + escapeHeading(project.name), '更新时间 ' + snapshot.updatedAt,
    ...tasks.map((task) => `## ${task.number} ${escapeHeading(task.title)}\n\n状态 ${escapeHeading(task.status)}\n\n${task.description}`),
  ].join('\n\n') + '\n';
  if (Buffer.byteLength(text) > maximumBytes) throw new Error('此项目看板快照超过 1 MiB，请先归档旧任务。');
  return text;
}

function snapshotOwner(text) {
  const first = text.split('\n', 1)[0];
  if (!first.startsWith(marker) || !first.endsWith(' -->')) return undefined;
  try { return JSON.parse(Buffer.from(first.slice(marker.length, -4), 'base64url').toString('utf8')).projectId; }
  catch { return undefined; }
}

async function shareMobileBoard({ id, location }, { team, items, hosts, knowledge, statusLabels }) {
  const project = team.projects.find((entry) => entry.id === id);
  if (!project) throw new Error('找不到此项目。');
  const environment = location === 'main' ? project : /^alt:\d+$/.test(location || '') ? project.environments?.[Number(location.slice(4))] : undefined;
  const host = hosts.find(({ id }) => id === environment?.hostId);
  if (!host?.alias || !path.posix.isAbsolute(environment?.directory || '')) throw new Error('请选择已配置 SSH 目录的项目环境。');
  const scope = { projectId: project.id, location, relative };
  let previous;
  try { previous = await knowledge.read(scope); }
  catch (error) { if (error.message !== '资料文件不存在。') throw error; }
  if (previous && snapshotOwner(previous.text) !== project.id) throw new Error('此目录已有同名文件或其他项目的快照。请选择另一个项目目录。');
  return knowledge.save({ ...scope, revision: previous?.revision ?? null,
    text: boardMarkdown({ project, items, hostId: host.id, prefix: team.workspaces.find(({ id }) => id === project.workspaceId)?.taskPrefix || 'CP', statusLabels }),
  });
}

module.exports = { boardMarkdown, shareMobileBoard };
