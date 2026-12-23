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
  speed: number // unused since v7
  half: boolean // print cards at half width: one small job, about 4x faster
  compact: boolean // small art + large text at full width, one or two short jobs
  noReminder: boolean // compact: leave out reminder text in parentheses
  onePass: boolean // full cards as one job without seams, see printOnePass
  inFlight: number // one pass: packets sent before the printer has confirmed them
}
const DEFAULTS: Settings = { density: 5, bright: 15, feed: 6, offset: 0, interval: 20, split: false, reliable: false, chunk: 128, speed: 3, half: false, compact: false, noReminder: true, onePass: true, inFlight: 1 }
const KEY = 'mo.web.printer.v7' // v7: small jobs + reconnect per part, official-app framing
export const settings: Settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
export function saveSettings() { localStorage.setItem(KEY, JSON.stringify(settings)) }
export function resetSettings() { Object.assign(settings, DEFAULTS); saveSettings() }

export interface Bitmap { bits: Uint8Array; W: number; H: number; feedMm?: number } // bits: 1 = black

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
export const state = { battery: null as number | null, batteryRaw: '', busy: false, progress: 0, connecting: false, lastMessage: '', rate: 0, report: '' }

type Done = 'complete' | 'cancelled' | 'timeout'
let waiters: ((r: Done) => void)[] = []
let page: Done | null = null // what the printer last said about the current page
function finishWaiters(r: Done) { page = r; const w = waiters; waiters = []; w.forEach((f) => f(r)) }

// Flow control: the printer confirms every packet with "01 nn" (nn = number of packets).
let unconfirmed = 0 // packets sent but not confirmed yet
let surplus = 0 // confirmations without a packet: the printer is running through old data
function confirmPackets(n: number) { for (; n > 0; n--) if (unconfirmed > 0) unconfirmed--; else surplus++ }

let wake: (() => void) | null = null
/** Resolves true as soon as the printer says something or the link drops, false after ms of silence. */
function printerEvent(ms: number): Promise<boolean> {
  return new Promise((res) => {
    const t = setTimeout(() => { wake = null; res(false) }, ms)
    wake = () => { clearTimeout(t); wake = null; res(true) }
  })
}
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
    const link = ++links
    n.addEventListener('characteristicvaluechanged', (ev: any) => {
      if (link !== links) return // left over from an earlier connection: would count confirmations twice
      const b = new Uint8Array(ev.target.value.buffer)
      // 1A 04 nn = battery; A1..A4 are Phomemo's "almost empty" codes (see Phomymo)
      const LOW: Record<number, number> = { 0xa4: 0, 0xa3: 3, 0xa2: 5, 0xa1: 10 }
      for (let i = 0; i + 2 < b.length; i++) if (b[i] === 0x1a && b[i + 1] === 0x04) {
        const v = b[i + 2]
        state.batteryRaw = `1a 04 ${v.toString(16).padStart(2, '0')}`
        if (v in LOW) state.battery = LOW[v]; else if (v <= 100) state.battery = v
      }
      // 1A 0F 0C = page finished, 1A 0B B8 = job rejected (see Phomymo's waitForPrintComplete)
      for (let i = 0; i + 2 < b.length; i++) {
        if (b[i] === 0x1a && b[i + 1] === 0x0f && b[i + 2] === 0x0c) finishWaiters('complete')
        if (b[i] === 0x1a && b[i + 1] === 0x0b && b[i + 2] === 0xb8) finishWaiters('cancelled')
      }
      if (b.length === 2 && b[0] === 0x01) confirmPackets(b[1])
      wake?.()
      state.lastMessage = Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(' ')
      emit()
    })
    notifying = true
  } catch { /* battery is optional */ }
  ch = c
  if (probe) queryBattery()
}

let notifying = false
let links = 0 // connections so far; only the newest one's listener counts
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

const onDisconnected = () => { ch = null; wake?.(); emit(); if (!state.busy) reconnect() }

