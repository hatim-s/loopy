import { expect, test } from "bun:test";
import { join } from "node:path";
import { emptyRunCounts, encodeRunCursor, type RunDefinitionCount } from "@loopy/contract";
import type { RunOutcome, RunStatus, StoreEffect } from "@loopy/core";
import { Effect } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { makeSqliteRunStore } from "../src/store";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { runScoped } from "./fixtures/test-scope";

const run = Effect.runPromise;

const at = newRun().createdAt;

const identities = [
  { workspace: "alpha", slug: "shared" },
  { workspace: "alpha", slug: "shared" },
  { workspace: "bravo", slug: "shared" },
  { workspace: "bravo", slug: "shared" },
  { workspace: "alpha", slug: "other" },
  { workspace: "a|b", slug: "c" },
  { workspace: "a", slug: "b|c" },
];

const group = ({ workspace, slug, status }: Omit<RunDefinitionCount, "count">) =>
  JSON.stringify([workspace, slug, status]);

test("grouped counts match filtered authoritative runs through transitions and rollback", async () => {
  const file = join(qualityTestRoot("readmodel"), "runs.sqlite");
  const store = await runScoped(makeSqliteRunStore(file));

  const apply = (runId: string, ...effects: StoreEffect[]) =>
    run(store.apply({ runId, token: "owner", effects }));

  const finish = (id: string, outcome: RunOutcome) =>
    apply(id, { kind: "finish_run", outcome, at });

  async function check(expected: Partial<Record<RunStatus, number>>) {
    const counts = new Map<string, number>();
    const totals = emptyRunCounts();
    const seen = new Set<string>();
    let before: string | undefined;

    do {
      const page = await run(store.queryRuns({ now: at, limit: 2, before }));

      for (const record of page) {
        expect(seen.has(record.id)).toBe(false);
        seen.add(record.id);
        const key = group(record);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        totals[record.status]++;
      }

      const last = page.at(-1);
      before = last && encodeRunCursor(last);
    } while (before);

    expect(totals).toEqual({ ...emptyRunCounts(), ...expected });

    // Consuming each key catches duplicate groups as well as missing or extra rows.
    for (const row of await run(store.runCountsByDefinition())) {
      const key = group(row);
      expect(counts.get(key)).toBe(row.count);
      counts.delete(key);
    }

    expect(counts.size).toBe(0);
  }

  await check({});

  for (const [index, identity] of identities.entries()) {
    await run(
      store.createRun({
        ...newRun(),
        ...identity,
        id: `count-${index}`,
        input: { retained: index },
      }),
    );
  }

  await check({ queued: 7 });
  await run(store.claim("count-0", "owner"));
  await check({ queued: 6, running: 1 });
  await run(store.release("count-0", "owner"));
  await check({ queued: 6, suspended: 1 });
  await run(store.claim("count-0", "owner"));
  await finish("count-0", { status: "succeeded", output: { kept: true } });
  await check({ queued: 6, succeeded: 1 });
  await run(store.claim("count-1", "owner"));
  await apply("count-1", { kind: "suspend_run", wakeAt: "2026-10-23T01:00:00.000Z" });
  await check({ queued: 5, succeeded: 1, suspended: 1 });
  await run(store.claim("count-2", "owner"));
  await finish("count-2", { status: "failed", error: "controlled failure" });
  await run(store.claim("count-3", "owner"));
  await finish("count-3", { status: "cancelled" });
  await check({ queued: 3, succeeded: 1, suspended: 1, failed: 1, cancelled: 1 });

  await run(store.claim("count-4", "owner"));
  const cursor = await run(store.eventCursor());
  await expect(
    apply(
      "count-4",
      { kind: "finish_run", outcome: { status: "succeeded", output: null }, at },
      { kind: "suspend_run", wakeAt: "invalid-timestamp" },
    ),
  ).rejects.toThrow("invalid-timestamp");
  await check({ queued: 2, running: 1, succeeded: 1, suspended: 1, failed: 1, cancelled: 1 });
  expect(await run(store.eventCursor())).toEqual(cursor);

  const query = { limit: 200, now: at };
  const records = await run(store.queryRuns(query));
  const rows = await run(store.runCountsByDefinition());
  await run(store.close());

  const reopened = await runScoped(makeSqliteRunStore(file));
  expect(await run(reopened.runCountsByDefinition())).toEqual(rows);
  expect(await run(reopened.queryRuns(query))).toEqual(records);
  expect(await run(reopened.eventCursor())).toEqual(cursor);
});
