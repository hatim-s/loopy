import darkKoi from "../../assets/koi-wash-dark.jpg";
import darkMatte from "../../assets/koi-wash-dark-matte.jpg";
import paleKoi from "../../assets/koi-wash-pale.jpg";
import { meshes, picture, program, texture } from "./gl";
import { type Loop, trace } from "./loop";
import { FISH_PIXELS, FISH_VERTEX, GRAIN, MOST_TAPS, WATER_PIXELS, WATER_VERTEX } from "./shaders";
import { OPENING, type Swimmer, swim } from "./swim";

type Rgb = readonly [number, number, number];

// A palette token as [r, g, b] from 0 to 1, so the fish follow the page's colours.
function token(host: HTMLElement, name: string): Rgb {
  const probe = document.createElement("i");
  probe.style.color = `var(${name})`;
  host.append(probe);

  const [r = 0, g = 0, b = 0] = (getComputedStyle(probe).color.match(/[\d.]+/g) ?? []).map(
    (part) => Number(part) / 255,
  );

  probe.remove();

  return [r, g, b];
}

const blend = (from: Rgb, to: Rgb, share: number): Rgb => [
  from[0] + (to[0] - from[0]) * share,
  from[1] + (to[1] - from[1]) * share,
  from[2] + (to[2] - from[2]) * share,
];

const LIFE = 3.4; // seconds one tap's rings last

type Fish = Swimmer & { tint: Rgb; picture: WebGLTexture; matte?: WebGLTexture };

type Tap = { x: number; y: number; at: number };

type Parts = { cover: HTMLElement; words: HTMLElement; canvas: HTMLCanvasElement };

// Draws two ink koi swimming a figure-eight behind the words, on water that a breeze
// ruffles and a tap sends rings across. Returns a function that stops it.
export function mountPond(parts: Parts) {
  const gl = parts.canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false });

  // Without WebGL the cover is the words on plain paper.
  return gl ? run(gl, parts) : () => undefined;
}

