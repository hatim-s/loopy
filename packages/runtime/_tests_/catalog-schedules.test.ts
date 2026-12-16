import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import { makeLocalService, Registry } from "../src/local";
import { fixedClock } from "./fixtures/clock";
import { compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { startTestDaemon } from "./fixtures/server";
import { fixtureStore } from "./fixtures/service-runtime";
import { runScoped } from "./fixtures/test-scope";
import { eventually } from "./fixtures/wait";

test("local schedules require a source binding and keep their exact workspace through firing", async () => {
  const root = qualityTestRoot("catalog-schedules");
  const home = join(root, "home");
  const nested = join(root, "nested");
  const slug = "scheduled";
  const minute = 60_000;
  let now = Date.parse("2026-10-17T00:00:00.000Z");
  const clock = fixedClock(() => now);
  const at = (offset: number) => new Date(now + offset).toISOString();

  const run = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.runPromise(work.pipe(Effect.provideService(Clock.Clock, clock)));

  mkdirSync(nested);

  const store = await fixtureStore(home);
  const service = makeLocalService({ store, home });
  const legacy = await run(Registry.make(join(root, ".loopy")));
  await run(legacy.save(await compiledBody(slug, join(root, "old.ts"))));
  const schedule = { cron: "* * * * *", tz: "UTC", input: {} };
  await run(
    store.putSchedule({
      ...schedule,
      workspace: root,
      slug,
      enabled: true,
      nextFireAt: at(minute),
    }),
  );

  const source = join(root, "global.ts");
  await run(service.putLoopy(slug, await compiledBody(slug, source)));
  await run(service.putSchedule(slug, schedule, nested));
  const update = await compiledBody(slug, source, { description: "Updated in place" });
  await run(service.putLoopy(slug, update));

  const { daemon } = await startTestDaemon({ store, home, cwd: root, concurrency: 1 });

  await runScoped(Effect.forkScoped(daemon.run).pipe(Effect.provideService(Clock.Clock, clock)));

  const query = Effect.suspend(() => store.queryRuns({ limit: 20, now: at(0) }));

  const nextSlot = async () => {
    now += minute;
    await run(daemon.wake);
  };

  const waitForFailure = (workspace: string, error: string) =>
    run(
      eventually(
        `schedule failure in ${workspace}`,
        Effect.map(service.listSchedules(workspace), (schedules) =>
          schedules.some((row) => !row.enabled && row.failure?.error.includes(error)),
        ),
      ),
    );

  await nextSlot();
  await waitForFailure(root, "original source was never recorded");
  await run(
    eventually(
      "first bound schedule run",
      Effect.map(query, (rows) => rows.length === 1),
    ),
  );
  expect(await run(query)).toMatchObject([{ workspace: nested, revision: update.revision }]);
  expect(await run(service.listSchedules(root))).toMatchObject([{ failure: { retryAt: null } }]);

  const replacement = await compiledBody(slug, join(root, "replacement.ts"));
  await run(service.putLoopy(slug, { ...replacement, replace: true }));
  await nextSlot();
  await waitForFailure(nested, "global slug belongs to a different source");
  expect(await run(query)).toHaveLength(1);

  expect(await run(service.putSchedule(slug, schedule, nested))).toMatchObject({
    workspace: nested,
    enabled: true,
    failure: null,
  });
  await nextSlot();
  await run(
    eventually(
      "rebound schedule run",
      Effect.map(query, (rows) => rows.length === 2),
    ),
  );
  expect(await run(query)).toMatchObject([
    { workspace: nested, revision: replacement.revision },
    { workspace: nested, revision: update.revision },
  ]);

  const incompatible = await compiledBody(slug, join(root, "replacement.ts"), {
    input: { required: "string" },
  });

  await run(service.putLoopy(slug, incompatible));
  await nextSlot();
  await waitForFailure(nested, "saved input no longer matches");
  expect(await run(query)).toHaveLength(2);
});
