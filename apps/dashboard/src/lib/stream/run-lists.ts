import {
  type RunPage,
  type RunSnapshotView,
  type RunView,
  runMatchesQuery,
  type ServerEvent,
} from "@loopy/contract";
import type { Query, QueryClient } from "@tanstack/react-query";
import { keys } from "../keys";
import { historyOf, remember, type SeenVersion, type StreamHistory } from "./history";
import { type HookEvent, newer, waitingAfter } from "./snapshot";

type RunEvent = Extract<ServerEvent, { entity: "run" }>;

type ListWrite = { history: StreamHistory; event: RunEvent };

function* cachedLists(client: QueryClient, runId: string) {
  for (const query of client.getQueryCache().findAll({ queryKey: keys.runLists })) {
    const key = query.queryKey;

    if (key[0] !== "runs" || key.length !== 2) {
      continue;
    }

    const page = client.getQueryData<RunPage>(key);
    const index = page?.runs.findIndex((item) => item.id === runId) ?? -1;

    yield { query, key, filters: key[1], page, index, previous: page?.runs[index] };
  }
}

function acceptListRun(previous: RunView | undefined, query: Query, write: ListWrite): boolean {
  const { history, event } = write;
  const runs = history.lists.get(query) ?? new Map<string, SeenVersion>();
  const saved = runs.get(event.record.id);
  const current = previous ?? saved;

  if (
    event.sequence <= (saved?.sequence ?? -1) ||
    (current !== undefined && !newer(current, event.record))
  ) {
    return false;
  }

  remember(runs, event.record.id, { sequence: event.sequence, updatedAt: event.record.updatedAt });
  history.lists.set(query, runs);

  return true;
}

function updateMembership(client: QueryClient, run: RunView, write?: ListWrite): Set<string> {
  const missing = new Set<string>();
  const seen = historyOf(client).runs.get(run.id);

  for (const { query, key, filters, page, index, previous } of cachedLists(client, run.id)) {
    if (write !== undefined && !acceptListRun(previous, query, write)) {
      continue;
    }

    const matches = runMatchesQuery(filters, run);

    if (page && previous && newer(previous, run)) {
      const runs = page.runs.slice();

      if (matches) {
        runs[index] = run;
      } else {
        runs.splice(index, 1);
      }

      client.setQueryData<RunPage>(key, { ...page, runs });
    }

    // A fetch in flight read the server before this write. If the run could have matched the
    // list then, its answer would bring back the older row, so the refetch restarts. A created
    // run did not exist yet. Any other run the session has never seen might have matched, which
    // bounds those extra restarts to one per run.
    const before = previous ?? seen;

    const stale =
      query.state.fetchStatus === "fetching" &&
      (before === undefined
        ? write?.event.kind !== "created" &&
          runMatchesQuery({ ...filters, status: undefined, waiting: undefined }, run)
        : runMatchesQuery(filters, before));

    if (stale || (previous === undefined && matches)) {
      missing.add(query.queryHash);
    }
  }

  return missing;
}

export function applyHookToLists(client: QueryClient, event: HookEvent): void {
  for (const { key, page, index, previous } of cachedLists(client, event.record.runId)) {
    if (page && previous && event.at >= previous.updatedAt) {
      const waitingOn = waitingAfter(previous, event);
      const runs = page.runs.slice();
      runs[index] = { ...previous, waitingOn };
      client.setQueryData<RunPage>(key, { ...page, runs });
    }
  }
}

/**
 * Refetches lists by query hash. TanStack's refetch cancels a fetch in flight only when the
 * query already holds data (`Query.fetch` with `cancelRefetch`). A first load would instead
 * keep its fetch, which read the server before the event. The silent cancel followed by a
 * fetch is the same restart TanStack applies to a list with data, so a loader awaiting the
 * first load receives the new answer. A failed restart surfaces on the query like any fetch.
 */
export function refetchLists(client: QueryClient, hashes: Set<string>): void {
  if (hashes.size === 0) {
    return;
  }

  for (const hash of hashes) {
    const query = client.getQueryCache().get(hash);

    if (query?.state.data === undefined && query?.state.fetchStatus === "fetching") {
      void query.cancel({ silent: true });
      void query.fetch().catch(() => undefined);
    }
  }

  void client.invalidateQueries({
    queryKey: keys.runLists,
    predicate: (query) => hashes.has(query.queryHash),
  });
}

export function applyRunEvent(client: QueryClient, event: RunEvent) {
  const history = historyOf(client);
  const missing = updateMembership(client, event.record, { history, event });

  if (event.kind === "heartbeat") {
    return { missing: new Set<string>(), statusChanged: false };
  }

  const previous = history.runs.get(event.record.id);

  if (
    previous !== undefined &&
    (event.sequence <= previous.sequence || !newer(previous, event.record))
  ) {
    return { missing, statusChanged: false };
  }

  const { id, slug, status, workspace, createdAt, updatedAt, waitingOn } = event.record;
  remember(history.runs, id, {
    sequence: event.sequence,
    id,
    slug,
    status,
    workspace,
    createdAt,
    updatedAt,
    waitingOn,
  });

  return { missing, statusChanged: previous?.status !== status };
}

export function applyRunView(client: QueryClient, run: RunView): void {
  const key = keys.run(run.id);
  const state = client.getQueryState<RunSnapshotView>(key);

  if (state?.data && !state.isInvalidated && newer(state.data.run, run)) {
    client.setQueryData(key, { ...state.data, run });
  }

  refetchLists(client, updateMembership(client, run));
  void client.invalidateQueries({ queryKey: keys.loopies });
}
