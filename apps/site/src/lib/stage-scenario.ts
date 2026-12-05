import { WORKFLOW_SLUG } from "./commands";
import { clamp, ss } from "./motion";

type Kind = "agent" | "shell" | "route" | "verify" | "approval";

export type NodeId = "audit-deps" | "patched" | "bump" | "checks" | "approve" | "open-pr";

export type EdgeTarget = Exclude<NodeId, "audit-deps">;

export type StageNode = { id: NodeId; kind: Kind; name: string };

type EdgeSpec = { from: NodeId; to: EdgeTarget; label?: string };

type SourceRow = readonly [line: string, call: string, args: string, nodeId?: NodeId];

export type Status = "pending" | "running" | "succeeded" | "failed" | "waiting";

type NodeRunState = { s: Status; text: string };

type RunEvent = { t: number; node: NodeId; s: Status; text: string; log?: [string, string] };

type Token = { edge: EdgeTarget; t0: number; t1: number };

// The builder calls in cve-patch.loopy.ts. A row with a node id becomes that card.
export const SOURCE: readonly SourceRow[] = [
  ["01", "loopy", `"${WORKFLOW_SLUG}", { run }`],
  ["02", "sh", '["bun", "audit", "--json"]', "audit-deps"],
  ["03", "code", '"pick", { in: { audit } }'],
  ["04", "branch", "pick.patched = true", "patched"],
  ["05", "sh", '["codex", "exec", pick.prompt]', "bump"],
  ["06", "sh", '["bun", "install"]'],
  ["07", "sh", '["bun", "run", "check"], { retry }', "checks"],
  ["08", "wait", '"approve", { payload }', "approve"],
  ["09", "sh", '["git", "push", "-u", "origin"]'],
  ["10", "sh", '["gh", "pr", "create", "--fill"]', "open-pr"],
  ["11", "return", "{ pr }"],
];

const NODE_BY_ID: Record<NodeId, StageNode> = {
  "audit-deps": { id: "audit-deps", kind: "shell", name: "Audit dependencies" },
  patched: { id: "patched", kind: "route", name: "Patched release?" },
  bump: { id: "bump", kind: "agent", name: "Apply smallest bump" },
  checks: { id: "checks", kind: "verify", name: "Run checks" },
  approve: { id: "approve", kind: "approval", name: "Approve before push" },
  "open-pr": { id: "open-pr", kind: "shell", name: "Open pull request" },
};

export const NODE_IDS: readonly NodeId[] = [
  "audit-deps",
  "patched",
  "bump",
  "checks",
  "approve",
  "open-pr",
];

export const NODE_INDEX: Record<NodeId, number> = {
  "audit-deps": 0,
  patched: 1,
  bump: 2,
  checks: 3,
  approve: 4,
  "open-pr": 5,
};

const EDGE_BY_TARGET: Record<EdgeTarget, EdgeSpec> = {
  patched: { from: "audit-deps", to: "patched" },
  bump: { from: "patched", to: "bump", label: "yes" },
  checks: { from: "bump", to: "checks" },
  approve: { from: "checks", to: "approve", label: "pass" },
  "open-pr": { from: "approve", to: "open-pr" },
};

export const EDGE_TARGETS: readonly EdgeTarget[] = [
  "patched",
  "bump",
  "checks",
  "approve",
  "open-pr",
];

export const HUE: Record<Kind, string> = {
  agent: "var(--hue-agent)",
  shell: "var(--hue-shell)",
  route: "var(--hue-route)",
  verify: "var(--hue-verify)",
  approval: "var(--hue-approval)",
};

export const KIND: Record<Kind, string> = {
  agent: "Agent",
  shell: "Shell",
  route: "Route",
  verify: "Verify",
  approval: "Approval",
};

export const STAGE_T = {
  line0: 1.2,
  lineStep: 0.11,
  fade0: 4.4,
  fade1: 5.0,
  E0: 4.5,
  STEP: 0.28,
  DUR: 0.6,
  EDGE0: 6.4,
  EDGESTEP: 0.12,
  RUN0: 7.9,
  CYCLE: 18,
  phases: [3.6, 7.9, 17.5] as const,
};

