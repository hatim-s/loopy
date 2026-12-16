# Landing page prototypes

Seventeen directions for the Loopy landing page, in four rounds. Each one is an HTML file with its CSS, script and palette inline, so it opens by double-click. Open `index.html` in this folder for the gallery. The site dev server (`bun run --filter @loopy/site dev`) also serves it at http://127.0.0.1:4280/prototypes/.

Rounds three and four borrow from the Zephyr and Vozly pages: one piece of artwork, one large line of type, one sentence, one command and one thing to try. Round four keeps the lamp and adds three covers. The lamp has all three folds (cover, sample, install guide). The others are covers only.

| Direction | Folder | Palette | Default theme |
| --- | --- | --- | --- |
| Pond. Two ink koi swim a figure-eight behind the words and fade where they pass under them. One sentence says what Loopy does. A light breeze ruffles the water, a tap sends out rings and the fish keep their pace. | `pond/` | paper | light cover |
| Lamp. A desk lamp. Pull its chain and last night's sample runs become readable. | `lamp/` | slate | dark cover, light sample |
| Clock. An alarm clock with no numerals. Drag the hand through the night and the runs appear at their times. | `clock/` | slate | dark cover |
| Owl. A brass owl between the two halves of the headline. Its eyes follow the pointer. | `owl/` | slate | dark cover |

Each cover takes query parameters that pick its artwork or fix its state for a still capture.

| Page | Parameter | Effect |
| --- | --- | --- |
| `pond/` | `?art=wash`, `line`, `vector`, `pixel` | Ink wash (default), pen, flat vector or pixel koi. |
| `pond/` | `?theme=dark`, `?tap=0.3,0.6` | Night colours. Start with one tap in the water at those shares of the cover's width and height. |
| `lamp/` | `?art=vector`, `pixel` | The lamp drawn in code. The default is the render. |
| `lamp/` | `?lit=1` | Start with the lamp on. |
| `clock/` | `?art=plain`, `?at=345` | The clock without bells. Start at that minute after midnight. |
| `owl/` | `?art=feathered`, `?look=0.2,0.75` | The feathered owl. Point the eyes at that share of the window. |

Round three, kept for comparison, has one more cover.

| Direction | Folder | Palette | Default theme |
| --- | --- | --- | --- |
| Plate. An engraving of two koi in a figure-eight over the name in Bodoni italic, then one sample run you step through. | `plate/` | dusk | dark cover, light sample |

The plate page takes `?art=knot`, `?art=serpent` or `?art=armillary` to show another engraving on the same cover.

### Where the artwork comes from

Codex's image tool generated the renders and plates: the lamp, both clocks, both owls, the engravings and the ink koi. `art-candidates/` holds the original PNGs, including ones not in use. Each page loads a JPEG copy from its own folder. The renders sit on pure black and are screened onto the cover. The engravings and ink koi are tinted with palette tokens, so a palette change recolours them.

The rest is drawn in code. The vector lamp is inline SVG in `lamp/index.html`, coloured only with palette tokens: brass from `--attention`, glass from `--lamp`. The pixel lamp is cut from that same SVG at load, shape by shape, onto a 64 by 96 grid, with an ordered dither for soft edges and the light. The script in `pond/index.html` draws the vector koi, and the pixel koi are those shapes snapped to a coarse grid and a three-colour palette. The clock's hands and the owl's pupils and lids are CSS over the renders.

The pond bends each straight, top-down koi picture along the loop as one WebGL mesh and lights the breeze and the rings in a second pass. WebGL refuses images loaded from a `file://` page, so `koi-wash.js` and `koi-line.js` hold the JPEGs in that folder as data URLs. Replace a JPEG and its data URL together.

Round two, kept for comparison, takes each page's structure from one object.

| Direction | Folder | Palette | Default theme |
| --- | --- | --- | --- |
| Receipt. A printer prints one run as a thermal receipt. | `receipt/` | paper | light |
| Departures. A split-flap board of scheduled workflows, then transit signs. | `departures/` | dusk | dark |
| Desktop. A 1-bit desktop with draggable windows and a run you approve. | `desktop/` | slate | light |
| Sketchbook. A graph-paper notebook with hand-drawn diagrams. | `sketchbook/` | paper | light |
| Manual page. `loopy(1)` in a pager, with working keys. | `manpage/` | slate | system |
| Teletext. Numbered pages, mosaic graphics and coloured keys. | `teletext/` | dusk | dark |
| Zine. An eight-page riso zine in two inks. | `zine/` | paper | light |

