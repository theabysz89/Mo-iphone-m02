/**
 * "Printer" window for the browser build: connect button, status, print
 * settings and a test print. Plain DOM so Mo's Vue components stay untouched.
 */
import {
  autoConnect, bluetoothAvailable, bluetoothErrorText, connect, disconnect, isConnected, onPrinterChange, printBitmap, printerName,
  resetSettings, saveSettings, settings, state, testPattern, type Settings,
} from './printer'

declare const __WEB_BUILD__: string

const css = `
.mo-web-printer { margin-bottom: 0.75rem; }
.mo-web-printer .mwp-body { padding: 0.5rem 0.75rem; display: flex; flex-direction: column; gap: 0.5rem; }
.mo-web-printer .mwp-row { display: flex; align-items: center; gap: 0.5rem; }
.mo-web-printer .mwp-status { flex: 1; }
.mo-web-printer .mwp-dot { width: 0.75rem; height: 0.75rem; border-radius: 50%; border: 2px solid currentColor; flex: none; }
.mo-web-printer .mwp-dot[data-s=on] { background: #2c2; }
.mo-web-printer .mwp-dot[data-s=busy] { background: #fc3; }
.mo-web-printer .mwp-err { color: #b00; font-size: 0.85em; }
.mo-web-printer .mwp-bar { height: 6px; border: 1px solid currentColor; }
.mo-web-printer .mwp-bar > div { height: 100%; background: currentColor; width: 0; }
.mo-web-printer details summary { cursor: pointer; }
.mo-web-printer .mwp-set { display: grid; grid-template-columns: auto 1fr 2.5em; gap: 0.35rem 0.5rem; align-items: center; margin-top: 0.5rem; font-size: 0.9em; }
.mo-web-printer .mwp-set input[type=range] { width: 100%; }
.admin-link { display: none !important; }
`

const SLIDERS: [keyof Settings, string, number, number, number][] = [
  ['bright', 'Brighten art', 0, 60, 5],
  ['feed', 'Paper after print (mm)', 0, 40, 2],
  ['offset', 'Left margin (dots)', 0, 48, 2],
  ['interval', 'Send delay (ms)', 0, 60, 5],
  ['chunk', 'Packet size (bytes)', 60, 240, 20],
  ['inFlight', 'One pass: packets at once', 1, 4, 1],
]

let errorText = ''
export function showPrintError(e: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const x = e as any
  errorText = x instanceof Error ? x.message : x && x.message ? String(x.message) : bluetoothErrorText(x)
  render()
}

let root: HTMLElement | null = null

function build() {
  const style = document.createElement('style'); style.textContent = css; document.head.append(style)
  root = document.createElement('div')
  root.className = 'window mo-web-printer'
  root.innerHTML = `
    <div class="title-bar"><span>Printer</span></div>
    <div class="mwp-body">
      <div class="mwp-row">
        <div class="mwp-dot"></div>
        <div class="mwp-status"></div>
        <button type="button" class="action-btn primary mwp-connect"></button>
      </div>
      <button type="button" class="action-btn mwp-all">List empty? Show all Bluetooth devices</button>
      <div class="mwp-bar" hidden><div></div></div>
      <div class="mwp-err" hidden></div>
      <details>
        <summary>Print settings</summary>
        <div class="mwp-set">
          ${SLIDERS.map(([k, label, min, max, step]) => `<label for="mwp-${k}">${label}</label><input type="range" id="mwp-${k}" data-k="${k}" min="${min}" max="${max}" step="${step}"><output data-o="${k}"></output>`).join('')}
        </div>
        <label style="display:flex;gap:.5rem;align-items:center;margin-top:.5rem"><input type="checkbox" data-k="onePass"> Full cards in one pass: faster, no seams (new)</label>
        <label style="display:flex;gap:.5rem;align-items:center;margin-top:.5rem"><input type="checkbox" data-k="half"> Half-size cards (faster)</label>
        <label style="display:flex;gap:.5rem;align-items:center;margin-top:.5rem"><input type="checkbox" data-k="compact"> Compact: small art + large text (fastest)</label>
        <label style="display:flex;gap:.5rem;align-items:center;margin-top:.5rem"><input type="checkbox" data-k="noReminder"> Compact: leave out reminder text</label>
        <div class="mwp-row" style="margin-top:.5rem">
          <button type="button" class="action-btn mwp-test">Test print</button>
          <button type="button" class="action-btn mwp-reset">Reset</button>
        </div>
        <div style="font-size:.75em;opacity:.6;margin-top:.5rem">Version ${__WEB_BUILD__} · <span class="mwp-last"></span></div>
      </details>
    </div>`
  root.querySelector('.mwp-connect')!.addEventListener('click', async () => {
    errorText = ''
    try { if (isConnected()) disconnect(); else await connect() } catch (e) { showPrintError(e) }
    render()
  })
  root.querySelector('.mwp-all')!.addEventListener('click', async () => {
    errorText = ''
    try { await connect(true) } catch (e) { showPrintError(e) }
    render()
  })
  root.querySelector('.mwp-test')!.addEventListener('click', () => { errorText = ''; printBitmap(testPattern()).catch(showPrintError) })
  root.querySelector('.mwp-reset')!.addEventListener('click', () => { resetSettings(); render() })
  root.querySelectorAll<HTMLInputElement>('[data-k]').forEach((el) => el.addEventListener('input', () => {
    const k = el.dataset.k as keyof Settings
    ;(settings as unknown as Record<string, number | boolean>)[k] = el.type === 'checkbox' ? el.checked : +el.value
    saveSettings(); render()
  }))
  onPrinterChange(render)
  render()
  autoConnect().catch(() => undefined) // same printer as last time, if the browser allows it
}

