import type { Loop } from "./loop";

// One fish is a sheet of COLS by ROWS cells bent along the loop. Every corner comes
// straight from the time, so it has the same smooth path at any frame rate.
const COLS = 72;

const ROWS = 16;

const LOOP_SECONDS = 24;

const BODY = 0.235; // share of the loop one fish covers

const WAVE = 5.8; // how far the swimming wave turns from nose to tail, in radians

const SLIP = 0.62; // the body moves forward this share of the speed its wave runs back

// The pond's clock starts at a moment that puts one fish on each circle.
export const OPENING = LOOP_SECONDS * (0.25 + BODY / 2);

export type Swimmer = {
  lead: number; // where on the loop the fish starts, as a share of it
  sway: number; // offsets its glide and fin stir so the two fish never move as one
  aspect: number; // half the height of its picture over its length
};

const corners = new Float32Array((COLS + 1) * (ROWS + 1) * 2);

// The fins start a quarter of the way out. Their tips trail and stir.
const rows = Array.from(Array(ROWS + 1).keys(), (j) => {
  const side = 1 - (j / ROWS) * 2;
  const tip = Math.max(0, (Math.abs(side) - 0.24) / 0.76) ** 1.5;

  return { side, tip };
});

export function swim(loop: Loop, fish: Swimmer, now: number) {
  // A koi pushes, glides and pushes again, so its pace swells a little around the mean.
  const glide = now * 0.55 + fish.sway;
  const gone = now / LOOP_SECONDS + fish.lead + 0.0055 * Math.sin(glide);
  const body = loop.size * BODY;
  const girth = body * fish.aspect;
  // The tail beats by distance swum. A beat tied to the clock would leave the fish
  // wriggling on the spot whenever it slows down.
  const beat = (gone / BODY / SLIP) * WAVE;
  const power = 0.86 + 0.2 * Math.cos(glide);
  let at = 0;

  for (let i = 0; i <= COLS; i += 1) {
    const share = i / COLS;
    const place = ((((gone - share * BODY) % 1) + 1) % 1) * loop.size;
    const base = Math.floor(place);
    const low = base % loop.size;
    const high = (low + 1) % loop.size;
    const mix = place - base;

    const pick = (values: Float64Array) => {
      const from = values[low] ?? 0;

      return from + ((values[high] ?? 0) - from) * mix;
    };

    const reach = body * power * (0.012 - 0.04 * share + 0.098 * share * share);
    const grow = body * power * (0.196 * share - 0.04);
    const phase = share * WAVE - beat;
    const sine = Math.sin(phase);
    const aside = reach * sine;
    const lean = -(grow * sine + reach * WAVE * Math.cos(phase)) / body;
    const ax = pick(loop.tx);
    const ay = pick(loop.ty);
    let tx = ax + ay * lean;
    let ty = ay - ax * lean;
    const span = Math.hypot(tx, ty);
    tx /= span;
    ty /= span;
    const x = pick(loop.x) + ay * aside;
    const y = pick(loop.y) - ax * aside;
    const bend = pick(loop.bend) + (aside * WAVE * WAVE) / (body * body);

    const ripple = now * 1.5 + fish.sway + share * 5;

    for (const { side, tip } of rows) {
      const stir = Math.sin(ripple - tip * 1.7 + (side > 0 ? 0 : 0.7));
      const out = side * girth * (1 - tip * (0.07 + 0.06 * stir));
      // The inside of a turn has less room. The fin folds in by degrees and never reaches
      // the centre of the turn, where the sheet would cross itself.
      const tight = Math.max(0, -bend * out) / 0.82;
      const fold = out / Math.sqrt(1 + tight * tight);
      const trail = -tip * body * (0.012 + 0.017 * stir);
      corners[at] = x + ty * fold + tx * trail;
      corners[at + 1] = y - tx * fold + ty * trail;
      at += 2;
    }
  }

  return corners;
}

// Where each corner of the sheet reads its picture, and the triangles that join them. The
// picture has its nose at the right, so the first column reads its right edge.
export function sheet() {
  const spots: number[] = [];
  const faces: number[] = [];

  for (let i = 0; i <= COLS; i += 1) {
    for (let j = 0; j <= ROWS; j += 1) {
      spots.push(1 - i / COLS, j / ROWS);

      if (i < COLS && j < ROWS) {
        const a = i * (ROWS + 1) + j;
        const b = a + ROWS + 1;
        faces.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
  }

  return { corners, spots: new Float32Array(spots), faces: new Uint16Array(faces) };
}
