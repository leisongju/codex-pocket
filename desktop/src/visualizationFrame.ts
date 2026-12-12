// Runs only in the opaque, script-only report sandbox. Never expose Pocket IPC,
// chat contents or a way for a fragment to send a message to the model.
function installVisualization(key: string, initial: unknown) {
  const post = (data: object) => parent.postMessage({ visualization: key, ...data }, '*')
  const api = {
    widgetState: initial,
    async setWidgetState(value: unknown) {
      const state = JSON.stringify(value)
      if (!state || state.length > 16384) return
      api.widgetState = value
      post({ state })
    },
  }
  Object.assign(window, { openai: api })
  window.addEventListener('error', event => {
    if (event instanceof ErrorEvent && !event.message.startsWith('ResizeObserver loop')) post({ failed: true })
  })
  window.addEventListener('unhandledrejection', () => post({ failed: true }))
  window.addEventListener('DOMContentLoaded', () => {
    let last = 0
    const resize = () => {
      const height = Math.ceil(document.body.getBoundingClientRect().height)
      if (height > 0 && height !== last) post({ height: last = height })
    }
    new ResizeObserver(resize).observe(document.body)
    resize()
  }, { once: true })
}

export function visualizationFrame(key: string, saved?: string) {
  const args = JSON.stringify([key, saved ? JSON.parse(saved) : null]).replaceAll('<', '\\u003c')
  return { style, script: '(' + installVisualization.toString() + ')(...' + args + ')' }
}

// Codex emits fragments, not complete documents. Supply their common layout,
// control and data-table styles inside the iframe only.
const style = `
:root {
  color-scheme: light dark; --font-size-base: 14px;
  --foreground: light-dark(#26262e,#ececf1); --background: light-dark(#fff,#19191d);
  --muted: light-dark(#f2f2f5,#28282e); --muted-foreground: light-dark(#646473,#b4b4c2);
  --border: light-dark(#e5e5eb,#38383f); --input: var(--border);
  --primary: var(--foreground); --primary-foreground: var(--background);
  --card: var(--muted); --card-foreground: var(--foreground); --secondary: var(--muted);
  --secondary-foreground: var(--foreground); --accent: var(--muted); --accent-foreground: var(--foreground);
  --blue: light-dark(#2864c7,#78aeff); --orange: light-dark(#c06317,#f8a367); --green: light-dark(#148369,#54c9aa);
  --red: light-dark(#c33946,#ff8492); --purple: light-dark(#6550ac,#b4a1ff); --yellow: light-dark(#987118,#eac260);
  --ring: var(--purple); --destructive: var(--red);
  --viz-series-1: var(--blue); --viz-series-2: var(--orange); --viz-series-3: var(--green);
  --viz-series-4: var(--purple); --viz-series-5: var(--red); --viz-series-6: var(--yellow);
}
* { box-sizing: border-box }
body { display: flow-root; margin: 0; color: var(--foreground); font: var(--font-size-base)/1.5 system-ui,sans-serif; overflow-wrap: anywhere }
h1,h2,h3,p { margin: 0 } h1 { font-size: 1.3em } h2,h3 { font-size: 1.1em }
h1,h2,h3,th,.form-label { font-weight: 500 }
img,svg,canvas { max-width: 100% }
.viz-controls,.viz-row,.nav { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-block: 10px }
.viz-controls > .form-label { flex: 1 1 max(180px, 45%); min-width: 0 }
.viz-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(160px,100%),1fr)); gap: 10px }
.card { background: var(--card); padding: 12px; border-radius: 10px }
.viz-stat-value { font-size: 1.5em; font-weight: 500 }
button,input,select,textarea { font: inherit; color: inherit; accent-color: var(--ring) }
button,select,.form-control { border: 1px solid var(--border); background: var(--background); border-radius: 8px; padding: 6px 10px; max-width: 100% }
.form-select,.form-control,.form-range { display: block; margin-top: 4px; width: 100% }
button,select,.form-check { cursor: pointer }
button:enabled:hover { border-color: var(--ring) }
button:disabled { opacity: .5; cursor: default }
.btn-primary,button[aria-pressed=true],button[aria-selected=true] { background: var(--primary); color: var(--primary-foreground) }
.form-check { display: inline-flex; align-items: center; gap: 7px }
.form-check input { margin: 0; width: 16px; height: 16px }
.table-responsive { overflow-x: auto }
.table { width: 100%; border-collapse: collapse; text-align: start; margin-block: 8px }
.table :is(th,td) { text-align: start; padding: 8px; border-bottom: 1px solid var(--border) }
.table-sm :is(th,td) { padding: 5px 6px }
.table thead,.text-muted { color: var(--muted-foreground) }
.table .text-end,.text-end { text-align: end; font-variant-numeric: tabular-nums }
.table .text-center,.text-center { text-align: center }
.text-nowrap { white-space: nowrap }
.tabular-nums { font-variant-numeric: tabular-nums }
.text-small { font-size: max(11px,.86em) }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }
`