function render() {
  if (!root) return
  const on = isConnected()
  const dot = root.querySelector<HTMLElement>('.mwp-dot')!
  dot.dataset.s = state.busy || state.connecting ? 'busy' : on ? 'on' : ''
  root.querySelector('.mwp-status')!.textContent = !bluetoothAvailable()
    ? 'No Bluetooth here. On iPhone, open this page in Bluefy.'
    : state.connecting ? 'Connecting…'
    : on ? `${printerName()}${state.battery != null ? ` · ${state.battery}%` : ''}${state.busy ? ' · printing…' : ''}`
    : 'Not connected'
  const btn = root.querySelector<HTMLButtonElement>('.mwp-connect')!
  btn.textContent = on ? 'Disconnect' : 'Connect printer'
  btn.classList.toggle('primary', !on)
  btn.disabled = state.connecting || !bluetoothAvailable()
  root.querySelector<HTMLElement>('.mwp-all')!.hidden = on || !bluetoothAvailable()
  const bar = root.querySelector<HTMLElement>('.mwp-bar')!
  bar.hidden = !state.busy
  ;(bar.firstElementChild as HTMLElement).style.width = `${Math.round(state.progress * 100)}%`
  root.querySelector('.mwp-last')!.textContent = (state.lastMessage ? `printer said: ${state.lastMessage}` : 'no printer messages yet') + (state.rate ? ` · ${state.rate} KB/s` : '') + (state.batteryRaw ? ` · battery ${state.batteryRaw}` : '') + (state.report ? ` · last card: ${state.report}` : '')
  const err = root.querySelector<HTMLElement>('.mwp-err')!
  const low = on && state.battery != null && state.battery <= 20
    ? `Printer battery low (${state.battery}%). Charge it: on a low battery prints stop partway and the printer switches off.` : ''
  const msg = [errorText, low].filter(Boolean).join(' ')
  err.hidden = !msg; err.textContent = msg
  root.querySelectorAll<HTMLInputElement>('[data-k]').forEach((el) => {
    const v = (settings as unknown as Record<string, number | boolean>)[el.dataset.k!]
    if (el.type === 'checkbox') el.checked = !!v; else el.value = String(v)
  })
  root.querySelectorAll<HTMLElement>('[data-o]').forEach((o) => {
    const v = settings[o.dataset.o as keyof Settings]
    o.textContent = o.dataset.o === 'density' ? `${v}/8` : String(v)
  })
}

function mount() {
  const container = document.querySelector('#app .container')
  if (!container) return false
  if (!root) build()
  container.prepend(root!)
  return true
}

if (!mount()) {
  const obs = new MutationObserver(() => { if (mount()) obs.disconnect() })
  obs.observe(document.documentElement, { childList: true, subtree: true })
}
