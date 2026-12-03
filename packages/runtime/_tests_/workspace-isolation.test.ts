import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { makeLocalService } from "../src/local";
import { openRunStore } from "../src/store";
import { compiledBody } from "./fixtures/compiled";
import { serveHttp } from "./fixtures/http-server";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { runScoped } from "./fixtures/test-scope";

const SLUG = "same-slug";

/** Two scheduling workspaces using the same global definition. */
async function fixture() {
  const root = qualityTestRoot("workspaces");
  const home = join(root, "home");
  const workspaceA = join(root, "project-a");
  const workspaceB = join(root, "project-b");

  for (const workspace of [workspaceA, workspaceB]) {
    mkdirSync(join(workspace, ".loopy", "loopies"), { recursive: true });
  }

  const store = await runScoped(openRunStore(home));
  const service = makeLocalService({ store, home });

  const body = await compiledBody(SLUG, join(workspaceA, `${SLUG}.loopy.ts`));
  await Effect.runPromise(service.putLoopy(SLUG, body));

  const { call, origin: baseUrl } = serveHttp({ service, store, cwd: workspaceA });

  return { baseUrl, call, service, store, workspaceA, workspaceB };
}

const schedule = { cron: "@daily", tz: "UTC", input: {}, enabled: true };

test("HTTP schedule edits for one slug stay inside the workspace they name", async () => {
  const { call, service, workspaceA, workspaceB } = await fixture();
  const a = await Effect.runPromise(service.putSchedule(SLUG, schedule, workspaceA));
  const inB = { params: { slug: SLUG }, query: { workspace: workspaceB } };
  const b = await call("putSchedule", { ...inB, body: { ...schedule, cron: "@hourly" } });

  expect(a.workspace).toBe(workspaceA);
  expect(b.workspace).toBe(workspaceB);
  expect(await call("schedules", { query: { workspace: workspaceA } })).toEqual([a]);
  expect(await call("schedules", { query: { workspace: workspaceB } })).toEqual([b]);

  await call("putSchedule", { ...inB, body: { cron: "@weekly", input: schedule.input } });
  const disabled = await call("setScheduleEnabled", { ...inB, body: { enabled: false } });
  expect(disabled).toMatchObject({ cron: "@weekly", enabled: false, version: 3 });
  expect(await call("schedules", { query: { workspace: workspaceB } })).toEqual([disabled]);

  await call("deleteSchedule", inB);
  expect(await call("schedules", { query: { workspace: workspaceB } })).toEqual([]);
  expect(await call("schedules", { query: { workspace: workspaceA } })).toEqual([a]);
});

test("schedule overview exposes each workspace for one global definition", async () => {
  const { baseUrl, call, service, store, workspaceA, workspaceB } = await fixture();
  const inB = { params: { slug: SLUG }, query: { workspace: workspaceB } };
  const b = await call("putSchedule", { ...inB, body: schedule });

  expect((await fetch(`${baseUrl}/api/schedules/overview`)).status).toBe(401);
  expect(await call("loopies", {})).toMatchObject([
    { slug: SLUG, workspace: workspaceA, scope: "global", schedule: null },
  ]);
  expect(await call("loopies", { query: { workspace: workspaceB } })).toMatchObject([
    { slug: SLUG, workspace: workspaceB, scope: "global", schedule: { cron: b.cron } },
  ]);
  expect(await call("schedules", { query: { workspace: workspaceA } })).toEqual([]);
  expect(await call("scheduleOverview", {})).toEqual({
    workspaces: [workspaceB],
    active: 1,
    next: [
      { workspace: workspaceB, slug: b.slug, cron: b.cron, tz: b.tz, nextFireAt: b.nextFireAt },
    ],
  });

  const a = await Effect.runPromise(
    service.putSchedule(SLUG, { ...schedule, enabled: false }, workspaceA),
  );

  await call("putSchedule", { ...inB, body: { ...schedule, cron: "@hourly" } });
  expect((await call("scheduleOverview", {})).next[0]?.cron).toBe("@hourly");

  await call("setScheduleEnabled", { ...inB, body: { enabled: false } });
  expect(await call("scheduleOverview", {})).toEqual({
    workspaces: [workspaceA, workspaceB],
    active: 0,
    next: [],
  });
  expect(await call("schedules", { query: { workspace: workspaceA } })).toEqual([a]);

  await call("deleteSchedule", inB);
  expect(await call("scheduleOverview", {})).toEqual({
    workspaces: [workspaceA],
    active: 0,
    next: [],
  });

  const unscheduled = (await call("loopies", { query: { workspace: workspaceB } })).filter(
    (row) => row.workspace === workspaceB && row.schedule === null,
  );

  expect(unscheduled.map((row) => row.slug)).toEqual([SLUG]);
  const recreated = await call("putSchedule", { ...inB, body: schedule });
  expect(recreated.workspace).toBe(workspaceB);
  expect(await call("schedules", { query: { workspace: workspaceA } })).toEqual([a]);
  await call("deleteSchedule", inB);

  for (let index = 0; index < 12; index++) {
    await Effect.runPromise(
      store.putSchedule({
        workspace: workspaceB,
        cron: b.cron,
        tz: b.tz,
        input: schedule.input,
        enabled: true,
        slug: `bounded-${index}`,
        nextFireAt: `2030-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      }),
    );
  }

  const bounded = await call("scheduleOverview", {});
  expect(bounded.active).toBe(12);
  expect(bounded.next.map((row) => row.slug)).toEqual(
    [...Array(10).keys()].map((index) => `bounded-${index}`),
  );
  expect(JSON.stringify(bounded)).not.toContain('"input"');
});
