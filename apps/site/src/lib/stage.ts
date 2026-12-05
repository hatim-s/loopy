import { WORKFLOW_FILE, WORKFLOW_SLUG } from "./commands";
import { reducedMotion, ss } from "./motion";
import { type Holds, makeRun } from "./stage-run";
import { holdOf, mapNodes, NODE_IDS, NODE_INDEX, type NodeId, STAGE_T } from "./stage-scenario";
import {
  drawEdges,
  el,
  entM,
  lineK,
  makeCard,
  type Pt,
  placeCard,
  placeLine,
  quietFade,
  rectOf,
  snakeEdges,
  sourceLines,
  tf,
  txt,
} from "./stage-svg";
import { makeTerminal } from "./stage-terminal";

// The "how it works" stage: a terminal on the left, a canvas on the right, on
// an 18 second clock. Source lines 0 to 3.6, graph 3.6 to 7.9, run 7.9 to 17.5,
// then the stage fades and the cycle restarts. The three step rails above it
// follow the same clock.

const COMPACT_GRID: Record<NodeId, readonly [number, number]> = {
  "audit-deps": [0, 0],
  patched: [1, 0],
  bump: [1, 1],
  checks: [0, 1],
  approve: [0, 2],
  "open-pr": [1, 2],
};

const WIDE_GRID: Record<NodeId, readonly [number, number]> = {
  "audit-deps": [0, 0],
  patched: [1, 0],
  bump: [2, 0],
  checks: [2, 1],
  approve: [1, 1],
  "open-pr": [0, 1],
};

function gridPositions(
  xs: readonly number[],
  ys: readonly number[],
  grid: Record<NodeId, readonly [number, number]>,
): Record<NodeId, Pt> {
  return mapNodes((node) => {
    const [col, row] = grid[node.id];

    return { x: xs[col] ?? 0, y: ys[row] ?? 0 };
  });
}

// Wide: terminal panel on the left, canvas with a 3 by 2 snake on the right.
// Compact (phones): no terminal, the canvas alone with a 2 by 3 snake, so the cards stay legible.
function layout(svg: SVGSVGElement, compact: boolean) {
  const cw = 204;
  const ch = 56;
  let positions: Record<NodeId, Pt>;
  let lx: number;
  let term: ((t: number) => void) | null = null;

  if (compact) {
    svg.setAttribute("viewBox", "0 0 496 600");
    positions = gridPositions([24, 268], [116, 296, 476], COMPACT_GRID);
    lx = 48;
    el(
      "rect",
      { x: 0.5, y: 0.5, width: 495, height: 599, rx: 14, fill: "none", stroke: "var(--line)" },
      svg,
    );
  } else {
    svg.setAttribute("viewBox", "0 0 1200 600");
    positions = gridPositions([484, 722, 960], [150, 400], WIDE_GRID);
    lx = 472;
    el(
      "rect",
      {
        x: 24,
        y: 24,
        width: 400,
        height: 552,
        rx: 14,
        fill: "var(--bg-raised)",
        stroke: "var(--line)",
      },
      svg,
    );
    el(
      "rect",
      { x: 448, y: 24, width: 728, height: 552, rx: 14, fill: "none", stroke: "var(--line)" },
      svg,
    );
  }

  const holds: Holds = {
    fail: rectOf(positions.checks, cw, ch),
    failLabel: compact
      ? { x: positions.checks.x, y: positions.checks.y - 12 }
      : { x: positions.checks.x, y: positions.checks.y + ch + 20 },
    wait: rectOf(positions.approve, cw, ch),
    okLabel: { x: positions.approve.x, y: positions.approve.y + ch + 20 },
  };

  const gLn = el("g", {}, svg);
  const gEd = el("g", {}, svg);
  const gCd = el("g", {}, svg);
  const gRun = el("g", {}, svg);

  const heads = [WORKFLOW_FILE, `Graph ${WORKFLOW_SLUG}`, `Run ${WORKFLOW_SLUG}`].map((s) => {
    const h = txt(svg, lx, 62, s, "tag");
    h.style.fontSize = "13px";
    h.style.fill = "var(--muted)";
    h.style.opacity = "0";

    return h;
  });

  const lines = sourceLines(gLn, lx, 106, 24);
  const cards = mapNodes((node) => makeCard(gCd, node, cw, ch));
  const edges = snakeEdges(gEd, positions, cw, ch);
  const run = makeRun(gRun, cards, edges, holds);

  if (!compact) {
    term = makeTerminal(el("g", {}, svg), 46, 66);
  }

  return function render(t: number) {
    if (term) {
      term(t);
    }

    const phase = t < 1.1 ? -1 : t < 4.4 ? 0 : t < STAGE_T.RUN0 ? 1 : 2;
    heads.forEach((h, i) => {
      h.style.opacity = i === phase ? "1" : "0";
    });
    const u = t - STAGE_T.RUN0;
    const { hold, focus } = holdOf(u);
    gEd.style.opacity = String(1 - 0.35 * hold);
    lines.forEach((l, i) => {
      const k = lineK(t, i);

      if (l.nodeId) {
        placeLine(l, k, entM(t, NODE_INDEX[l.nodeId]));
      } else {
        l.g.style.opacity = String(k * (1 - quietFade(t)));
        tf(l.g, l.x + (1 - k) * 6, l.y);
      }
    });

    for (const id of NODE_IDS) {
      placeCard(NODE_INDEX[id], t, positions[id], cards[id], id === focus ? 1 : 1 - 0.4 * hold);
    }

    drawEdges(edges, t);
    run(u);
  };
}

