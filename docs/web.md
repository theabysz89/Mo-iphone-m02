# Browser version (iPhone + Phomemo M02 Pro)

This fork adds a server-less build of Mo's web interface. It runs as a static
page on GitHub Pages and prints straight from the phone to a **Phomemo M02 Pro**
over Bluetooth. No Raspberry Pi needed.

## Use it

1. On iPhone, install **Bluefy – Web BLE Browser** (Safari has no Web Bluetooth).
   On Android, Mac, Windows or Linux, Chrome or Edge work too.
2. Open `https://<your-github-name>.github.io/<repo-name>/` in Bluefy.
3. Switch the printer on, tap **Connect printer** in the Printer window and pick
   it (it shows as `M02 Pro…` or `Mr.in…`). Don't pair it in iOS Settings.
4. Use Mo as usual. Momir, Stonehewer, Jhoira, tokens, card search and
   decklists all print to the M02 Pro.

**Print settings** (in the Printer window) has darkness, brightening, paper
feed, margin and send speed. If a print stops partway, raise *Send delay* or
tick *Send in small blocks*.

**Full cards in one pass** (on by default) prints a full card as a single job in about
11 seconds, without seam lines. Mo disconnects and reconnects once after each card.
Untick it to print in parts as before (about 20 seconds). Leave *One pass: packets at
once* at 1: that already keeps up with the printer. The small line under the settings
shows how long the last card took.

## How it differs from the Pi version

| | Pi version | Browser version |
|---|---|---|
| Card data | Local library on the Pi | Scryfall, live (images you've printed are cached) |
| Printer | ESC/POS over USB/serial (QR204, 384 dots) | M02 Pro over BLE (300 dpi, 576 dots) |
| Top 8 decks | Scraped on your computer | Scraped weekly by GitHub Actions |
| Admin (imports, Wi-Fi, text print) | Yes | Not included (not needed without a Pi) |
| Offline | Fully | Needs internet for new cards |

## How it's built

Only the data layer changes. `frontend/src/web/api.ts` has the same exports as
`frontend/src/api.ts`, and `vite.config.ts` swaps it in when building with
`--mode web`, so the Vue components are the same as upstream.

- `frontend/src/web/api.ts`: Scryfall lookups, mapping to Mo's data shapes
- `frontend/src/web/printer.ts`: M02 Pro protocol, Floyd–Steinberg dithering (same recipe as `scripts/build/dither_for_printer.py`)
- `frontend/src/web/bar.ts`: the Printer window
- `.github/workflows/pages.yml`: builds `npm run build:web`, adds top-8 lists, deploys to Pages

Build locally with `cd frontend && npm ci && npm run build:web`; output is in `frontend/dist-web/`.

M02 Pro protocol: BLE service `0xFF00`, write characteristic `0xFF02`.
`10 FF FE 01`, `ESC @`, `ESC 7 7 <heat> 2`, then `GS v 0` with 78 bytes (624 dots)
per row, 576 of which print. Sources: [m02pro-tools](https://github.com/onomuta/m02pro-tools),
[phomemo-tools](https://github.com/vivier/phomemo-tools).

The printer reports on notify characteristic `0xFF03`: `02 b6 00` on connect = packets of
at most 182 bytes, `01 nn` = nn packets confirmed, `1a 0f 0c` = page done. One-pass
printing sends the next packet only after a confirmation, in `GS v 0` blocks of at most
255 rows. `frontend/web-extra/takt.html` is the test page for it.

To pull in new Mo features: *Sync fork* on GitHub. Conflicts should only be
possible in `frontend/vite.config.ts`, `frontend/package.json` or `frontend/src/api.ts`.
