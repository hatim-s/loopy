import type { RunSnapshotView, ServerEvent } from "@loopy/contract";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { forgetHistory, historyOf, remember, type StreamHistory } from "./history";
import { applyHookToLists, applyRunEvent, refetchLists } from "./run-lists";
import { applyScheduleEvent } from "./schedules";
import { applyToSnapshot } from "./snapshot";

const REFRESH_DELAY_MS = 250;

type BatchChanges = {
  lists: Set<string>;
  loopies: boolean;
  schedules: Set<string>;
  scheduleOverview: boolean;
  accepted: ServerEvent[];
};

function acceptEvent(history: StreamHistory, event: ServerEvent): boolean {
  const identity =
    event.entity === "schedule"
      ? `schedule:${event.record.workspace}:${event.record.slug}`
      : event.runId;

  if (identity === null || event.sequence <= (history.sequences.get(identity) ?? -1)) {
    return false;
  }

  remember(history.sequences, identity, event.sequence);

  return true;
}

function applyEvent(client: QueryClient, changes: BatchChanges, event: ServerEvent): void {
  // List membership has its own replay fence per list, so it sees run events before the
  // per-run fence below can drop them.
  if (event.entity === "run") {
    const { missing, statusChanged } = applyRunEvent(client, event);

    for (const hash of missing) {
      changes.lists.add(hash);
    }

    changes.loopies ||= statusChanged;
  }

  if (!acceptEvent(historyOf(client), event)) {
    return;
  }

  changes.accepted.push(event);

  if (event.entity === "schedule") {
    changes.loopies = true;
    changes.scheduleOverview = true;

    if (!applyScheduleEvent(client, event)) {
      changes.schedules.add(event.record.workspace);
    }
  } else if (event.entity === "hook") {
    applyHookToLists(client, event);
  }
}

type PendingRefresh = {
  queries: Map<Query, number>;
  trailing: WeakSet<Promise<unknown>>;
  reading?: Query;
  timer?: ReturnType<typeof setTimeout>;
};

const pendingRefreshes = new WeakMap<QueryClient, PendingRefresh>();

// A manual refresh may run while the stream is still collecting events for its next read.
export function pendingEvents(client: QueryClient, queryKey: QueryKey): number {
  const pending = pendingRefreshes.get(client);
  const query = pending?.reading;

  return pending && query?.queryKey === queryKey ? (pending.queries.get(query) ?? 0) : 0;
}

function refetchDerived(pending: PendingRefresh, query: Query): void {
  if (!query.state.isInvalidated || query.state.fetchStatus !== "idle" || !query.isActive()) {
    return;
  }

  // Query.fetch starts the reader synchronously and reports failures through the cache.
  pending.reading = query;
  void query.fetch().catch(() => undefined);
  pending.reading = undefined;
}

function refreshDerived(client: QueryClient, query: Query, count: number): void {
  query.invalidate();
  const fetching = query.promise;

  if (!fetching && !query.isActive()) {
    return;
  }

  const pending = pendingRefreshes.get(client) ?? {
    queries: new Map<Query, number>(),
    trailing: new WeakSet<Promise<unknown>>(),
  };

  pendingRefreshes.set(client, pending);
  pending.queries.set(query, (pending.queries.get(query) ?? 0) + count);

  // A read started before the event clears invalidation when it settles, even if the
  // reader navigates away before the timer fires. Keep one follow-up per stale request.
  if (fetching && !pending.trailing.has(fetching)) {
    pending.trailing.add(fetching);

    const settled = () => {
      if (pendingRefreshes.get(client) !== pending) {
        return;
      }

      query.invalidate();

      if (!pending.queries.has(query)) {
        refetchDerived(pending, query);
      }
    };

    void fetching.then(settled, settled);
  }

  if (pending.timer !== undefined) {
    return;
  }

  pending.timer = setTimeout(() => {
    pending.timer = undefined;

    for (const queued of pending.queries.keys()) {
      refetchDerived(pending, queued);
    }

    pending.queries.clear();
  }, REFRESH_DELAY_MS);
}

// Publish each snapshot once per transaction. A fetch already in flight can still return
// pre-transaction data, so let it settle and follow it with one fresh read.
function applyToQuery(client: QueryClient, query: Query, changes: BatchChanges): boolean {
  const key = query.queryKey;
  const events = changes.accepted;

  switch (key[0]) {
    case "run": {
      // A partial write would clear invalidation without recovering events missed before a reset.
      const snapshot = !query.state.isInvalidated && client.getQueryData<RunSnapshotView>(key);
      const next = snapshot && events.reduce(applyToSnapshot, snapshot);

      if (next && next !== snapshot) {
        client.setQueryData(key, next);
      }

      return (
        (query.state.isInvalidated || query.state.fetchStatus === "fetching") &&
        events.some((event) => event.runId === key[1] && event.entity !== "log")
      );
    }

    case "loopies":
      return changes.loopies;
    case "schedule-overview":
      return changes.scheduleOverview;
    case "schedules":
      return key[1] !== null && changes.schedules.has(key[1]);
    default:
      return query.meta?.refresh !== undefined && events.some(query.meta.refresh);
  }
}

export function applyBatch(client: QueryClient, batch: ServerEvent[]): void {
  const changes: BatchChanges = {
    lists: new Set(),
    loopies: false,
    schedules: new Set(),
    scheduleOverview: false,
    accepted: [],
  };

  for (const event of batch) {
    applyEvent(client, changes, event);
  }

  refetchLists(client, changes.lists);

  for (const query of client.getQueryCache().getAll()) {
    if (applyToQuery(client, query, changes)) {
      refreshDerived(client, query, changes.accepted.length);
    }
  }
}

/** Drops what this cache session applied, so a new session starts from a fresh cursor. */
export function resetStream(client: QueryClient): void {
  forgetHistory(client);
  const pending = pendingRefreshes.get(client);

  if (pending) {
    clearTimeout(pending.timer);
    pendingRefreshes.delete(client);
  }
}
