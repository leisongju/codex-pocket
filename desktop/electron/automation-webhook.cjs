const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

function webhookEnabled(rule) {
  return (rule.triggers || [{schedule: rule.schedule}]).some(t => t.schedule.type === 'webhook');
}

function createAutomationWebhook({ filename, trigger, changed, external = false }) {
  const externalListener = external ? null : createAutomationWebhook({ filename: filename + '-external', trigger, changed, external: true })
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
      const match = (external ? /^\/events\/([^/]+)$/ : /^\/automation\/([^/]+)\/([A-Za-z0-9_-]+)$/).exec(request.url)
      if (!match) { request.resume(); return respond(response, 404, { error: 'Webhook not found' }) }
      try {
        const bytes = await readPayload(request)
        if (bytes === null) return respond(response, 413, { error: 'Payload exceeds 64 KiB' })
        const payload = bytes.length ? JSON.parse(bytes.toString('utf8')) : undefined
        if (bytes.length && (!payload || typeof payload !== 'object')) return respond(response, 400, { error: 'Expected a JSON object or array' })
        const result = trigger(decodeURIComponent(match[1]), match[2], {
          ...(external ? { external: true, rawBody: bytes, signature: request.headers['x-hub-signature-256'] } : {}),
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
      if (server !== instance) return
      server = undefined
      if (preferredPort) listen(0)
    })
    instance.listen(preferredPort, external ? '0.0.0.0' : '127.0.0.1', () => {
      if (stopped || server !== instance) { instance.close(); return }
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
    const requested = state.automations.some(rule => webhookEnabled(rule) && (!external || rule.publicWebhook && rule.enabled))
    if (requested) start()
    else if (external && server) { server.close(); server.closeAllConnections(); server = undefined; port = undefined }
    if (!external) externalListener.snapshot(state)
    const address = externalListener?.address()
    return { ...state, automations: state.automations.map(({ webhookToken, ...automation }) => ({
      ...automation,
      ...(address && automation.publicWebhook && webhookToken ? { externalWebhookUrl: 'http://' + require('node:os').hostname() + ':' + address + '/events/' + encodeURIComponent(automation.id) } : {}),
      ...(port && webhookToken ? { webhookUrl: 'http://127.0.0.1:' + port + '/automation/' + encodeURIComponent(automation.id) + '/' + webhookToken } : {}),
    })) }
  }

  return { snapshot, address: () => port, shutdown() { externalListener?.shutdown(); stopped = true; server?.close(); server?.closeAllConnections() } }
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
