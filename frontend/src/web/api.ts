/**
 * Browser-only replacement for ../api.ts, used by the GitHub Pages build
 * (`npm run build:web`). Same exports, but instead of calling the Pi's Flask
 * server it gets cards from Scryfall, dithers them in the browser and prints
 * over Web Bluetooth (see ./printer.ts). Vite swaps it in via an alias, so
 * none of the Vue components need to change.
 */
import type {
  CardData, CardSearchResult, DecklistLookupResult, DecklistPrintEntry, Stats,
  TokenDetail, TokenSearchResult, Top8Index,
} from '../api'
import { ditherImage, PRINT_W, printBitmap, settings, stack, type Bitmap } from './printer'
import { showPrintError } from './bar'

export type {
  CardData, CardSearchResult, DecklistLookupResult, DecklistPrintEntry, Stats,
  TokenDetail, TokenSearchResult, Top8Index,
}

export function colorsFromManaCost(manaCost: string): string[] {
  return manaCost.toUpperCase().match(/[WUBRG]/g) ?? []
}

/* ---------- Scryfall ---------- */

const SCRY = 'https://api.scryfall.com'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sf = any

let last = 0
async function scry(path: string, init?: RequestInit): Promise<Sf> {
  const wait = 110 - (Date.now() - last) // Scryfall asks for at most ~10 requests/second
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  last = Date.now()
  let res: Response
  try {
    res = await fetch(SCRY + path, { ...init, headers: { Accept: 'application/json', ...(init?.headers ?? {}) } })
  } catch {
    throw new Error('No internet connection (Scryfall unreachable).')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const e = new Error(data.details || `Scryfall error ${res.status}`) as Error & { status?: number }
    e.status = res.status
    throw e
  }
  return data
}

const PAPER = 'game:paper -is:funny -t:token'
const cardCache = new Map<string, Sf>() // scryfall id -> card
const remember = (c: Sf) => { cardCache.set(c.id, c); return c }

async function getCard(id: string): Promise<Sf> {
  return cardCache.get(id) ?? remember(await scry(`/cards/${encodeURIComponent(id)}`))
}

function face(c: Sf) { return c.card_faces?.[0] ?? c }
function faceImages(c: Sf): string[] {
  const pick = (u: Sf) => u.large || u.normal || u.png
  if (c.image_uris) return [pick(c.image_uris)]
  return (c.card_faces ?? []).filter((f: Sf) => f.image_uris).map((f: Sf) => pick(f.image_uris))
}
function smallImage(c: Sf): string {
  const u = c.image_uris ?? c.card_faces?.[0]?.image_uris
  return u ? u.normal || u.small : ''
}
function mainType(c: Sf): string {
  const t = (face(c).type_line || c.type_line || '').toLowerCase()
  for (const k of ['creature', 'planeswalker', 'battle', 'instant', 'sorcery', 'artifact', 'enchantment', 'land']) if (t.includes(k)) return k
  return 'other'
}
function oracle(c: Sf): string {
  if (c.oracle_text != null) return c.oracle_text
  return (c.card_faces ?? []).map((f: Sf) => f.oracle_text || '').join('\n//\n')
}

/* ---------- dithered images (what the printer will print) ---------- */

const bitmaps = new Map<string, Promise<Bitmap>>() // scryfall id -> dithered card
const blobToId = new Map<string, string>() // blob url stem -> scryfall id
const IMG_CACHE = 'mo-web-images-v1'

async function loadImage(url: string): Promise<ImageBitmap | HTMLImageElement> {
  let res: Response | undefined
  try {
    const cache = await caches.open(IMG_CACHE)
    res = await cache.match(url)
    if (!res) { res = await fetch(url, { mode: 'cors' }); if (res.ok) await cache.put(url, res.clone()) }
  } catch { res = undefined }
  if (!res) {
    try { res = await fetch(url, { mode: 'cors' }) } catch { throw new Error('Could not download the card image (offline?).') }
  }
  if (!res.ok) throw new Error('Could not download the card image.')
  const blob = await res.blob()
  if ('createImageBitmap' in window) return createImageBitmap(blob)
  return new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail; i.src = URL.createObjectURL(blob) })
}

