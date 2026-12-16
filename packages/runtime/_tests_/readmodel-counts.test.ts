import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { makeSqliteRunStore } from "../src/store";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { checkCountHistory } from "./fixtures/readmodel-assertions";
import { countHistory, readmodelAt } from "./fixtures/readmodel-history";
import { runScoped } from "./fixtures/test-scope";

test("grouped counts match filtered authoritative runs through transitions and rollback", async () => {
  const directory = qualityTestRoot("readmodel");
  const file = join(directory, "runs.sqlite");
  const sqlite = await runScoped(makeSqliteRunStore(file));

  checkCountHistory(
    await countHistory(sqlite),
    "Invalid store timestamp 'invalid-timestamp'. Validate timestamps before persistence.",
  );

  const records = await Effect.runPromise(sqlite.queryRuns({ limit: 200, now: readmodelAt }));
  const cursor = await Effect.runPromise(sqlite.eventCursor());
  const rows = await Effect.runPromise(sqlite.runCountsByDefinition());
  await Effect.runPromise(sqlite.close());

  const reopened = await runScoped(makeSqliteRunStore(file));
  expect(await Effect.runPromise(reopened.runCountsByDefinition())).toEqual(rows);
  expect(await Effect.runPromise(reopened.queryRuns({ limit: 200, now: readmodelAt }))).toEqual(
    records,
  );
  expect(await Effect.runPromise(reopened.eventCursor())).toEqual(cursor);
});
