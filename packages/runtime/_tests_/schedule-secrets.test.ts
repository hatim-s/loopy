import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import { makeLocalService, Registry } from "../src/local";
import { saveCompiled } from "../src/local/save-compiled";
import { fixedClock } from "./fixtures/clock";
import { compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { startTestDaemon } from "./fixtures/server";
import { fixtureStore } from "./fixtures/service-runtime";
import { runScoped } from "./fixtures/test-scope";
import { eventually } from "./fixtures/wait";

test("a schedule whose declared secret was removed records the missing secret and stays enabled", async () => {
  const root = qualityTestRoot("schedule-secrets");
  const home = join(root, "home");
  const project = join(root, "project");
  const minute = 60_000;
  let now = Date.parse("2026-12-16T00:00:30.000Z");
  const clock = fixedClock(() => now);

  const run = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.runPromise(work.pipe(Effect.provideService(Clock.Clock, clock)));

  mkdirSync(project);

  const secretStore = fixtureSecretStore(home);
  const registry = await run(Registry.make(home, secretStore));

  const body = await compiledBody("nightly", join(project, "nightly.ts"), {
    secrets: ["PILOT_TOKEN"],
  });

  await run(saveCompiled(registry, body));

  const store = await fixtureStore(home);
  const service = makeLocalService({ store, home, registry, secretStore });

  await run(secretStore.set("PILOT_TOKEN", "stored"));
  await run(service.putSchedule("nightly", { cron: "* * * * *", tz: "UTC" }, project));
  await run(secretStore.remove("PILOT_TOKEN"));

  const { daemon } = await startTestDaemon({ store, home, cwd: root, concurrency: 1, secretStore });
  await runScoped(Effect.forkScoped(daemon.run).pipe(Effect.provideService(Clock.Clock, clock)));

  now += minute;
  await run(daemon.wake);

  await run(
    eventually(
      "schedule failure naming the missing secret",
      Effect.map(service.listSchedules(project), (schedules) =>
        schedules.some((row) => row.failure?.error.includes("needs secret PILOT_TOKEN")),
      ),
    ),
  );

  expect(await run(service.listSchedules(project))).toMatchObject([{ enabled: true }]);
  expect(await run(store.queryRuns({ limit: 20, now: new Date(now).toISOString() }))).toEqual([]);
});
