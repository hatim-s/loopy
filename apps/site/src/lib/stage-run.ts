import { ss } from "./motion";
import {
  EDGE_TARGETS,
  type EdgeTarget,
  NODE_IDS,
  type NodeId,
  RUN,
  runState,
} from "./stage-scenario";
import { type Card, type Edge, el, type Pt, type Rect, txt } from "./stage-svg";

export type Holds = { fail: Rect; failLabel: Pt; wait: Rect; okLabel: Pt };

export function makeRun(
  parent: Element,
  cards: Record<NodeId, Card>,
  edges: Record<EdgeTarget, Edge>,
  holds: Holds,
) {
  const gH = el("g", {}, parent);
  const tok = el("circle", { r: 4.5, class: "tok" }, parent);
  tok.style.opacity = "0";

  const rect = (r: Rect, stroke: string, sw: number) => {
    const e = el(
      "rect",
      { x: r.x, y: r.y, width: r.w, height: r.h, rx: 10, fill: "none", stroke, "stroke-width": sw },
      gH,
    );

    e.style.opacity = "0";

    return e;
  };

  const failRect = rect(holds.fail, "var(--fail)", 1);
  const failT = txt(gH, holds.failLabel.x, holds.failLabel.y, "Failed, retrying 1 of 3", "tag");
  failT.style.fill = "var(--fail)";
  failT.style.opacity = "0";
  const waitRect = rect(holds.wait, "var(--wait)", 1.5);
  const okG = el("g", { transform: `translate(${holds.okLabel.x} ${holds.okLabel.y})` }, gH);
  okG.style.opacity = "0";

  const check = el(
    "path",
    {
      d: "M1 -4.5l3 3l6.5 -7",
      fill: "none",
      stroke: "var(--ok)",
      "stroke-width": 1.6,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    },
    okG,
  );

  const checkLen = check.getTotalLength();
  check.style.strokeDasharray = String(checkLen);
  const okT = txt(okG, 17, 0, "Approved by you", "tag");
  okT.style.fill = "var(--ok)";

  const edgeAt = (target: EdgeTarget, p: number) => {
    const pt = edges[target].at(p);
    tok.setAttribute("cx", String(pt.x));
    tok.setAttribute("cy", String(pt.y));
    tok.style.opacity = "1";
  };

  return function apply(u: number) {
    const S = runState(u);

    for (const id of NODE_IDS) {
      const s = S.st[id];
      cards[id].set(s.s, s.text);
    }

    for (const target of EDGE_TARGETS) {
      edges[target].light(S.lit[target]);
    }

    if (S.token) {
      edgeAt(S.token.edge, S.token.p);
    } else {
      tok.style.opacity = "0";
    }

    const bk = ss(RUN.fail, RUN.fail + 0.5, u) - ss(RUN.retry, RUN.retry + 0.5, u);

    if (bk > 0) {
      edgeAt("checks", 1 - 0.3 * bk);
      edges.checks.light(1 - 0.3 * bk);
    } else if (u >= RUN.wait && u < RUN.ok + 0.6) {
      edgeAt("approve", 1);
    }

    failRect.style.opacity = String(
      ss(RUN.fail, RUN.fail + 0.3, u) - ss(RUN.retry, RUN.retry + 0.3, u),
    );
    failT.style.opacity = String(
      ss(RUN.fail + 0.15, RUN.fail + 0.5, u) - ss(RUN.retry, RUN.retry + 0.3, u),
    );
    const br = ss(RUN.wait, RUN.wait + 0.4, u) - ss(RUN.ok, RUN.ok + 0.3, u);
    waitRect.style.opacity = String(
      br * (0.25 + 0.45 * (0.5 - 0.5 * Math.cos((2 * Math.PI * (u - RUN.wait)) / 1.8))),
    );
    okG.style.opacity = String(ss(RUN.ok, RUN.ok + 0.3, u));
    check.style.strokeDashoffset = String(checkLen * (1 - ss(RUN.ok + 0.1, RUN.ok + 0.45, u)));
  };
}