type StageHandles = {
  stage: HTMLElement;
  svg: SVGSVGElement;
  steps: HTMLElement[];
  rails: HTMLElement[];
};

export function mountStage({ stage, svg, steps, rails }: StageHandles) {
  const reduce = reducedMotion();
  const compactMQ = matchMedia("(max-width: 900px)");
  let render: (t: number) => void = () => {};

  const build = () => {
    svg.replaceChildren();
    stage.classList.toggle("compact", compactMQ.matches);
    render = layout(svg, compactMQ.matches);
  };

  build();

  function frame(t: number) {
    render(t);
    svg.style.opacity = String(Math.min(1, t / 0.25, (STAGE_T.CYCLE - t) / 0.4));
    const cur = t < STAGE_T.phases[0] ? 0 : t < STAGE_T.phases[1] ? 1 : 2;
    steps.forEach((s, i) => {
      s.classList.toggle("on", i === cur);
    });
    const starts = [0, STAGE_T.phases[0], STAGE_T.phases[1]];
    const out = 1 - ss(STAGE_T.CYCLE - 0.5, STAGE_T.CYCLE, t);
    rails.forEach((r, i) => {
      const s0 = starts[i] ?? 0;
      r.style.setProperty("--k", (ss(s0, s0 + 1.2, t) * out).toFixed(3));
    });
  }

  let t = 0;
  let raf = 0;
  let last = 0;
  const FINAL = STAGE_T.CYCLE - 0.5;

  const onChange = () => {
    build();
    frame(reduce ? FINAL : t);
  };

  compactMQ.addEventListener("change", onChange);
  let io: IntersectionObserver | null = null;

  const stop = () => {
    cancelAnimationFrame(raf);
    raf = 0;
  };

  if (reduce) {
    frame(FINAL);
  } else {
    const tick = (now: number) => {
      t += Math.min(0.1, (now - last) / 1000);

      if (t >= STAGE_T.CYCLE) {
        t -= STAGE_T.CYCLE;
      }

      last = now;
      frame(t);
      raf = requestAnimationFrame(tick);
    };

    const play = () => {
      if (raf) {
        return;
      }

      last = performance.now();
      raf = requestAnimationFrame(tick);
    };

    frame(0);
    io = new IntersectionObserver(([e]) => (e?.isIntersecting ? play() : stop()), {
      threshold: 0.25,
    });
    io.observe(stage);
  }

  return () => {
    stop();
    io?.disconnect();
    compactMQ.removeEventListener("change", onChange);
    svg.replaceChildren();
  };
}