Round one, kept for comparison, follows the usual hero, sections and footer.

| Direction | Folder | Palette | Default theme |
| --- | --- | --- | --- |
| Control room. A product page with a live dashboard in the hero. | `control-room/` | slate | system |
| Raster. Swiss grid, large type, the mark drawn as a construction. | `raster/` | slate | light |
| Source. Minimal. One file, its graph and its run log, row for row. | `source/` | slate | system |
| Night shift. A pixel-art room where scheduled scripts run overnight. | `night-shift/` | dusk | dark |
| Trace. A pen plotter draws one loop per run. | `trace/` | paper | light |

## One colour system for the site and the dashboard

`palettes.css` defines three palettes with the dashboard's token names (`--page`, `--panel`, `--ink`, `--lamp`, `--success` and the rest). Slate is the current dashboard, value for value. Dusk and paper keep the same blue and status hues and change only the neutrals. To move the dashboard to another palette, replace its `:root` values with that block. No component changes.

Every page carries a copy of the palette it uses in a `<style id="palette">` block, so it needs no other file. `palettes.css` is the source. Change it first, then copy the block into the pages that use that palette.

Landing pages may add tokens of their own, such as sky colours for the pixel scene. Those derive from the palette or sit only in art, never in UI chrome.

## What every page says

The facts come from the code and the README. Keep copy to what Loopy does today.

- Loopy runs TypeScript workflows on your machine. You save a `.loopy.ts` file once and run it by name from any directory.
- `loopy save` compiles the file into a graph. Each run pins that graph and its modules, so a new save never changes a run in progress.
- A local daemon runs the graph and records every step in SQLite. After a crash or restart it reconciles execution receipts and never repeats a step whose result it lost. It marks that step uncertain instead.
- Steps: `sh`, `git`, `fs`, `text`, `net`, `archive` commands and `code` modules. Control flow: `branch`, `switch_`, `map`, `parallel`, `rescue`, `finally_`. `wait` holds a run for a hook or an approval. `sleep` holds it for a time.
- Failed steps retry with backoff within the limits you set.
- `loopy stop` pauses a run durably and `loopy resume` continues it, even after a restart. `loopy hook <run> approve` answers a wait.
- `loopy schedule <slug> --cron '0 9 * * 1-5' --tz Asia/Kolkata` puts a workflow on cron. A slot up to a minute late fires once. Older slots are skipped.
- Sandbox mode is the default. A workflow gets only the secrets it declares, from the daemon's vault, and logs mask their values.
- `loopy logs <run> --follow` streams stdout and stderr as the step runs. `loopy ui` prints the dashboard's address and starts the daemon if it isn't running. The dashboard shows source, graphs, revision-pinned runs, attempts, logs and schedules, updated live.
- Command steps call the agent CLIs already on the machine: `codex`, `claude`, `opencode`, `pi`.
- `loopy daemon install` registers the daemon with launchd or systemd. Shell completion covers saved slugs and their input flags.
- Install with `bun add -g loopy`. Needs Bun 1.4 or newer. Linux also needs bubblewrap. Apache-2.0.

## Rules every page follows

- Type: a direction picks the faces its object calls for, such as Bodoni Moda on the plate, Martian Mono on the receipt or Overpass on the transit signs. Anything that stands for the dashboard uses Geist and Geist Mono.
- Colour: only palette tokens and `color-mix()` of them. Status colours mean status: green finished, coral failed, amber waiting, blue running. The few literal colours sit in art that has to match a render: the clock's centre cap and the owl's lids and pupils.
- Example runs, workflow names and times are labelled as example data on the page.
- No invented customers, logos, testimonials or numbers about adoption.
- Every CLI command shown exists in `packages/cli/src/commands`.
- Works at 375px wide, keyboard focus is visible, and `prefers-reduced-motion` stops the ambient animation.
