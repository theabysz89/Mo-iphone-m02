/**
 * Phomemo M02 Pro over Web Bluetooth (Bluefy on iPhone, Chrome/Edge elsewhere).
 *
 * The printer is 300 dpi and takes a plain ESC/POS-style raster (GS v 0)
 * with 78 bytes (624 dots) per row, of which 576 dots actually print.
 * Protocol notes: github.com/onomuta/m02pro-tools, github.com/vivier/phomemo-tools
 */

export const PRINT_W = 576
const ROW_BYTES = 78
const MM = 300 / 25.4
const HEAT = [40, 60, 80, 100, 120, 140, 160, 200]
// Full 128-bit UUID strings: some iOS Web Bluetooth browsers (Bluefy) don't accept short numbers.
const uuid = (n: number) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`
const BLE = { services: [0xff00, 0xffe0, 0xae30].map(uuid), write: uuid(0xff02), notify: uuid(0xff03) }

/** Turn whatever a Bluetooth call threw into a readable message. */
export function bluetoothErrorText(e: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const x = e as any
  let base: string
  if (x instanceof Error || (x && typeof x === 'object' && (x.message || x.name))) base = [x.name, x.message].filter(Boolean).join(': ')
  else { try { base = typeof x === 'string' ? x : JSON.stringify(x) } catch { base = String(x) } }
  return `Bluetooth error (${base || 'unknown'}). Check that Bluetooth is on, the printer is on and not connected to another app or phone, and that Bluefy may use Bluetooth (iPhone Settings → Bluefy → Bluetooth). Then try again.`
}

export interface Settings {
  density: number // 1..8
  bright: number // extra brightening in percent, like Mo's --brightness
  feed: number // blank paper after a print, mm
  offset: number // left margin in dots
  interval: number // ms between BLE chunks
  split: boolean // send in 255-row blocks (the printer counts block bytes in 16 bits)
  reliable: boolean // wait for an acknowledgement after every chunk
  chunk: number // bytes per BLE packet
  speed: number // 1..7: heating dots per strobe (ESC 7 n1); lower = slower print, less current
}
const DEFAULTS: Settings = { density: 5, bright: 15, feed: 14, offset: 0, interval: 0, split: false, reliable: false, chunk: 180, speed: 3 }
const KEY = 'mo.web.printer.v6' // v6: faster sending + slower printer (printer outran the data on iPhone)
export const settings: Settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
export function saveSettings() { localStorage.setItem(KEY, JSON.stringify(settings)) }
export function resetSettings() { Object.assign(settings, DEFAULTS); saveSettings() }

export interface Bitmap { bits: Uint8Array; W: number; H: number } // bits: 1 = black

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
function withTimeout<T>(p: Promise<T>, ms: number, what = 'TIMEOUT'): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(what)), ms))])
}

type Listener = () => void
const listeners = new Set<Listener>()
export function onPrinterChange(fn: Listener) { listeners.add(fn); return () => listeners.delete(fn) }
const emit = () => listeners.forEach((f) => f())

/* eslint-disable @typescript-eslint/no-explicit-any */
let device: any = null
let ch: any = null
let noResp = true
let ackOK = false // does this printer/browser answer write-with-response quickly?
let queue: Promise<void> = Promise.resolve()
export const state = { battery: null as number | null, busy: false, progress: 0, connecting: false, lastMessage: '', rate: 0 }

type Done = 'complete' | 'cancelled' | 'timeout'
let waiters: ((r: Done) => void)[] = []
function finishWaiters(r: Done) { const w = waiters; waiters = []; w.forEach((f) => f(r)) }
/** Wait until the printer says the page is done. Sending the next job earlier desyncs its raster parser. */
function waitForPrintComplete(ms: number): Promise<Done> {
  if (!notifying) return sleep(Math.min(ms, 4000)).then(() => 'timeout' as Done)
  return new Promise((res) => {
    const t = setTimeout(() => { waiters = waiters.filter((f) => f !== done); res('timeout') }, ms)
    const done = (r: Done) => { clearTimeout(t); res(r) }
    waiters.push(done)
  })
}

export const bluetoothAvailable = () => !!(navigator as any).bluetooth
export const isConnected = () => !!(device && device.gatt && device.gatt.connected && ch)
export const printerName = () => (device && device.name) || 'M02 Pro'

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

/** Find the print channel on a connected device. */
async function setup(dev: any, probe = true) {
  const server = await dev.gatt.connect()
  await sleep(150)
  let service: any = null
  for (const u of BLE.services) { try { service = await server.getPrimaryService(u); break } catch { /* next */ } }
  if (!service) throw new Error('Printer service not found. Turn the printer off and on, then try again.')
  let c: any
  try { c = await service.getCharacteristic(BLE.write) } catch {
    c = (await service.getCharacteristics()).find((x: any) => x.properties.writeWithoutResponse || x.properties.write)
  }
  if (!c) throw new Error('The printer has no writable channel.')
  noResp = !!c.properties.writeWithoutResponse
  // Some iOS browsers never resolve acknowledged writes to this printer, which
  // froze printing at 0%. Probe once with a harmless ESC @ and remember.
  if (probe) ackOK = false
  if (probe && c.properties.write && c.writeValueWithResponse) {
    try { await withTimeout(c.writeValueWithResponse(new Uint8Array([0x1b, 0x40])), 1500); ackOK = true } catch { ackOK = false }
  }
  if (!ackOK && !noResp) ackOK = true // no other way to write; rely on the timeout below
  try {
    const n = await service.getCharacteristic(BLE.notify)
    await n.startNotifications()
    n.addEventListener('characteristicvaluechanged', (ev: any) => {
      const b = new Uint8Array(ev.target.value.buffer)
      // 1A 04 nn = battery; A1..A4 are Phomemo's "almost empty" codes (see Phomymo)
      const LOW: Record<number, number> = { 0xa4: 0, 0xa3: 3, 0xa2: 5, 0xa1: 10 }
      for (let i = 0; i + 2 < b.length; i++) if (b[i] === 0x1a && b[i + 1] === 0x04) {
        const v = b[i + 2]
        if (v in LOW) state.battery = LOW[v]; else if (v <= 100) state.battery = v
      }
      // 1A 0F 0C = page finished, 1A 0B B8 = job rejected (see Phomymo's waitForPrintComplete)
      for (let i = 0; i + 2 < b.length; i++) {
        if (b[i] === 0x1a && b[i + 1] === 0x0f && b[i + 2] === 0x0c) finishWaiters('complete')
        if (b[i] === 0x1a && b[i + 1] === 0x0b && b[i + 2] === 0xb8) finishWaiters('cancelled')
      }
      state.lastMessage = Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(' ')
      emit()
    })
    notifying = true
  } catch { /* battery is optional */ }
  ch = c
  if (probe) queryBattery()
}

let notifying = false
function queryBattery() {
  if (!notifying || !ch) return
  const w = ch.writeValueWithoutResponse ? ch.writeValueWithoutResponse.bind(ch) : ch.writeValue.bind(ch)
  withTimeout(w(new Uint8Array([0x1f, 0x11, 0x08])), 2000).catch(() => undefined)
}

let manualDisconnect = false
async function reconnect(): Promise<boolean> {
  if (!device || manualDisconnect) return false
  for (let i = 0; i < 3; i++) {
    try { await sleep(400 + i * 600); await setup(device, false); emit(); return true } catch { /* retry */ }
  }
  return false
}

export async function connect(showAll = false): Promise<boolean> {
  const bt = (navigator as any).bluetooth
  if (!bt) throw new Error('This browser has no Bluetooth. On iPhone, open this page in the Bluefy app.')
  state.connecting = true; emit()
  try {
    let dev: any
    try {
      // Bluefy on iPhone shows an empty list with name/service filters, so list everything there.
      if (showAll || isIOS) dev = await bt.requestDevice({ acceptAllDevices: true, optionalServices: BLE.services })
      else try {
        dev = await bt.requestDevice({
          filters: [{ namePrefix: 'M02' }, { namePrefix: 'Mr.in' }, { namePrefix: 'T02' }, { services: [BLE.services[0]] }],
          optionalServices: BLE.services,
        })
      } catch (e: any) {
        if (e && e.name === 'NotFoundError') return false // picker cancelled
        console.warn('Filtered Bluetooth picker failed, showing all devices instead:', e)
        dev = await bt.requestDevice({ acceptAllDevices: true, optionalServices: BLE.services })
      }
    } catch (e: any) {
      if (e && e.name === 'NotFoundError') return false // picker cancelled
      console.error('Bluetooth requestDevice failed:', e)
      throw new Error(bluetoothErrorText(e))
    }
    if (dev !== device) {
      dev.addEventListener('gattserverdisconnected', () => { ch = null; emit(); if (!state.busy) reconnect() })
    }
    device = dev; manualDisconnect = false
    try { await setup(dev) } catch (e) { throw new Error(e instanceof Error && /service|channel/.test(e.message) ? e.message : bluetoothErrorText(e)) }
    return true
  } finally { state.connecting = false; emit() }
}

export function disconnect() { manualDisconnect = true; try { device?.gatt?.disconnect() } catch { /* ignore */ } ch = null; emit() }

const useAck = () => !!ch && ((settings.reliable && ackOK) || !noResp || !ch.writeValueWithoutResponse)

async function send(bytes: Uint8Array | number[]) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (!ch) throw new Error('LOST')
  if (useAck()) {
    try {
      return await withTimeout(ch.writeValueWithResponse ? ch.writeValueWithResponse(buf) : ch.writeValue(buf), 10000)
    } catch (e) {
      if ((e as Error).message === 'TIMEOUT') { ackOK = false; throw new Error('STALLED') }
      throw e
    }
  }
  return withTimeout(ch.writeValueWithoutResponse(buf), 4000)
}

export function buildRaster(img: Bitmap, totalRows: number, offset: number): Uint8Array {
  const out = new Uint8Array(ROW_BYTES * totalRows)
  const x0 = Math.max(0, Math.min(offset | 0, ROW_BYTES * 8 - img.W))
  for (let y = 0; y < img.H; y++) {
    const row = y * ROW_BYTES, src = y * img.W
    for (let x = 0; x < img.W; x++) if (img.bits[src + x]) { const X = x + x0; out[row + (X >> 3)] |= 0x80 >> (X & 7) }
  }
  return out
}

// Raster bytes the printer still expects from an interrupted job. If a print
// breaks off, the printer keeps waiting for the rest of that block and would
// swallow the next job as picture data (shifted, repeating bands), so the
// next job first pads it out with blank bytes.
let pending = 0

/** Send one chunk; on a dropped connection, reconnect and carry on. */
async function sendSafe(chunk: Uint8Array | number[]) {
  try { return await send(chunk) } catch (e) {
    if ((e as Error).message === 'STALLED') throw new Error('The printer stopped answering, so I switched to fast sending. Turn the printer off and on, then print again.')
    if (isConnected() && (e as Error).message !== 'LOST') throw e
    if (await reconnect()) return send(chunk)
    throw new Error('The printer connection dropped. Tap “Connect printer” and print again.')
  }
}

async function printNow(img: Bitmap) {
  if (!isConnected() && !(await reconnect())) throw new Error('Printer not connected. Tap “Connect printer” at the top first.')
  const S = settings
  const HT = img.H + Math.round(S.feed * MM)
  const bytes = buildRaster(img, HT, S.offset)
  const hdr = (rows: number) => new Uint8Array([0x1d, 0x76, 0x30, 0x00, ROW_BYTES & 255, ROW_BYTES >> 8, rows & 255, rows >> 8])
  const CHUNK = Math.max(20, Math.min(512, S.chunk | 0 || 128))
  state.busy = true; state.progress = 0; emit()
  try {
    if (pending > 0) { // finish the broken-off block with white rows
      const pad = new Uint8Array(pending)
      for (let i = 0; i < pad.length; i += CHUNK) { await sendSafe(pad.subarray(i, i + CHUNK)); pending = Math.max(0, pending - CHUNK) }
      pending = 0
      await sleep(300)
    }
    await sendSafe([0x10, 0xff, 0xfe, 0x01]); await sleep(50) // wake
    await sendSafe([0x1b, 0x40]); await sleep(100) // ESC @
    await sendSafe([0x1b, 0x37, Math.min(7, Math.max(1, S.speed | 0 || 7)), HEAT[Math.min(8, Math.max(1, S.density)) - 1], 2]); await sleep(30) // heat
    const t0 = Date.now()
    const block = S.split ? 255 : HT
    for (let y = 0; y < HT; y += block) {
      const rows = Math.min(block, HT - y)
      const data = bytes.subarray(y * ROW_BYTES, (y + rows) * ROW_BYTES)
      await sendSafe(hdr(rows))
      pending = data.length
      for (let i = 0; i < data.length; i += CHUNK) {
        const part = data.subarray(i, Math.min(i + CHUNK, data.length))
        await sendSafe(part)
        pending -= part.length
        const gap = S.interval
        if (gap) await sleep(gap)
        state.progress = (y * ROW_BYTES + i) / bytes.length
        state.rate = Math.round((y * ROW_BYTES + i) / Math.max(1, Date.now() - t0)) // KB/s (bytes per ms)
        emit()
      }
    }
    pending = 0
    state.progress = 1; emit()
    // Like Phomymo: short pause, tiny ESC J feed, then wait for "page finished"
    await sleep(300)
    await sendSafe([0x1b, 0x4a, 8])
    const r = await waitForPrintComplete(30000)
    if (r === 'cancelled') throw new Error('The printer rejected the print. Turn it off and on, then try again.')
    await sleep(300)
  } finally { state.busy = false; state.progress = 0; emit() }
}

/** Queue a bitmap for printing; jobs run one after another (decklists). */
export function printBitmap(img: Bitmap): Promise<void> {
  const job = queue.then(() => printNow(img))
  queue = job.catch(() => undefined)
  return job
}

/* ---------- image processing (same recipe as scripts/build/dither_for_printer.py) ---------- */

function greyOf(src: CanvasImageSource & { width: number; height: number }, W: number) {
  const H = Math.round((src.height * W) / src.width)
  const c = document.createElement('canvas'); c.width = W; c.height = H
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H)
  g.imageSmoothingQuality = 'high'
  g.drawImage(src, 0, 0, W, H)
  const d = g.getImageData(0, 0, W, H).data
  const grey = new Float32Array(W * H)
  let sum = 0
  for (let i = 0; i < W * H; i++) { const v = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; grey[i] = v; sum += v }
  return { grey, W, H, mean: sum / (W * H) }
}

export function ditherImage(src: CanvasImageSource & { width: number; height: number }): Bitmap {
  const { grey, W, H, mean } = greyOf(src, PRINT_W)
  let f = mean < 100 && mean >= 1 ? 140 / mean : 1 // auto-brighten dark art
  f += settings.bright / 100
  if (f > 1) for (let i = 0; i < grey.length; i++) grey[i] = Math.min(255, grey[i] * f)
  const bits = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { // Floyd–Steinberg
    const i = y * W + x, old = grey[i], nw = old < 128 ? 0 : 255, err = old - nw
    bits[i] = nw === 0 ? 1 : 0
    if (x + 1 < W) grey[i + 1] += (err * 7) / 16
    if (y + 1 < H) {
      if (x > 0) grey[i + W - 1] += (err * 3) / 16
      grey[i + W] += (err * 5) / 16
      if (x + 1 < W) grey[i + W + 1] += err / 16
    }
  }
  return { bits, W, H }
}

export function stack(parts: Bitmap[], gap = 24): Bitmap {
  const W = parts[0].W
  const H = parts.reduce((a, p) => a + p.H, 0) + gap * (parts.length - 1)
  const bits = new Uint8Array(W * H); let y = 0
  for (const p of parts) { bits.set(p.bits, y * W); y += p.H + gap }
  return { bits, W, H }
}

export function bitmapToBlobUrl(img: Bitmap): Promise<string> {
  const c = document.createElement('canvas'); c.width = img.W; c.height = img.H
  const g = c.getContext('2d')!, id = g.createImageData(img.W, img.H)
  for (let i = 0; i < img.bits.length; i++) { const v = img.bits[i] ? 0 : 255; id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = v; id.data[i * 4 + 3] = 255 }
  g.putImageData(id, 0, 0)
  return new Promise((res) => c.toBlob((b) => res(URL.createObjectURL(b!)), 'image/png'))
}

/**
 * Diagnostic print: a frame at the 576-dot edges, a vertical line every 96 dots
 * and a numbered rule every 50 rows. Straight lines = width is right;
 * lines that jump sideways partway = bytes were lost in transfer.
 */
export function testPattern(): Bitmap {
  const W = PRINT_W, H = 600
  const c = document.createElement('canvas'); c.width = W; c.height = H
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H)
  g.fillStyle = '#000'
  g.fillRect(0, 0, W, 4); g.fillRect(0, H - 4, W, 4); g.fillRect(0, 0, 4, H); g.fillRect(W - 4, 0, 4, H)
  for (let x = 96; x < W; x += 96) g.fillRect(x - 1, 0, 2, H)
  g.font = 'bold 28px sans-serif'; g.textBaseline = 'top'
  for (let y = 50; y < H; y += 50) {
    g.fillRect(0, y, 40, 2)
    g.fillStyle = '#fff'; g.fillRect(10, y + 6, 70, 30); g.fillStyle = '#000'
    g.fillText(String(y), 12, y + 8)
  }
  g.fillRect(W / 2 - 40, 0, 80, 20) // marks the top
  const d = g.getImageData(0, 0, W, H).data
  const bits = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) bits[i] = d[i * 4] < 128 ? 1 : 0
  return { bits, W, H }
}
