import { expect, test } from "bun:test";
import { join } from "node:path";
import type { ScopeItemsPage, ScopeItemsQuery } from "@loopy/contract";
import { Effect } from "effect";
import { makeSqliteRunStore } from "../src/store";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { seedScopes } from "./fixtures/readmodel-scopes";
import { runScoped } from "./fixtures/test-scope";

test("scope items preserve membership, counts and cursors", async () => {
  const file = join(qualityTestRoot("readmodel"), "runs.sqlite");
  const store = await runScoped(makeSqliteRunStore(file));
  await seedScopes(store);

  const read = (query: ScopeItemsQuery) => Effect.runPromise(store.scopeItems("scope-run", query));

  const all = Array.from(Array(213).keys(), (ordinal) => {
    const counts: ScopeItemsPage["items"][number]["counts"] = { succeeded: 1 };

    if (ordinal % 10 !== 0) {
      counts.waiting = 1;
    }

    if (ordinal % 3 === 0) {
      counts.failed = 1;
    }

    return { index: ordinal * 2, counts };
  });

  for (const limit of [97, 98, 200]) {
    const query = { nodeId: "map", parentScope: "[]", limit };
    const after = (all.length - limit) * 2 - 1;
    expect(await read({ ...query, after })).toEqual({ items: all.slice(-limit), next: null });
    expect(await read({ ...query, after: 424 })).toEqual({ items: [], next: null });

    for (const status of [undefined, "waiting"] as const) {
      const expected = status ? all.filter((item) => item.counts.waiting) : all;
      let cursor: number | undefined;

      for (let offset = 0; offset < expected.length; offset += limit) {
        const page = await read({ ...query, status, after: cursor });
        const items = expected.slice(offset, offset + limit);
        const next = offset + limit < expected.length ? (items.at(-1)?.index ?? null) : null;
        expect(page).toEqual({ items, next });
        cursor = page.next ?? undefined;
      }
    }
  }

  expect(
    await Effect.runPromise(
      store.scopeItems("absent", { nodeId: "map", parentScope: "[]", limit: 200 }),
    ),
  ).toEqual({ items: [], next: null });
});