export async function connect(showAll = false): Promise<boolean> {
  const bt = (navigator as any).bluetooth
  if (!bt) throw new Error('This browser has no Bluetooth. On iPhone, open this page in the Bluefy app.')
  state.connecting = true; emit()
  try {
    let dev: any
    try {
      // Bluefy: a combined name+service filter left the list empty, so on iPhone try the name alone;
      // if it stays empty, "Show all Bluetooth devices" lists everything.
      if (showAll) dev = await bt.requestDevice({ acceptAllDevices: true, optionalServices: BLE.services })
      else if (isIOS) dev = await bt.requestDevice({ filters: [{ namePrefix: 'M02' }], optionalServices: BLE.services })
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
    if (dev !== device) dev.addEventListener('gattserverdisconnected', onDisconnected)
    device = dev; manualDisconnect = false
    try { await setup(dev) } catch (e) { throw new Error(e instanceof Error && /service|channel/.test(e.message) ? e.message : bluetoothErrorText(e)) }
    return true
  } finally { state.connecting = false; emit() }
}

/**
 * Reconnect to the printer chosen earlier without the device list, where the browser allows it
 * (navigator.bluetooth.getDevices). Returns false if not supported or the printer is not in reach.
 */
export async function autoConnect(): Promise<boolean> {
  const bt = (navigator as any).bluetooth
  if (!bt || !bt.getDevices || isConnected() || state.connecting) return false
  state.connecting = true; emit()
  try {
    const list: any[] = await bt.getDevices()
    const dev = list.find((d) => /M02|Phomemo/i.test(d.name || '')) || list[0]
    if (!dev) return false
    if (dev !== device) dev.addEventListener('gattserverdisconnected', onDisconnected)
    device = dev; manualDisconnect = false
    await withTimeout(setup(dev), 8000)
    return true
  } catch { return false } finally { state.connecting = false; emit() }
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
  const x0 = Math.max(0, Math.min((offset | 0) + (img.W < PRINT_W ? (PRINT_W - img.W) >> 1 : 0), ROW_BYTES * 8 - img.W))
  for (let y = 0; y < img.H; y++) {
    const row = y * ROW_BYTES, src = y * img.W
    for (let x = 0; x < img.W; x++) if (img.bits[src + x]) { const X = x + x0; out[row + (X >> 3)] |= 0x80 >> (X & 7) }
  }
  return out
}

/*
 * How a print is sent (found by testing on an iPhone with Bluefy, Dec 2026):
 * - The M02 Pro takes the job framing the official app uses (vivier/phomemo-tools):
 *   ESC @, ESC a 1, GS v 0 with 78 bytes per row, ESC d n. No 10 FF FE 01 prefix, no ESC 7.
 * - Over Bluefy the printer executes a finished job again and again (reports 1A 0F 0C each
 *   time) until the connection drops. So every part is its own small job (<= ~16 KB, which
 *   always arrives intact), and on "page done" we disconnect at once, reconnect and send
 *   the next part.
 */
const SINGLE_ROWS = 290
const LEAD_ROWS = 16
const PART_ROWS = 200 // ~16 KB: proven on the real printer (270 rows with shorter pauses lost data)

const DROPPED = 'The printer connection dropped. Tap “Connect printer” and print again.'
const REJECTED = 'The printer rejected the print. Turn it off and on, then try again.'

const drop = () => { try { device.gatt.disconnect() } catch { /* ignore */ } ch = null }

async function connectForPart() {
  for (let i = 0; i < 4 && !isConnected(); i++) {
    try { await setup(device, false); emit() } catch { await sleep(800) }
  }
  if (!isConnected()) throw new Error(DROPPED)
}

async function printNow(img: Bitmap) {
  if (!isConnected() && !(await reconnect())) throw new Error('Printer not connected. Tap “Connect printer” at the top first.')
  const S = settings
  const HT = img.H + Math.round((img.feedMm ?? S.feed) * MM)
  if (S.onePass && notifying && HT > SINGLE_ROWS) return printOnePass(img)
  const bytes = buildRaster(img, HT, S.offset)
  const CHUNK = Math.max(20, Math.min(180, S.chunk | 0 || 128))
  const gap = S.interval | 0
  state.busy = true; state.progress = 0; emit()
  const t0 = Date.now()
  try {
    // Even parts, so the last one is never a tiny strip of blank feed rows (those ran slowly and repeated).
    // A single job right after connecting may be a bit larger (~22 KB arrived intact), which keeps compact cards to one part.
    const per = HT <= SINGLE_ROWS ? HT : Math.ceil(HT / Math.ceil(HT / PART_ROWS))
    // Cut where the picture is emptiest (white gap between text lines), so seams don't run through letters.
    const inkOf = (r: number) => { let n = 0; for (let i = r * ROW_BYTES, e = i + ROW_BYTES; i < e; i++) if (bytes[i]) n++; return n }
    const nParts = Math.ceil(HT / per), cuts: number[] = []
    for (let i = 1; i < nParts; i++) {
      const target = Math.round((HT * i) / nParts)
      let best = target, bestInk = inkOf(target)
      for (let d = 1; d <= 25 && bestInk > 0; d++) for (const r of [target - d, target + d]) {
        const k = inkOf(r); if (k < bestInk) { best = r; bestInk = k }
      }
      cuts.push(best)
    }
    cuts.push(HT)
    for (let y = 0, ci = 0; y < HT; y = cuts[ci++]) {
      if (y > 0) { await sleep(1200); await connectForPart(); await sleep(300) }
      const rows = cuts[ci] - y, last = cuts[ci] >= HT
      const data = bytes.subarray(y * ROW_BYTES, (y + rows) * ROW_BYTES)
      // Blank lead rows: between "page done" and our disconnect the printer starts the part
      // again for a moment; with a blank start that restart prints nothing visible.
      const lead = nParts > 1 ? LEAD_ROWS : LEAD_ROWS / 2, total = rows + lead
      const job = new Uint8Array(5 + 8 + lead * ROW_BYTES + data.length + (last ? 3 : 0))
      job.set([0x1b, 0x40, 0x1b, 0x61, 0x01, 0x1d, 0x76, 0x30, 0x00, ROW_BYTES & 255, ROW_BYTES >> 8, total & 255, total >> 8])
      job.set(data, 13 + lead * ROW_BYTES)
      if (last) job.set([0x1b, 0x64, 0x02], 13 + lead * ROW_BYTES + data.length)
      const done = waitForPrintComplete(20000)
      for (let i = 0; i < job.length; i += CHUNK) {
        await send(job.subarray(i, Math.min(i + CHUNK, job.length)))
        if (gap) await sleep(gap)
        state.progress = (y * ROW_BYTES + Math.min(i, data.length)) / bytes.length
        state.rate = Math.round((y * ROW_BYTES + i) / Math.max(1, Date.now() - t0))
        emit()
      }
      const r = await done
      drop() // stops the printer from running this part again
      if (r === 'cancelled') throw new Error(REJECTED)
    }
    state.report = `${nParts} part${nParts > 1 ? 's' : ''}, ${((Date.now() - t0) / 1000).toFixed(1)} s`
    state.progress = 1; emit()
    await sleep(500)
    await connectForPart().catch(() => undefined) // stay connected for the next card
  } finally { state.busy = false; state.progress = 0; emit() }
}

/*
 * One-pass printing (two full cards in a row came out clean on the real printer, about 11 s per card, 23 Dec 2026):
 * - The printer confirms every packet with "01 01" on the notify channel. Sending the next one only
 *   after that keeps both in step; sending by the clock garbled every job above about 24 KB.
 * - Blocks of at most 255 rows, like the official app. "02 b6 00" on connect = packets up to 182 bytes.
 * - After "page done" the printer still runs on into old data, so we disconnect at once here too.
 */
const BLOCK_ROWS = 255
const PACKET = 180
const FEED_MM = 7 // about what one ESC d 2 feeds, estimated from prints

// The old data the printer runs into is picture data, which it then reads as commands. These byte
// values (LF, CR, DLE, ESC, FS, GS, US) start commands, so move one dot by a column or two instead.
const HARMLESS: Record<number, number> = { 0x0a: 0x22, 0x0d: 0x25, 0x10: 0x20, 0x1b: 0x33, 0x1c: 0x34, 0x1d: 0x35, 0x1f: 0x37 }

function onePassJob(img: Bitmap): Uint8Array {
  const raster = buildRaster(img, img.H, settings.offset).map((b) => HARMLESS[b] ?? b)
  const feeds = 1 + Math.ceil((img.feedMm ?? settings.feed) / FEED_MM)
  const job = new Uint8Array(5 + 8 * Math.ceil(img.H / BLOCK_ROWS) + raster.length + 3 * feeds)
  job.set([0x1b, 0x40, 0x1b, 0x61, 0x01])
  let o = 5
  for (let y = 0; y < img.H; y += BLOCK_ROWS) {
    const rows = Math.min(BLOCK_ROWS, img.H - y)
    job.set([0x1d, 0x76, 0x30, 0x00, ROW_BYTES, 0, rows, 0], o)
    job.set(raster.subarray(y * ROW_BYTES, (y + rows) * ROW_BYTES), o + 8)
    o += 8 + rows * ROW_BYTES
  }
  for (; o < job.length; o += 3) job.set([0x1b, 0x64, 0x02], o)
  return job
}

async function printOnePass(img: Bitmap) {
  const job = onePassJob(img), total = Math.ceil(job.length / PACKET)
  state.busy = true; state.progress = 0; state.report = ''; emit()
  const t0 = Date.now()
  const seconds = () => ((Date.now() - t0) / 1000).toFixed(1)
  let sent = 0, silent = 0
  unconfirmed = 0; page = null
  try {
    for (let i = 0; i < job.length; i += PACKET) {
      while (unconfirmed >= settings.inFlight && ch) {
        if (await printerEvent(1500)) silent = 0
        else if (++silent <= 2) unconfirmed-- // a lost confirmation must not stop the print
        else if (silent > 12) throw new Error('The printer stopped answering. Turn it off and on, then print again.')
      }
      if (!ch) throw new Error(DROPPED)
      if (page === 'cancelled') throw new Error(REJECTED)
      unconfirmed++; sent++; surplus = 0; page = null
      await send(job.subarray(i, i + PACKET)).catch((e) => { throw isConnected() ? e : new Error(DROPPED) })
      state.progress = i / job.length
      state.rate = Math.round(i / Math.max(1, Date.now() - t0))
      emit()
    }
    const end = Date.now() + 8000
    while (ch && !page && surplus < 3 && Date.now() < end) await printerEvent(500)
    const result = page
    drop() // stops the printer from running on
    state.report = `${sent}/${total} packets, ${seconds()} s, ${result ?? (surplus ? 'ran on' : 'no reply')}`
    if (result === 'cancelled') throw new Error(REJECTED)
    state.progress = 1; emit()
    await sleep(result === 'complete' ? 1200 : 3000) // without "page done" it may still be printing the end
    await withTimeout(connectForPart(), 15000).then(() => sleep(300), () => undefined) // ready for the next card
  } catch (e) {
    drop()
    state.report ||= `stopped at ${sent}/${total} packets, ${seconds()} s`
    throw e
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

export function ditherImage(src: CanvasImageSource & { width: number; height: number }, width?: number): Bitmap {
  const { grey, W, H, mean } = greyOf(src, width ?? (settings.half ? PRINT_W / 2 : PRINT_W))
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
