import { COMMANDS, example, WORKFLOW_FILE, WORKFLOW_SLUG } from "./commands";
import { clamp } from "./motion";
import { RUN, STAGE_T, type Status } from "./stage-scenario";
import { el, txt } from "./stage-svg";

type TermRow =
  | { t0: number; kind: "cmd"; text: string; dur: number }
  | { t0: number; kind: "out"; text: string }
  | { t0: number; kind: "log"; log: [string, string]; status: Status };

const STATUS_FILL: Record<Status, string> = {
  succeeded: "var(--ok)",
  failed: "var(--fail)",
  waiting: "var(--wait)",
  running: "var(--run)",
  pending: "var(--subtle)",
};

export function makeTerminal(parent: Element, x0: number, y0: number) {
  const timeline: TermRow[] = [
    { t0: 0.2, kind: "cmd", text: example(COMMANDS.save), dur: 0.8 },
    { t0: 1.1, kind: "out", text: `"slug": "${WORKFLOW_SLUG}",` },
    { t0: 3.2, kind: "out", text: '"revision": "7f2c9e41…",' },
    { t0: 3.4, kind: "out", text: `"source": "${WORKFLOW_FILE}"` },
    { t0: 3.7, kind: "cmd", text: example(COMMANDS.graph), dur: 0.6 },
    { t0: 6.6, kind: "out", text: "1:audit command [next -> 2:pick]" },
    { t0: 6.8, kind: "out", text: "3:patched branch" },
    { t0: 7.0, kind: "out", text: "8:approve wait [next -> 9:push]" },
    { t0: 7.2, kind: "cmd", text: example(COMMANDS.run), dur: 0.6 },
    ...RUN.ev.flatMap((e): TermRow[] =>
      e.log ? [{ t0: STAGE_T.RUN0 + e.t, kind: "log", log: e.log, status: e.s }] : [],
    ),
    { t0: STAGE_T.RUN0 + RUN.total + 0.15, kind: "out", text: '"status": "succeeded"' },
  ];

  const lh = 22;
  let y = y0;

  const rows = timeline.map((r, i) => {
    if (r.kind === "cmd" && i) {
      y += lh;
    }

    const g = el("g", { transform: `translate(${x0} ${y})`, class: "mono" }, parent);
    g.style.opacity = "0";
    const a = txt(g, 0, 0, "", "mono");
    a.style.fontSize = "13px";

    if (r.kind === "cmd") {
      a.style.fill = "var(--text)";
    } else if (r.kind === "out") {
      a.style.fill = "var(--muted)";
    } else {
      a.style.fill = "var(--subtle)";
      const b = txt(g, 118, 0, r.log[1], "mono");
      b.style.fontSize = "13px";
      b.style.fill = STATUS_FILL[r.status];
    }

    y += lh;

    return { g, a, r };
  });

  const cursor = el("rect", { width: 7, height: 15, y: -12, fill: "var(--accent)" }, parent);
  cursor.style.opacity = "0";

  return (t: number) => {
    let curRow: (typeof rows)[number] | null = null;

    for (const row of rows) {
      const r = row.r;

      if (t < r.t0) {
        row.g.style.opacity = "0";
        continue;
      }

      row.g.style.opacity = "1";

      if (r.kind === "cmd") {
        const n = Math.floor(clamp((t - r.t0) / r.dur) * r.text.length);
        row.a.textContent = `$ ${r.text.slice(0, n)}`;

        if (t < r.t0 + r.dur + 0.3) {
          curRow = row;
        }
      } else if (r.kind === "out") {
        row.a.textContent = r.text;
      } else {
        row.a.textContent = r.log[0];
      }
    }

    if (curRow) {
      cursor.style.opacity = "1";
      cursor.setAttribute("transform", curRow.g.getAttribute("transform") ?? "");
      cursor.setAttribute("x", String(curRow.a.getComputedTextLength() + 2));
    } else {
      cursor.style.opacity = "0";
    }
  };
}