/** Compact layout: small art top left, name/cost/type beside it, rules text below in large type. */
async function compactBitmap(c: Sf): Promise<Bitmap> {
  const f = face(c), W = PRINT_W
  let text = oracle(c)
  if (settings.noReminder) {
    const stripped = text.replace(/ ?\([^()]*\)/g, '').replace(/\n{2,}/g, '\n').trim()
    if (stripped) text = stripped // keep it if the parentheses are the card's only text (basic lands, Dryad Arbor)
  }
  // Little or no rules text (tokens, vanilla creatures): bigger art and much bigger name/type/P/T.
  const big = text.length < 70
  const AW = big ? 240 : 200
  const u = c.image_uris ?? c.card_faces?.[0]?.image_uris
  const art = u?.art_crop ? ditherImage(await loadImage(u.art_crop), AW) : null
  const cv = document.createElement('canvas'); cv.width = W; cv.height = 1600
  const g = cv.getContext('2d')!
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, cv.height); g.fillStyle = '#000'; g.textBaseline = 'top'
  const wrap = (txt: string, font: string, lh: number, x: number, y: number, maxW: number, draw = true) => {
    g.font = font
    for (const para of txt.split('\n')) {
      let line = ''
      for (const word of para.split(' ')) {
        const t = line ? line + ' ' + word : word
        if (g.measureText(t).width > maxW && line) { if (draw) g.fillText(line, x, y); y += lh; line = word } else line = t
      }
      if (line) { if (draw) g.fillText(line, x, y); y += lh }
    }
    return y
  }
  const tx = art ? AW + 10 : 4, tw = W - tx - 4
  const k = big ? 1.6 : 1
  const px = (n: number) => Math.round(n * k)
  let y = wrap(f.name || c.name, `bold ${px(30)}px Georgia, serif`, px(34), tx, 2, tw)
  if (f.mana_cost) y = wrap(f.mana_cost.replace(/[{}]/g, (m: string) => (m === '{' ? '' : ' ')).trim(), `bold ${px(24)}px sans-serif`, px(28), tx, y + 2, tw)
  y = wrap(f.type_line || c.type_line || '', `italic ${px(22)}px Georgia, serif`, px(26), tx, y + 4, tw)
  const pt = f.power != null ? `${f.power}/${f.toughness}` : f.loyalty != null ? `Loyalty ${f.loyalty}` : ''
  if (pt) y = wrap(pt, `bold ${px(big ? 40 : 28)}px sans-serif`, px(big ? 44 : 32), tx, y + 4, tw)
  y = Math.max(y, art ? art.H : 0) + 6
  if (text) { g.fillRect(0, y, W, 2); y += 6 }
  // Rules text: drop reminder text in parentheses if wanted, and use the largest type that
  // still fits one print job (~225 rows incl. the part above), so short texts and tokens get big type.
  let size = 23
  for (const px of [36, 33, 30, 28, 26, 24]) if (wrap(text, `${px}px Georgia, serif`, Math.round(px * 1.15), 4, y, W - 8, false) <= 229) { size = px; break }
  y = wrap(text, `${size}px Georgia, serif`, Math.round(size * 1.15), 4, y, W - 8) + 2
  const H = y, d = g.getImageData(0, 0, W, H).data, bits = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) bits[i] = d[i * 4] < 140 ? 1 : 0
  if (art) for (let r = 0; r < art.H && r < H; r++) bits.set(art.bits.subarray(r * AW, (r + 1) * AW), r * W)
  return { bits, W, H, feedMm: 4.5 }
}

function bitmapFor(c: Sf): Promise<Bitmap> {
  const key = `${c.id}|${settings.compact ? (settings.noReminder ? 'c' : 'cr') : settings.half ? 'h' : 'f'}`
  let p = bitmaps.get(key)
  if (!p) {
    p = (async () => {
      if (settings.compact) return compactBitmap(c)
      const urls = faceImages(c)
      if (!urls.length) throw new Error(`No image for ${c.name}.`)
      const parts: Bitmap[] = []
      for (const u of urls) parts.push(ditherImage(await loadImage(u))) // double-faced: one continuous strip
      return stack(parts)
    })()
    p.catch(() => bitmaps.delete(key))
    bitmaps.set(key, p)
  }
  return p
}

