import { expect, test } from "bun:test";
import type { RunPage, RunView } from "@loopy/contract";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { applyBatch } from "../src/lib/stream/apply";
import { list, page, rows, run, runEvent, running } from "./stream-fixtures";

/** Status lists whose fetches read the server when they start and answer only when released. */
function heldLists(client: QueryClient) {
  let server: RunView[] = [];
  const held: (() => void)[] = [];
  const fetches = new Map<RunView["status"], number>();

  return {
    queryFn(status: RunView["status"]) {
      return () => {
        fetches.set(status, (fetches.get(status) ?? 0) + 1);
        const answer = server.filter((row) => row.status === status);

        return new Promise<RunPage>((resolve) => held.push(() => resolve(page(answer))));
      };
    },
    /** Without rows the list has no data yet, so subscribing starts its first load. */
    observe(status: RunView["status"], initial?: RunView[]) {
      if (initial !== undefined) {
        client.setQueryData(list({ status }), page(initial));
      }

      const observer = new QueryObserver(client, {
        queryKey: list({ status }),
        staleTime: Infinity,
        queryFn: this.queryFn(status),
      });

      observer.subscribe(() => {});

      return observer;
    },
    serve(answer: RunView[]) {
      server = answer;
    },
    fetches: (status: RunView["status"]) => fetches.get(status) ?? 0,
    /** Answers every held fetch and waits until the cache has settled each one. */
    async release() {
      const inflight = client
        .getQueryCache()
        .getAll()
        .flatMap((query) => (query.promise ? [query.promise] : []));

      for (const answer of held.splice(0)) {
        answer();
      }

      await Promise.allSettled(inflight);
    },
  };
}

test("a status change restarts a list fetch that started before it, even when the list lacks the run", async () => {
  const client = new QueryClient();
  const lists = heldLists(client);
  lists.observe("queued", []);
  lists.observe("running", []);
  void lists.observe("failed", []).refetch();
  lists.serve([run]);
  applyBatch(client, [runEvent(11, run, "created")]);
  lists.serve([running]);
  applyBatch(client, [runEvent(12, running)]);
  const beat = { ...running, updatedAt: "2026-10-17T10:00:02.000Z" };
  applyBatch(client, [runEvent(13, beat, "heartbeat")]);
  await lists.release();

  expect(rows(client, list({ status: "queued" }))).toEqual([]);
  expect(rows(client, list({ status: "running" }))).toEqual([running]);
  expect(lists.fetches("queued")).toBe(2);
  expect(lists.fetches("running")).toBe(1);
  expect(lists.fetches("failed")).toBe(1);
});

test("a run leaving a list restarts that list's fetch already in flight", async () => {
  const client = new QueryClient();
  const lists = heldLists(client);
  lists.serve([run]);
  void lists.observe("queued", [run]).refetch();
  lists.serve([running]);
  applyBatch(client, [runEvent(11, running)]);
  await lists.release();

  expect(rows(client, list({ status: "queued" }))).toEqual([]);
  expect(lists.fetches("queued")).toBe(2);
});

test("a status change restarts a list's first load that read the server before it", async () => {
  const client = new QueryClient();
  const lists = heldLists(client);
  applyBatch(client, [runEvent(11, run, "created")]);
  lists.serve([run]);
  const queued = lists.observe("queued");
  lists.observe("failed");
  lists.observe("running", []);
  lists.serve([running]);
  applyBatch(client, [runEvent(12, running)]);
  await lists.release();
  await lists.release();

  expect(rows(client, list({ status: "queued" }))).toEqual([]);
  expect(rows(client, list({ status: "running" }))).toEqual([running]);
  expect(rows(client, list({ status: "failed" }))).toEqual([]);
  expect(queued.getCurrentResult()).toMatchObject({ status: "success", fetchStatus: "idle" });
  expect(lists.fetches("queued")).toBe(2);
  expect(lists.fetches("running")).toBe(1);
  expect(lists.fetches("failed")).toBe(1);
});

test("a restarted first load without an observer still answers its loader", async () => {
  const client = new QueryClient();
  const lists = heldLists(client);
  applyBatch(client, [runEvent(11, run, "created")]);
  lists.serve([run]);

  const loaded = client.fetchQuery({
    queryKey: list({ status: "queued" }),
    queryFn: lists.queryFn("queued"),
  });

  lists.serve([running]);
  applyBatch(client, [runEvent(12, running)]);
  await lists.release();
  await lists.release();

  expect((await loaded).runs).toEqual([]);
  expect(client.getQueryState(list({ status: "queued" }))?.fetchStatus).toBe("idle");
  expect(lists.fetches("queued")).toBe(2);
});