function run(gl: WebGL2RenderingContext, { cover, words, canvas }: Parts) {
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const ink = token(cover, "--ink");
  const blue = token(cover, "--lamp");
  const shade = blend(ink, blue, 0.5);

  const passes = {
    fish: program(gl, FISH_VERTEX, FISH_PIXELS),
    water: program(gl, WATER_VERTEX, WATER_PIXELS),
    ...meshes(gl),
  };

  gl.enable(gl.BLEND);

  let fish: Fish[] = [];
  let loop: Loop | undefined;
  let width = 0;
  let height = 0;
  let ratio = 1;
  let veil: readonly [number, number, number, number] = [0, 0, 1, 1];
  const taps: Tap[] = [];

  function measure() {
    const box = cover.getBoundingClientRect();
    width = box.width;
    height = box.height;
    // An ink picture is soft, so it gains nothing past 1.5 device pixels per pixel.
    ratio = Math.min(devicePixelRatio || 1, 1.5);
    canvas.width = Math.ceil(width * ratio);
    canvas.height = Math.ceil(height * ratio);
    canvas.style.width = `${canvas.width / ratio}px`;
    canvas.style.height = `${canvas.height / ratio}px`;
    // The loop is centred on the words, so the fish circle them and cross behind them.
    const text = words.getBoundingClientRect();
    const cx = text.left + text.width / 2 - box.left;
    const cy = text.top + text.height / 2 - box.top;
    const upright = width < 640;

    const r = upright
      ? Math.min(width * 0.29, height * 0.168)
      : Math.min(width * 0.172, height * 0.3);

    loop = trace(r, cx, cy, upright);
    veil = [cx, cy, text.width * (upright ? 0.8 : 0.96), text.height * (upright ? 0.86 : 0.98)];
  }

  function use(pass: typeof passes.fish) {
    gl.useProgram(pass.made);
    gl.uniform2f(pass.at("size"), canvas.width / ratio, canvas.height / ratio);
    gl.uniform4f(pass.at("veil"), ...veil);

    return pass.at;
  }

  function draw(now: number) {
    if (!loop) {
      return;
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const at = use(passes.fish);
    gl.bindVertexArray(passes.skin);

    for (const one of fish) {
      gl.bindBuffer(gl.ARRAY_BUFFER, passes.moving);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, swim(loop, one, now));

      if (one.matte) {
        // The nearer fish hides the one below it. Its paper stays clear.
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
        gl.bindTexture(gl.TEXTURE_2D, one.matte);
        gl.uniform1i(at("matte"), 1);
        gl.drawElements(gl.TRIANGLES, passes.faces, gl.UNSIGNED_SHORT, 0);
      }

      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindTexture(gl.TEXTURE_2D, one.picture);
      gl.uniform1i(at("matte"), 0);
      gl.uniform3f(at("tint"), ...one.tint);
      gl.drawElements(gl.TRIANGLES, passes.faces, gl.UNSIGNED_SHORT, 0);
    }

    // The breeze and the rings go over the fish as light and shade only.
    while (taps[0] && now - taps[0].at >= LIFE) {
      taps.shift();
    }

    const water = use(passes.water);
    gl.bindVertexArray(passes.quad);

    if (taps.length) {
      gl.uniform3fv(
        water("taps"),
        taps.flatMap((tap) => [tap.x, tap.y, Math.max(0, now - tap.at)]),
      );
    }

    gl.uniform1i(water("count"), taps.length);
    gl.uniform1f(water("time"), now);
    gl.uniform1f(water("grain"), GRAIN);
    gl.uniform3f(water("lit"), 1, 1, 1);
    gl.uniform3f(water("shade"), ...shade);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  const opened = performance.now();

  const clock = (time = performance.now()) =>
    motion.matches ? OPENING : (time - opened) / 1000 + OPENING;

  function tap(event: PointerEvent) {
    if (
      motion.matches ||
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest("a, button"))
    ) {
      return;
    }

    const box = cover.getBoundingClientRect();

    if (taps.length === MOST_TAPS) {
      taps.shift();
    }

    taps.push({ x: event.clientX - box.left, y: event.clientY - box.top, at: clock() });
  }

  // The words move when the font arrives, and the loop is centred on them. Setting a canvas
  // size clears it, so it is drawn again before the next paint.
  const watch = new ResizeObserver(() => {
    measure();
    draw(clock());
  });

  let frame = 0;
  let stopped = false;

  const step = (time: number) => {
    draw(clock(time));
    frame = requestAnimationFrame(step);
  };

  // Reduced motion can be turned on with the page open. The pond then stops on its opening
  // frame, and swims again when it is turned off.
  function follow() {
    cancelAnimationFrame(frame);

    if (motion.matches) {
      taps.length = 0;
      draw(OPENING);

      return;
    }

    frame = requestAnimationFrame(step);
  }

  Promise.all([picture(paleKoi), picture(darkKoi), picture(darkMatte)]).then(
    ([pale, dark, matte]) => {
      if (stopped) {
        return;
      }

      const aspect = (image: HTMLImageElement) => image.naturalHeight / image.naturalWidth / 2;
      fish = [
        { lead: 0.53, sway: 0, aspect: aspect(pale), tint: blue, picture: texture(gl, pale) },
        {
          lead: 0,
          sway: 2.1,
          aspect: aspect(dark),
          tint: ink,
          picture: texture(gl, dark),
          matte: texture(gl, matte),
        },
      ];
      watch.observe(cover);
      watch.observe(words);
      cover.addEventListener("pointerdown", tap);
      motion.addEventListener("change", follow);
      follow();
    },
    // A picture that fails to load leaves the words on plain paper, which still reads.
    () => undefined,
  );

  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    watch.disconnect();
    cover.removeEventListener("pointerdown", tap);
    motion.removeEventListener("change", follow);
  };
}
