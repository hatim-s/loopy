import type { LoopyView, RunStatus } from "@loopy/contract";
import { countTotal } from "./format";
import { inFlightCount, successRate } from "./status";

export const LOOPY_FILTERS = ["all", "scheduled", "failing", "active"] as const;

export type LoopyFilter = (typeof LOOPY_FILTERS)[number];

export const LOOPY_SORTS = ["attention", "name", "success", "runs", "next"] as const;

export type LoopySort = (typeof LOOPY_SORTS)[number];

const MATCH = {
  all: () => true,
  scheduled: (loopy) => nextFire(loopy) !== null,
  failing: (loopy) => loopy.lastRun?.status === "failed",
  active: ({ counts }) => inFlightCount(counts) > 0,
} satisfies Record<LoopyFilter, (loopy: LoopyView) => boolean>;

// Lower ranks need a person sooner: a failure, then work held or in flight, then the rest.
const RANK = {
  failed: 0,
  suspended: 1,
  paused: 1,
  running: 2,
  pausing: 2,
  cancelling: 2,
  queued: 2,
  cancelled: 3,
  succeeded: 4,
} satisfies Record<RunStatus, number>;

const NEVER = 5;

function nextFire({ schedule }: LoopyView): string | null {
  return schedule?.state === "saved" && schedule.enabled ? schedule.nextFireAt : null;
}

const COMPARE = {
  attention: (a, b) =>
    (a.lastRun ? RANK[a.lastRun.status] : NEVER) - (b.lastRun ? RANK[b.lastRun.status] : NEVER) ||
    (b.lastRun?.createdAt ?? "").localeCompare(a.lastRun?.createdAt ?? ""),
  name: (a, b) => a.slug.localeCompare(b.slug),
  success: (a, b) => (successRate(a.counts) ?? -1) - (successRate(b.counts) ?? -1),
  runs: (a, b) => countTotal(a.counts) - countTotal(b.counts),
  next: (a, b) => {
    const left = nextFire(a);
    const right = nextFire(b);

    // Unscheduled loopies sort last whichever way the column points.
    if (left === null || right === null) {
      return Number(left === null) - Number(right === null);
    }

    return left.localeCompare(right);
  },
} satisfies Record<LoopySort, (a: LoopyView, b: LoopyView) => number>;

type LoopyTableQuery = { q: string; show: LoopyFilter; sort: LoopySort; desc: boolean };

/** Filters, counts per filter for the tabs, and sorted rows. The slug breaks every tie. */
export function loopyTable(loopies: LoopyView[], query: LoopyTableQuery) {
  const needle = query.q.trim().toLowerCase();

  const matching = loopies.filter(
    (loopy) =>
      needle === "" ||
      loopy.slug.toLowerCase().includes(needle) ||
      (loopy.description ?? "").toLowerCase().includes(needle),
  );

  const counts = { all: 0, scheduled: 0, failing: 0, active: 0 } satisfies Record<
    LoopyFilter,
    number
  >;

  for (const filter of LOOPY_FILTERS) {
    counts[filter] = matching.filter(MATCH[filter]).length;
  }

  const direction = query.desc ? -1 : 1;

  const rows = matching
    .filter(MATCH[query.show])
    .sort((a, b) => direction * COMPARE[query.sort](a, b) || a.slug.localeCompare(b.slug));

  return { rows, counts };
}

/**
 * A project definition shadows a global one with its slug in that workspace. The global row
 * may name another workspace, since the service lists it once under the first that sees it.
 */
export function loopyInWorkspace(
  rows: readonly LoopyView[],
  slug: string,
  workspace: string | undefined,
) {
  return (
    rows.find((row) => row.slug === slug && row.workspace === workspace) ??
    rows.find((row) => row.slug === slug && row.scope === "global")
  );
}

/** A loopy is one slug in one workspace; a global definition is the same slug everywhere. */
export function loopyTarget(loopy: Pick<LoopyView, "slug" | "scope" | "workspace">) {
  return { slug: loopy.slug, workspace: loopy.scope === "global" ? undefined : loopy.workspace };
}
