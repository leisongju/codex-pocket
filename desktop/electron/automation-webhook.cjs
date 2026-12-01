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
    const instance = http.createServer((request, response) => {
      request.resume()
      if (request.method !== 'POST') return respond(response, 405, { error: 'POST required' })
      const match = /^\/automation\/([^/]+)\/([A-Za-z0-9_-]+)$/.exec(request.url)
      if (!match) return respond(response, 404, { error: 'Webhook not found' })
      try {
        respond(response, 202, trigger(decodeURIComponent(match[1]), match[2]))
      } catch (error) {
        const status = error.code === 'DISABLED' ? 409 : error.code === 'UNAUTHORIZED' || error instanceof URIError ? 404 : 500
        respond(response, status, { error: status === 409 ? 'Automation paused' : status === 404 ? 'Webhook not found' : 'Automation unavailable' })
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

module.exports = { createAutomationWebhook }
