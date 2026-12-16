// The path the fish swim: a figure-eight of two circles joined by straight lines that
// cross at the centre, stored as one point per pixel of its length.
export type Loop = {
  size: number;
  x: Float64Array;
  y: Float64Array;
  tx: Float64Array;
  ty: Float64Array;
  bend: Float64Array;
};

type Values = ArrayLike<number>;

const around = (values: Values, i: number) => values[(i + values.length) % values.length] ?? 0;

// Mean of each point and its neighbours, round a closed list.
function eased(values: Values, reach: number) {
  const size = values.length;
  const out = new Float64Array(size);
  let sum = 0;

  for (let j = -reach; j <= reach; j += 1) {
    sum += around(values, j);
  }

  for (let i = 0; i < size; i += 1) {
    out[i] = sum / (reach * 2 + 1);
    sum += around(values, i + reach + 1) - around(values, i - reach);
  }

  return out;
}

// The eight lying down, centred on the origin, before easing.
function corners(r: number) {
  const k = r / Math.SQRT2;
  const d = r * Math.SQRT2;
  const x: number[] = [];
  const y: number[] = [];

  const line = (x0: number, y0: number, x1: number, y1: number) => {
    const count = Math.round(Math.hypot(x1 - x0, y1 - y0));

    for (let i = 0; i < count; i += 1) {
      x.push(x0 + ((x1 - x0) * i) / count);
      y.push(y0 + ((y1 - y0) * i) / count);
    }
  };

  const arc = (centre: number, from: number, to: number) => {
    const count = Math.round(Math.abs(to - from) * r);

    for (let i = 0; i < count; i += 1) {
      const angle = from + ((to - from) * i) / count;
      x.push(centre + r * Math.cos(angle));
      y.push(r * Math.sin(angle));
    }
  };

  line(0, 0, k, k);
  arc(d, Math.PI * 0.75, -Math.PI * 0.75);
  line(k, -k, -k, k);
  arc(-d, Math.PI * 0.25, Math.PI * 1.75);
  line(-k, -k, 0, 0);

  return { x, y };
}

// Points this close make a straight line between two of them exact to a thousandth of a
// pixel, so nothing steps as a fish moves along. On a narrow screen the eight stands upright
// so the fish stay large.
export function trace(r: number, cx: number, cy: number, upright: boolean): Loop {
  const drawn = corners(r);
  // The bend eases in and out where a straight meets a circle.
  const reach = Math.round(r * 0.22);
  let x: Values = drawn.x;
  let y: Values = drawn.y;

  for (let pass = 0; pass < 3; pass += 1) {
    x = eased(x, reach);
    y = eased(y, reach);
  }

  // Space the points evenly again, because easing pulls them together on a curve.
  const count = x.length;
  const run = new Float64Array(count + 1);

  for (let i = 0; i < count; i += 1) {
    run[i + 1] =
      (run[i] ?? 0) + Math.hypot(around(x, i + 1) - around(x, i), around(y, i + 1) - around(y, i));
  }

  const length = run[count] ?? 0;
  const size = Math.round(length);

  const loop: Loop = {
    size,
    x: new Float64Array(size),
    y: new Float64Array(size),
    tx: new Float64Array(size),
    ty: new Float64Array(size),
    bend: new Float64Array(size),
  };

  for (let i = 0, from = 0; i < size; i += 1) {
    const at = (length * i) / size;

    while ((run[from + 1] ?? length) < at) {
      from += 1;
    }

    const start = run[from] ?? 0;
    const mix = (at - start) / ((run[from + 1] ?? length) - start);
    const px = around(x, from) + (around(x, from + 1) - around(x, from)) * mix;
    const py = around(y, from) + (around(y, from + 1) - around(y, from)) * mix;
    loop.x[i] = cx + (upright ? py : px);
    loop.y[i] = cy + (upright ? px : py);
  }

  const heading = new Float64Array(size);

  for (let i = 0; i < size; i += 1) {
    const dx = around(loop.x, i + 4) - around(loop.x, i - 4);
    const dy = around(loop.y, i + 4) - around(loop.y, i - 4);
    const span = Math.hypot(dx, dy);
    loop.tx[i] = dx / span;
    loop.ty[i] = dy / span;
    heading[i] = Math.atan2(dy, dx);
  }

  const bend = new Float64Array(size);

  for (let i = 0; i < size; i += 1) {
    const turn = around(heading, i + 6) - around(heading, i - 6);
    bend[i] = Math.atan2(Math.sin(turn), Math.cos(turn)) / 12;
  }

  loop.bend = eased(bend, 12);

  return loop;
}
