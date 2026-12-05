import { clamp, EASE, eo, ss } from "./motion";
import {
  EDGE_TARGETS,
  type EdgeTarget,
  HUE,
  KIND,
  mapEdges,
  type NodeId,
  SOURCE,
  STAGE_T,
  type StageNode,
  type Status,
} from "./stage-scenario";

const NS = "http://www.w3.org/2000/svg";

type Attrs = Record<string, string | number>;

export type Pt = { x: number; y: number };

export type Rect = Pt & { w: number; h: number };

export function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  parent?: Element,
) {
  const e = document.createElementNS(NS, tag);

  for (const k in attrs) {
    e.setAttribute(k, String(attrs[k]));
  }

  if (parent) {
    parent.append(e);
  }

  return e;
}

export function txt(parent: Element, x: number, y: number, s: string, cls = "", attrs: Attrs = {}) {
  const t = el("text", { x, y, class: cls, ...attrs }, parent);
  t.textContent = s;

  return t;
}

export const tf = (n: Element, x: number, y: number) =>
  n.setAttribute("transform", `translate(${x} ${y})`);

export const rectOf = (p: Pt, w: number, h: number): Rect => ({ x: p.x, y: p.y, w, h });

export const lineK = (t: number, i: number) =>
  eo(0, 0.35, t - (STAGE_T.line0 + i * STAGE_T.lineStep));

export const quietFade = (t: number) => ss(STAGE_T.fade0, STAGE_T.fade1, t);

export const entM = (t: number, i: number) =>
  EASE(clamp((t - (STAGE_T.E0 + i * STAGE_T.STEP)) / STAGE_T.DUR));

export function sourceLines(parent: Element, x: number, y: number, lh: number) {
  return SOURCE.map((r, i) => {
    const ly = y + i * lh;
    const nodeId = r[3];

    const g = el(
      "g",
      { class: `ln${nodeId ? " ev" : ""}`, transform: `translate(${x} ${ly})` },
      parent,
    );

    txt(g, 0, 0, r[0], "ln-t");
    txt(g, 74, 0, r[1], "ln-k");
    txt(g, 128, 0, r[2], "ln-b");
    g.style.opacity = "0";

    return { g, x, y: ly, nodeId };
  });
}

export function makeCard(parent: Element, node: StageNode, w: number, h: number) {
  const g = el("g", { class: "card", "data-s": "pending" }, parent);
  el("rect", { width: w, height: h, rx: 10, class: "card-bg" }, g);
  const ts = 28;
  const tx = 12;
  const ty = (h - ts) / 2;
  el(
    "rect",
    { x: tx, y: ty, width: ts, height: ts, rx: 6, fill: HUE[node.kind], "fill-opacity": 0.16 },
    g,
  );
  el(
    "use",
    {
      href: `#g-${node.kind}`,
      x: tx + ts / 2 - 7,
      y: ty + ts / 2 - 7,
      width: 14,
      height: 14,
      style: `color:${HUE[node.kind]}`,
    },
    g,
  );
  const nx = tx + ts + 10;
  txt(g, nx, h / 2 - 4, node.name, "card-name");
  const st = txt(g, nx, h / 2 + 13, KIND[node.kind], "card-st");
  const dx = w - 15;
  const dy = h - 15;
  el("circle", { cx: dx, cy: dy, r: 4.5, class: "dot" }, g);
  el("path", { d: `M${dx - 2.5} ${dy - 2.5}l5 5m0-5l-5 5`, class: "xx" }, g);
  g.style.opacity = "0";

  return {
    g,
    set(s: Status, text: string) {
      if (g.dataset.s !== s) {
        g.dataset.s = s;
      }

      if (st.textContent !== text) {
        st.textContent = text;
      }
    },
    move(x: number, y: number, o = 1) {
      tf(g, x, y);
      g.style.opacity = String(o);
    },
  };
}

export type Card = ReturnType<typeof makeCard>;

function makeEdge(
  parent: Element,
  d: string,
  label?: string,
  lab: Partial<Pt> & { anchor?: string } = {},
) {
  const p = el("path", { d, class: "wire" }, parent);
  const len = p.getTotalLength();
  p.style.strokeDasharray = String(len);
  p.style.strokeDashoffset = String(len);
  const lit = el("path", { d, class: "wire lit" }, parent);
  lit.style.strokeDasharray = String(len);
  lit.style.strokeDashoffset = String(len);
  let lt: SVGTextElement | null = null;

  if (label) {
    lt = txt(
      parent,
      lab.x ?? 0,
      lab.y ?? 0,
      label,
      "elabel",
      lab.anchor ? { "text-anchor": lab.anchor } : {},
    );
    lt.style.opacity = "0";
  }

  return {
    len,
    draw(k: number) {
      p.style.strokeDashoffset = String(len * (1 - k));

      if (lt) {
        lt.style.opacity = String(k);
      }
    },
    light(k: number) {
      lit.style.strokeDashoffset = String(len * (1 - k));
    },
    at(t: number) {
      return p.getPointAtLength(len * clamp(t));
    },
  };
}

export type Edge = ReturnType<typeof makeEdge>;

export function snakeEdges(
  parent: Element,
  positions: Record<NodeId, Pt>,
  cw: number,
  ch: number,
): Record<EdgeTarget, Edge> {
  return mapEdges((spec) => {
    const A = positions[spec.from];
    const B = positions[spec.to];
    let d: string;
    let lab: Pt & { anchor?: string };

    if (Math.abs(A.y - B.y) < 1) {
      const fwd = B.x > A.x;
      d = fwd
        ? `M${A.x + cw} ${A.y + ch / 2} L${B.x} ${B.y + ch / 2}`
        : `M${A.x} ${A.y + ch / 2} L${B.x + cw} ${B.y + ch / 2}`;
      lab = {
        x: fwd ? (A.x + cw + B.x) / 2 : (B.x + cw + A.x) / 2,
        y: A.y + ch / 2 - 7,
        anchor: "middle",
      };
    } else {
      d = `M${A.x + cw / 2} ${A.y + ch} L${B.x + cw / 2} ${B.y}`;
      lab = { x: A.x + cw / 2 + 10, y: (A.y + ch + B.y) / 2 + 4 };
    }

    return makeEdge(parent, d, spec.label, lab);
  });
}

export function drawEdges(edges: Record<EdgeTarget, Edge>, t: number) {
  EDGE_TARGETS.forEach((target, i) => {
    edges[target].draw(
      ss(STAGE_T.EDGE0 + i * STAGE_T.EDGESTEP, STAGE_T.EDGE0 + 0.5 + i * STAGE_T.EDGESTEP, t),
    );
  });
}

export function placeCard(i: number, t: number, to: Pt, card: Card, dim = 1) {
  const k = entM(t, i);
  card.move(to.x, to.y + (1 - k) * 12, k * dim);
}

export function placeLine(l: { g: SVGGElement; x: number; y: number }, k: number, m: number) {
  l.g.style.opacity = String(k * (1 - ss(0, 0.45, m)));
  tf(l.g, l.x + (1 - k) * 6, l.y);
}
