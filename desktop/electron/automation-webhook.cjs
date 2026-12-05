const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

function createAutomationWebhook({ filename, trigger, changed }) {
  let server
  let port
  let stopped = false

  function respond(response, status, data) {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify(data))
  }

  function listen(preferredPort) {
    if (stopped) return
    const instance = http.createServer(async (request, response) => {
      if (request.method !== 'POST') { request.resume(); return respond(response, 405, { error: 'POST required' }) }
      const match = /^\/automation\/([^/]+)\/([A-Za-z0-9_-]+)$/.exec(request.url)
      if (!match) { request.resume(); return respond(response, 404, { error: 'Webhook not found' }) }
      try {
        const bytes = await readPayload(request)
        if (bytes === null) return respond(response, 413, { error: 'Payload exceeds 64 KiB' })
        const payload = bytes.length ? JSON.parse(bytes.toString('utf8')) : undefined
        if (bytes.length && (!payload || typeof payload !== 'object')) return respond(response, 400, { error: 'Expected a JSON object or array' })
        const result = trigger(decodeURIComponent(match[1]), match[2], {
          payload, key: request.headers['idempotency-key'] || request.headers['x-github-delivery'],
          event: request.headers['x-pocket-event'] || request.headers['x-github-event'] || request.headers['x-gitlab-event'],
          action: request.headers['x-pocket-action'],
        })
        respond(response, result.status === 'duplicate' ? 200 : 202, result)
      } catch (error) {
        const status = error.code === 'DISABLED' ? 409 : error.code === 'UNAUTHORIZED' || error instanceof URIError ? 404
          : error instanceof SyntaxError ? 400 : 500
        if (!response.destroyed) respond(response, status, { error: { 400: 'Invalid JSON', 404: 'Webhook not found',
          409: 'Automation paused', 500: 'Automation unavailable' }[status] })
      }
    })
    instance.requestTimeout = 10000
    instance.on('error', () => {
      if (server === instance) server = undefined
      if (preferredPort) listen(0)
    })
    instance.listen(preferredPort, '127.0.0.1', () => {
      if (stopped) { instance.close(); return }
      port = instance.address().port
      try {
        fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
        fs.writeFileSync(filename, String(port), { mode: 0o600 })
      } catch {}
      changed()
    })
    server = instance
  }

  function start() {
    if (server || stopped) return
    let preferredPort = 0
    try { preferredPort = Number(fs.readFileSync(filename, 'utf8')) } catch {}
    listen(Number.isInteger(preferredPort) && preferredPort > 1024 && preferredPort <= 65535 ? preferredPort : 0)
  }

  function snapshot(state) {
    if (state.automations.some(({ schedule }) => schedule.type === 'webhook')) start()
    return { ...state, automations: state.automations.map(({ webhookToken, ...automation }) => ({
      ...automation,
      ...(port && webhookToken ? { webhookUrl: 'http://127.0.0.1:' + port + '/automation/' + encodeURIComponent(automation.id) + '/' + webhookToken } : {}),
    })) }
  }

  return { snapshot, shutdown() { stopped = true; server?.close(); server?.closeAllConnections() } }
}

async function readPayload(request) {
  const maxBytes = 64 * 1024
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length <= maxBytes) chunks.push(chunk)
  }
  return length <= maxBytes ? Buffer.concat(chunks) : null
}

module.exports = { createAutomationWebhook }