/** Full-colour Scryfall image for the on-screen card (the print still uses the dithered/compact bitmap). */
function colorImage(c: Sf): string {
  const u = c.image_uris ?? c.card_faces?.[0]?.image_uris
  const url: string = u ? u.normal || u.large || u.small : ''
  if (url) blobToId.set(decodeURIComponent(url.split('/').pop() || '').split('?')[0], c.id)
  return url
}

/** Mo's components pass "filename" around; here it is a Scryfall id (or a preview blob stem). */
function idFromFilename(filename: string): string {
  const stem = decodeURIComponent(filename.split('/').pop() || '').split('?')[0]
  return blobToId.get(stem) ?? stem
}

async function printScryfallCard(id: string) {
  try {
    const c = await getCard(id)
    await printBitmap(await bitmapFor(c))
  } catch (e) { showPrintError(e); throw e }
}

async function toCardData(c: Sf): Promise<CardData> {
  remember(c)
  const f = face(c)
  return {
    name: c.name,
    type: c.type_line || f.type_line || '',
    manaCost: f.mana_cost || c.mana_cost || '',
    manaValue: c.cmc ?? 0,
    text: oracle(c),
    power: f.power ?? '',
    toughness: f.toughness ?? '',
    setCode: (c.set || '').toUpperCase(),
    card_type: mainType(c),
    cmc: c.cmc ?? 0,
    success: true,
    hasLocalImage: true,
    imageUrl: colorImage(c),
  }
}

/* ---------- the same API as ../api.ts ---------- */

export async function fetchStats(): Promise<Stats> {
  // Mo shows library counts from the Pi; Scryfall is the library here.
  const by: Record<string, number> = {}
  for (let i = 0; i <= 16; i++) if (i !== 14) by[String(i)] = 1
  return { total_cards: 0, total_creatures: 0, cards_by_type: {}, creatures_by_cmc: by, total_tokens: 0, has_token_images: true }
}

