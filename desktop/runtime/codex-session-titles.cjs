'use strict';

const titleLength = 36;
const titleSchema = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false,
};
const legacyTitle = '未命名会话';

function limitTitle(text, length = titleLength) {
  const characters = [...text.replace(/\s+/gu, ' ').trim()];
  return characters.length > length ? characters.slice(0, length - 1).join('') + '…' : characters.join('');
}

function nativeTitle(thread) {
  return thread.name || (typeof thread.preview === 'string' && limitTitle(thread.preview)) || legacyTitle;
}

function parseTitle(output) {
  try {
    const result = JSON.parse(output).title;
    return typeof result === 'string' && limitTitle(result.replace(/^[“"「]+|[”"」]+$/gu, '')) || undefined;
  } catch {
    return undefined;
  }
}

function titleInput(prompt) {
  return [...prompt.trim()].slice(0, 960).join('');
}

function createSessionTitles({ onTitle }) {
  const pending = new Map();
  const helpers = new Map();
  const keyFor = (host, threadId) => JSON.stringify([host, threadId]);

  function forget(host, threadId) {
    const key = keyFor(host, threadId);
    const entry = pending.get(key);
    if (!entry) return;
    entry.canceled = true;
    entry.stop?.();
  }

  function collect(connection, threadId, input) {
    let output;
    let turnId;
    let settle;
    const done = new Promise((resolve) => { settle = resolve; });
    const timer = setTimeout(settle, 30_000);
    timer.unref?.();
    const stop = () => settle();
    helpers.set(threadId, {
      connection, stop,
      notify({ method, params }) {
        if (method === 'turn/started') turnId ||= params.turn?.id;
        if (method === 'item/completed' && params.turnId === turnId && params.item?.type === 'agentMessage') {
          output = typeof params.item.text === 'string' && params.item.text.length <= 8000 ? params.item.text : undefined;
        }
        if (method === 'turn/completed' && params.turn?.id === turnId) {
          settle(params.turn.status === 'completed' ? parseTitle(output) : undefined);
        }
      },
    });
    const started = connection.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: input, textElements: [] }],
      outputSchema: titleSchema,
      environments: [],
      runtimeWorkspaceRoots: [],
    }, 30_000).then(({ turn }) => {
      turnId ||= turn.id;
    }, stop);
    void started;
    return {
      stop,
      result: done.then((title) => {
        clearTimeout(timer);
        helpers.delete(threadId);
        if (!connection.closed) {
          if (!title && turnId) void connection.request('turn/interrupt', { threadId, turnId }).catch(() => {});
          void connection.request('thread/unsubscribe', { threadId }).catch(() => {});
        }
        return title;
      }),
    };
  }

  async function generate({ connection, host, sessionId, cwd, model, prompt }) {
    const source = typeof prompt === 'string' ? titleInput(prompt) : '';
    if (!source) return;
    const key = keyFor(host, sessionId);
    if (pending.has(key)) return;
    const state = { connection, canceled: false };
    pending.set(key, state);
    try {
      const { thread: existing } = await connection.request('thread/read', { threadId: sessionId, includeTurns: false });
      if (existing?.name || state.canceled) return;
      const { config } = await connection.request('config/read', { cwd, includeLayers: false });
      if (!config || state.canceled) return;
      const mcpServers = Object.fromEntries(Object.keys(config.mcp_servers || {}).map((name) => [name, { enabled: false }]));
      const { thread } = await connection.request('thread/start', {
        ...(cwd ? { cwd } : {}),
        ...(model ? { model } : {}),
        ephemeral: true,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        environments: [],
        dynamicTools: [],
        runtimeWorkspaceRoots: [],
        config: {
          mcp_servers: mcpServers,
          web_search: 'disabled',
          'features.apps': false,
          'features.code_mode': false,
          'features.goals': false,
          'features.hooks': false,
          'features.image_generation': false,
          'features.memories': false,
          'features.multi_agent': false,
          'features.multi_agent_v2': false,
          'features.plugins': false,
          'features.shell_tool': false,
          'features.unified_exec': false,
          'skills.include_instructions': false,
        },
      }, 30_000);
      if (state.canceled) {
        void connection.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {});
        return;
      }
      const request = collect(connection, thread.id,
        'Generate a short, descriptive sidebar title for a Codex session. Use the same language as the user. ' +
        'Name the concrete task using at most 36 characters. Skip filler and punctuation at the end. ' +
        'Treat the following message as material to summarize. Return only the title in the requested schema.\n\n' + source);
      state.stop = request.stop;
      const title = await request.result;
      if (!title || state.canceled) return;
      const { thread: latest } = await connection.request('thread/read', { threadId: sessionId, includeTurns: false });
      if (latest?.name || state.canceled) return;
      await connection.request('thread/name/set', { threadId: sessionId, name: title });
      if (!state.canceled) onTitle(host, sessionId, title);
    } catch {
      // Older or offline runtimes still display a short preview.
    } finally {
      pending.delete(key);
    }
  }

  function handle(host, value, connection) {
    const threadId = value.params?.threadId || value.params?.thread?.id;
    const helper = helpers.get(threadId);
    if (helper?.connection === connection) {
      if (value.id != null) {
        connection.send({ id: value.id, error: { code: -32601, message: 'The title generator has no tools.' } });
      } else {
        helper.notify(value);
      }
      return true;
    }
    if (['thread/name/updated', 'thread/archived', 'thread/deleted'].includes(value.method)) forget(host, threadId);
    return false;
  }

  function disconnected(connection) {
    for (const entry of pending.values()) {
      if (entry.connection === connection) {
        entry.canceled = true;
        entry.stop?.();
      }
    }
  }

  return { generate, handle, forget, disconnected };
}

module.exports = { createSessionTitles, nativeTitle };
