# Loopy site

The landing page, as a Vite + React app. It is one screen: two ink koi swim a figure-eight behind the headline, a light breeze ruffles the water and a tap sends out rings.

```sh
bun run --filter @loopy/site dev
```

Then open http://127.0.0.1:4280/. `bun run --filter @loopy/site build` writes `dist/`.

Layout:

- `src/app.tsx` is the page: the bar, the words, the install command and the line at the foot.
- `src/lib/pond/` draws the pond in WebGL2. `loop.ts` traces the figure-eight, `swim.ts` bends each fish's mesh along it from the clock alone, `shaders.ts` holds the fish and water passes, `gl.ts` the WebGL setup and `pond.ts` ties them to the page.
- `src/assets/` holds the ink koi. Each picture is ink on white, and the page tints it with the palette tokens. The matte hides the pale fish wherever the dark one swims over it.
- `src/styles/site.css` holds every style. The palette is at the top, in the dashboard's token names.

The page never scrolls. It is exactly one window tall and only scrolls in a window shorter than 360 px. Sizes follow the shorter of the window's width and height.

`prototypes/` keeps the earlier landing directions, including the other pond styles (pen, vector, pixel and the night colours). The dev server serves them at http://127.0.0.1:4280/prototypes/. The build leaves them out.