export async function searchCards(query: string): Promise<CardSearchResult[]> {
  const q = query.trim()
  if (!q) return []
  const full = /[:=<>"]/.test(q) ? `${q} ${PAPER}` : `name:"${q.replace(/"/g, '')}" ${PAPER}`
  let data: Sf
  try { data = await scry(`/cards/search?order=name&q=${encodeURIComponent(full)}`) } catch (e) {
    if ((e as { status?: number }).status === 404) return []
    throw e
  }
  return (data.data as Sf[]).slice(0, 60).map((c) => {
    remember(c)
    const f = face(c)
    return {
      name: c.name, type: c.type_line || f.type_line || '', card_type: mainType(c), cmc: c.cmc ?? 0,
      power: f.power ?? '', toughness: f.toughness ?? '', text: oracle(c), manaCost: f.mana_cost || c.mana_cost || '',
      filename: c.id, imageUrl: smallImage(c),
    }
  })
}

export function cardImageUrl(_cardType: string, _cmc: number, filename: string): string {
  const c = cardCache.get(idFromFilename(filename))
  return c ? smallImage(c) : ''
}

export async function printCard(_cardType: string, _cmc: number, filename: string): Promise<void> {
  await printScryfallCard(idFromFilename(filename))
}

export async function searchTokens(query: string): Promise<TokenSearchResult[]> {
  const q = query.trim().replace(/"/g, '')
  if (!q) return []
  let data: Sf
  try { data = await scry(`/cards/search?order=name&include_extras=true&q=${encodeURIComponent(`t:token game:paper name:"${q}"`)}`) } catch (e) {
    if ((e as { status?: number }).status === 404) return []
    throw e
  }
  return (data.data as Sf[]).slice(0, 60).map((c) => {
    remember(c)
    const f = face(c)
    return { id: c.id, name: c.name, type: c.type_line || '', colors: c.colors ?? f.colors ?? [], power: f.power ?? '', toughness: f.toughness ?? '', keywords: c.keywords ?? [] }
  })
}

export async function fetchToken(tokenId: string): Promise<TokenDetail> {
  const c = await getCard(tokenId)
  const f = face(c)
  return {
    id: c.id, name: c.name, type: c.type_line || '', power: f.power ?? '', toughness: f.toughness ?? '',
    colors: c.colors ?? f.colors ?? [], keywords: c.keywords ?? [], oracle_text: oracle(c),
    success: true, hasLocalImage: true, imageUrl: colorImage(c),
  }
}

export async function printToken(tokenId: string): Promise<void> {
  await printScryfallCard(tokenId)
}

export async function decklistLookup(names: string[]): Promise<DecklistLookupResult[]> {
  const out: DecklistLookupResult[] = []
  for (let i = 0; i < names.length; i += 75) { // Scryfall collection limit
    const batch = names.slice(i, i + 75)
    const data = await scry('/cards/collection', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: batch.map((name) => ({ name: name.split(' // ')[0] })) }),
    })
    const byName = new Map<string, Sf>()
    for (const c of data.data as Sf[]) {
      remember(c)
      byName.set(c.name.toLowerCase(), c)
      byName.set(String(face(c).name).toLowerCase(), c)
    }
    for (const name of batch) {
      const c = byName.get(name.toLowerCase()) ?? byName.get(name.split(' // ')[0].toLowerCase())
      out.push(c
        ? { name, found: true, imageUrl: smallImage(c), card_type: mainType(c), cmc: c.cmc ?? 0, filename: c.id, text: oracle(c), type: c.type_line || '' }
        : { name, found: false, imageUrl: '', card_type: '', cmc: 0, filename: '', text: '', type: '' })
    }
  }
  return out
}

export async function printDecklist(cards: DecklistPrintEntry[]): Promise<void> {
  for (const entry of cards) for (let n = 0; n < entry.quantity; n++) await printScryfallCard(idFromFilename(entry.filename))
}

const BASE = import.meta.env.BASE_URL
export async function fetchTop8Index(): Promise<Top8Index> {
  const res = await fetch(`${BASE}top8/index.json`)
  if (!res.ok) throw new Error('No deck lists yet.')
  return res.json()
}

export async function fetchTop8Deck(format: string, file: string): Promise<string> {
  const res = await fetch(`${BASE}top8/${encodeURIComponent(format)}/${encodeURIComponent(file)}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

/** Random card at a mana value. Like Mo's server, it prints right away unless previewOnly. */
export async function randomCard(
  cardType: string,
  cmc: number,
  opts: { subtype?: string; previewOnly?: boolean } = {},
): Promise<CardData> {
  const q = `t:${cardType} cmc=${cmc} ${opts.subtype ? `t:${opts.subtype.toLowerCase()} ` : ''}${PAPER}`
  let c: Sf
  try { c = await scry(`/cards/random?q=${encodeURIComponent(q)}`) } catch (e) {
    if ((e as { status?: number }).status === 404) throw new Error(`No ${opts.subtype?.toLowerCase() || cardType} with mana value ${cmc}.`)
    throw e
  }
  const data = await toCardData(c)
  if (!opts.previewOnly) {
    printBitmap(await bitmapFor(c)).catch(showPrintError)
  }
  return data
}

export async function randomCardAnyCmc(cardType: string, previewOnly: boolean): Promise<CardData> {
  const c = await scry(`/cards/random?q=${encodeURIComponent(`t:${cardType} ${PAPER}`)}`)
  const data = await toCardData(c)
  if (!previewOnly) printBitmap(await bitmapFor(c)).catch(showPrintError)
  return data
}

/* Mo's avatars are the Vanguard cards, so they come from Scryfall too. */
const AVATARS: Record<string, string> = {
  momir_avatar: 'Momir Vig, Simic Visionary Avatar',
  stonehewer_avatar: 'Stonehewer Giant Avatar',
  jhoira_avatar: 'Jhoira of the Ghitu Avatar',
}
function avatarName(name: string) { return AVATARS[name] ?? name.replace(/_/g, ' ') }

export function avatarImageUrl(name: string): string {
  return `${SCRY}/cards/named?format=image&version=normal&exact=${encodeURIComponent(avatarName(name))}`
}

export async function printAvatar(name: string): Promise<void> {
  try {
    const c = remember(await scry(`/cards/named?exact=${encodeURIComponent(avatarName(name))}`))
    await printBitmap(await bitmapFor(c))
  } catch (e) { showPrintError(e); throw e }
}
