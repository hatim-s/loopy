import { expect, jest, test } from "bun:test";
import type { EventHistoryPage, GlobalLogsPage } from "@loopy/contract";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { eventPageQuery, logPageQuery } from "../src/lib/queries";
import { applyBatch, resetStream } from "../src/lib/stream/apply";
import { stubBackend } from "./backend-stub";
import { AT, logEvent, run } from "./stream-fixtures";

test("log bursts coalesce one refresh behind a slow page request", async () => {
  jest.useFakeTimers();
  const client = new QueryClient();
  const first = Promise.withResolvers<GlobalLogsPage>();
  const refreshed = Promise.withResolvers<void>();

  const empty: GlobalLogsPage = {
    items: [],
    oldest: null,
    newest: null,
    next: null,
    scanned: 0,
    hasMore: false,
  };

  let reads = 0;

  const backend = stubBackend({
    globalLogs: async () => (++reads === 1 ? first.promise : { ...empty, scanned: 3 }),
  });

  const observer = new QueryObserver(client, logPageQuery(backend, { limit: 10 }, true));

  const unsubscribe = observer.subscribe(({ data }) => {
    if (data?.scanned === 3) {
      refreshed.resolve();
    }
  });

  try {
    for (const sequence of [11, 12, 13]) {
      applyBatch(client, [logEvent(sequence, sequence - 10)]);
      jest.advanceTimersByTime(250);
      expect(reads).toBe(1);
    }

    first.resolve(empty);
    await refreshed.promise;
    expect(reads).toBe(2);
  } finally {
    unsubscribe();
    resetStream(client);
    client.clear();
    jest.useRealTimers();
  }
});

test("live pages read the overlap, falling back to a full page on gaps, pruning and manual refresh", async () => {
  jest.useFakeTimers();
  const client = new QueryClient();
  const requests: number[] = [];
  let newest = 12;
  let oldest = 1;

  function page(limit: number): EventHistoryPage {
    const items = Array.from(Array(limit).keys(), (index) => ({
      sequence: newest - index,
      txn: `tx-${newest - index}`,
      runId: run.id,
      slug: run.slug,
      at: new Date(Date.parse(AT) + newest - index).toISOString(),
      entity: "log" as const,
      kind: "written",
      nodeId: null,
    }));

    return {
      oldest,
      newest,
      items,
      scanned: limit,
      scannedToAt: items.at(-1)?.at,
      next: newest - limit + 1,
      hasMore: true,
    };
  }

  const backend = stubBackend({
    eventHistory: async ({ query }) => {
      const limit = Number(query?.limit);
      requests.push(limit);

      return page(limit);
    },
  });

  const observer = new QueryObserver(client, eventPageQuery(backend, { limit: 10 }, true));
  const stop = observer.subscribe(() => undefined);

  async function refresh(sequence: number) {
    applyBatch(client, [logEvent(sequence, sequence)]);
    jest.advanceTimersByTime(250);
    await observer.getCurrentQuery().promise;
    expect(observer.getCurrentResult().data).toEqual(page(10));
  }

  try {
    await observer.getCurrentQuery().promise;
    const previous = observer.getCurrentResult().data?.items[0];
    newest++;
    await refresh(13);
    expect(observer.getCurrentResult().data?.items[1]).toBe(previous);
    expect(requests).toEqual([10, 2]);

    newest += 4;
    await refresh(14);
    expect(requests.slice(-2)).toEqual([2, 10]);

    oldest++;
    newest++;
    await refresh(18);
    expect(requests.slice(-2)).toEqual([2, 10]);

    newest++;
    applyBatch(client, [logEvent(19, 19)]);
    await observer.refetch();
    expect(requests.at(-1)).toBe(10);
    expect(observer.getCurrentResult().data).toEqual(page(10));
  } finally {
    stop();
    resetStream(client);
    client.clear();
    jest.useRealTimers();
  }
});
