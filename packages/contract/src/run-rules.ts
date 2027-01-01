import { isTerminalRun } from "@loopy/core";
import { encodeRunCursor, type RunsQuery } from "./api";
import type { RunView } from "./views";

export function canResumeRun(run: Pick<RunView, "status" | "owner" | "ownerStale">): boolean {
  return (
    !isTerminalRun(run.status) &&
    run.status !== "cancelling" &&
    (run.owner === null || run.ownerStale)
  );
}

export function canPauseRun(run: Pick<RunView, "status">): boolean {
  return (
    !isTerminalRun(run.status) &&
    run.status !== "paused" &&
    run.status !== "pausing" &&
    run.status !== "cancelling"
  );
}

/**
 * Any unfinished run can be cancelled. The daemon stops running steps and runs finally cleanup
 * before the run ends.
 */
export function canCancelRun(run: Pick<RunView, "status">): boolean {
  return !isTerminalRun(run.status) && run.status !== "cancelling";
}

// The store's `active` filter selects the same statuses.
const ACTIVE_RUN_STATUSES = ["running", "pausing", "cancelling"] as const;

/** The client-side form of the store's run list filter, for patching cached lists from events. */
export function runMatchesQuery(
  query: RunsQuery,
  run: Pick<RunView, "id" | "slug" | "status" | "workspace" | "createdAt" | "waitingOn">,
): boolean {
  const waiting = query.waiting === undefined ? undefined : String(query.waiting) === "true";

  return (
    (query.slug === undefined || query.slug === run.slug) &&
    (query.status === undefined ||
      query.status === run.status ||
      (query.status === "active" && ACTIVE_RUN_STATUSES.some((status) => status === run.status))) &&
    (query.workspace === undefined || query.workspace === run.workspace) &&
    (query.before === undefined || encodeRunCursor(run) < query.before) &&
    (query.from === undefined || run.createdAt >= query.from) &&
    (query.to === undefined || run.createdAt < query.to) &&
    (waiting === undefined || waiting === (run.waitingOn !== null))
  );
}