export function mapNodes<T>(fn: (node: StageNode, index: number) => T): Record<NodeId, T> {
  return {
    "audit-deps": fn(NODE_BY_ID["audit-deps"], 0),
    patched: fn(NODE_BY_ID.patched, 1),
    bump: fn(NODE_BY_ID.bump, 2),
    checks: fn(NODE_BY_ID.checks, 3),
    approve: fn(NODE_BY_ID.approve, 4),
    "open-pr": fn(NODE_BY_ID["open-pr"], 5),
  };
}

export function mapEdges<T>(fn: (spec: EdgeSpec, index: number) => T): Record<EdgeTarget, T> {
  return {
    patched: fn(EDGE_BY_TARGET.patched, 0),
    bump: fn(EDGE_BY_TARGET.bump, 1),
    checks: fn(EDGE_BY_TARGET.checks, 2),
    approve: fn(EDGE_BY_TARGET.approve, 3),
    "open-pr": fn(EDGE_BY_TARGET["open-pr"], 4),
  };
}

// Fixed schedule in seconds; the retry and approval get extra screen time.
export const RUN = (() => {
  const ev: RunEvent[] = [];
  const tok: Token[] = [];
  let t = 0;

  const push = (node: NodeId, s: Status, text: string, log?: [string, string]) =>
    ev.push({ t, node, s, text, log });

  const edge = (target: EdgeTarget) => {
    tok.push({ edge: target, t0: t, t1: t + 0.25 });
    t += 0.25;
  };

  push("audit-deps", "running", "Running");
  t += 0.45;
  push("audit-deps", "succeeded", "Succeeded", ["audit-deps", "1 critical, lodash 4.17.20"]);
  edge("patched");
  push("patched", "running", "Running");
  t += 0.4;
  push("patched", "succeeded", "Succeeded", ["patched", "yes, 4.17.21"]);
  edge("bump");
  push("bump", "running", "Running");
  t += 0.6;
  push("bump", "succeeded", "Succeeded", ["bump", "1 file changed"]);
  edge("checks");
  push("checks", "running", "Running");
  t += 0.5;
  const fail = t;
  push("checks", "failed", "Failed", ["checks", "verify failed, attempt 1 of 3"]);
  t += 1.4;
  const retry = t;
  push("checks", "running", "Running, attempt 2");
  t += 1.1;
  const pass = t;
  push("checks", "succeeded", "Succeeded", ["checks", "verify succeeded, attempt 2"]);
  edge("approve");
  push("approve", "running", "Running");
  t += 0.25;
  const wait = t;
  push("approve", "waiting", "Waiting for you", ["approve", "waiting for you"]);
  t += 2.5;
  const ok = t;
  push("approve", "succeeded", "Approved", ["approve", "approval granted"]);
  t += 0.6;
  edge("open-pr");
  push("open-pr", "running", "Running");
  t += 0.4;
  push("open-pr", "succeeded", "Succeeded", ["open-pr", "PR #433 opened"]);

  return { ev, tok, total: t, fail, retry, pass, wait, ok };
})();

export function runState(u: number) {
  const st = mapNodes<NodeRunState>((n) => ({
    s: "pending",
    text: KIND[n.kind],
  }));

  for (const e of RUN.ev) {
    if (e.t <= u) {
      st[e.node] = { s: e.s, text: e.text };
    }
  }

  let token: { edge: EdgeTarget; p: number } | null = null;
  const lit = mapEdges(() => 0);

  for (const k of RUN.tok) {
    if (u >= k.t0 && u < k.t1) {
      token = { edge: k.edge, p: (u - k.t0) / (k.t1 - k.t0) };
    }

    lit[k.edge] = u < k.t0 ? 0 : u >= k.t1 ? 1 : (u - k.t0) / (k.t1 - k.t0);
  }

  return { st, token, lit };
}

// 0..1 while the verify card is failed or retrying, and while the approval waits; focus is the card that stays bright.
export function holdOf(u: number) {
  const h1 = ss(RUN.fail, RUN.fail + 0.35, u) - ss(RUN.pass, RUN.pass + 0.35, u);
  const h2 = ss(RUN.wait, RUN.wait + 0.35, u) - ss(RUN.ok + 0.35, RUN.ok + 0.7, u);

  return { hold: clamp(h1 + h2), focus: h1 > h2 ? ("checks" as const) : ("approve" as const) };
}
