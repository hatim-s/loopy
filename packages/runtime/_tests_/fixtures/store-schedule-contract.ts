import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import type { DashboardReader } from "@loopy/contract";
import type { Schedule } from "@loopy/core";
import { Effect } from "effect";
import { newRun } from "../../../core/_tests_/fixtures/run";
import type { StoreFactory } from "./store-contract";

const run = Effect.runPromise;

const at = newRun().createdAt;

const next = "2026-10-16T00:01:00.000Z";

const allRuns = (store: DashboardReader) => run(store.queryRuns({ limit: 200, now: at }));

const SCHEDULE: Schedule = {
  version: 1,
  workspace: "/workspace",
  slug: "test",
  cron: "* * * * *",
  tz: "UTC",
  input: { value: 42 },
  enabled: true,
  nextFireAt: at,
};

export function storeScheduleContract(makeStore: StoreFactory): void {
  test("schedules upsert by slug, isolate records, and delete idempotently", async () => {
    const store = await makeStore();
    const schedule = structuredClone(SCHEDULE);
    await run(store.putSchedule(schedule));
    schedule.input = "changed";
    const listed = await run(store.listSchedules());
    expect(listed).toEqual([SCHEDULE]);
    const [first] = listed;
    assert.ok(first);
    first.enabled = false;
    first.input = "changed again";

    expect(await run(store.listSchedules())).toEqual([SCHEDULE]);
    const replacement = { ...SCHEDULE, version: 2, enabled: false, lastFireKey: "old" };
    await run(store.putSchedule(replacement));
    await run(store.putSchedule({ ...SCHEDULE, slug: "other" }));
    expect(await run(store.listSchedules())).toEqual([replacement, { ...SCHEDULE, slug: "other" }]);
    await run(store.deleteSchedule(SCHEDULE.workspace, "test"));
    await run(store.deleteSchedule(SCHEDULE.workspace, "test"));
    expect(await run(store.listSchedules())).toEqual([{ ...SCHEDULE, slug: "other" }]);
  });

  test("competing schedule fires create exactly one run and advance the schedule atomically", async () => {
    const store = await makeStore();
    await run(store.putSchedule(SCHEDULE));
    const candidate = newRun();
    const fire = { schedule: SCHEDULE, next, run: candidate };
    expect(
      await Promise.all([
        run(store.fireSchedule(fire)),
        run(store.fireSchedule({ ...fire, run: { ...candidate, id: "duplicate" } })),
      ]),
    ).toEqual([true, false]);
    expect(await allRuns(store)).toEqual([candidate]);
    candidate.input = "changed";
    expect((await run(store.getRun("run")))?.input).toEqual(SCHEDULE.input);
    expect(await run(store.listSchedules())).toEqual([
      { ...SCHEDULE, lastFireKey: `test@${SCHEDULE.nextFireAt}`, nextFireAt: next },
    ]);
    expect(
      await run(
        store.fireSchedule({
          schedule: { ...SCHEDULE, nextFireAt: next },
          next: "2026-10-16T00:02:00.000Z",
          run: { ...newRun(), id: "next" },
        }),
      ),
    ).toBe(true);
    expect(await allRuns(store)).toHaveLength(2);
  });

  test("a last-fired slot made due again advances without another run", async () => {
    const store = await makeStore();
    const original = await run(store.putSchedule(SCHEDULE));
    expect(await run(store.fireSchedule({ schedule: original, next, run: newRun() }))).toBe(true);

    const repeated = await run(store.setScheduleEnabled(original));

    expect(
      await run(
        store.fireSchedule({ schedule: repeated, next, run: { ...newRun(), id: "duplicate" } }),
      ),
    ).toBe(false);
    expect(await allRuns(store)).toEqual([newRun()]);
    expect(await run(store.listSchedules())).toEqual([{ ...repeated, nextFireAt: next }]);
  });

  test("a failed schedule fire leaves both schedule and runs unchanged", async () => {
    const store = await makeStore();
    await run(store.createRun(newRun()));
    await run(store.putSchedule(SCHEDULE));
    await expect(
      run(store.fireSchedule({ schedule: SCHEDULE, next: at, run: newRun() })),
    ).rejects.toThrow("Run 'run' already exists. Use a new run ID.");
    expect(await run(store.listSchedules())).toEqual([SCHEDULE]);
    expect(await allRuns(store)).toEqual([newRun()]);
    await run(store.deleteSchedule(SCHEDULE.workspace, "test"));
    await expect(
      run(
        store.fireSchedule({
          schedule: SCHEDULE,
          next: at,
          run: { ...newRun(), id: "missing" },
        }),
      ),
    ).rejects.toThrow("Schedule 'test' does not exist. Save the schedule before advancing it.");
    expect(await run(store.getRun("missing"))).toBeUndefined();
  });

  test("replacing a schedule rejects a stale fire without events or a run", async () => {
    const store = await makeStore();
    const original = await run(store.putSchedule(SCHEDULE));
    const nextFireAt = "2026-10-16T01:00:00.000Z";

    const replacement = await run(
      store.putSchedule({ ...original, cron: "0 * * * *", nextFireAt }),
    );

    expect(replacement.version).toBe(original.version + 1);
    const before = await run(store.events(0, 100));
    expect(
      await run(store.fireSchedule({ schedule: original, next: nextFireAt, run: newRun() })),
    ).toBe(false);
    expect(await allRuns(store)).toEqual([]);
    expect(await run(store.listSchedules())).toEqual([replacement]);
    expect(await run(store.events(0, 100))).toEqual(before);
  });

  test("deleting and recreating a schedule rejects work from its previous version", async () => {
    const store = await makeStore();
    const original = await run(store.putSchedule(SCHEDULE));
    await run(store.deleteSchedule(original.workspace, original.slug));
    const replacement = await run(store.putSchedule({ ...SCHEDULE, input: "new" }));
    expect(replacement.version).toBeGreaterThan(original.version);
    expect(replacement.nextFireAt).toBe(original.nextFireAt);

    expect(await run(store.fireSchedule({ schedule: original, next, run: newRun() }))).toBe(false);
    expect(await allRuns(store)).toEqual([]);
    expect(await run(store.listSchedules())).toEqual([replacement]);
  });

  test("a stale failure cannot delay or disable the next slot after a fire", async () => {
    const store = await makeStore();
    const original = await run(store.putSchedule(SCHEDULE));
    expect(await run(store.fireSchedule({ schedule: original, next, run: newRun() }))).toBe(true);
    const before = await run(store.events(0, 100));

    for (const retryAt of [null, "2026-10-16T00:01:05.000Z"]) {
      expect(await run(store.failSchedule({ schedule: original, error: "stale", retryAt }))).toBe(
        false,
      );
    }

    expect(await run(store.nextScheduleAt())).toBe(next);
    expect(await run(store.scheduleFailures(10))).toEqual([]);
    expect(await run(store.events(0, 100))).toEqual(before);
  });

  test("a failed schedule waits for its retry deadline and a disabled one keeps its error until saved", async () => {
    const store = await makeStore();
    const original = await run(store.putSchedule(SCHEDULE));
    const retryAt = "2026-10-16T00:00:05.000Z";
    const failure = { workspace: SCHEDULE.workspace, slug: "test", error: "boom" };

    expect(
      await run(
        store.failSchedule({ schedule: { ...original, version: 0 }, error: "boom", retryAt }),
      ),
    ).toBe(false);
    const saved = await run(store.events(0, 100));
    expect(await run(store.failSchedule({ schedule: original, error: "boom", retryAt }))).toBe(
      true,
    );
    expect((await run(store.events(0, 100))).slice(saved.length)).toMatchObject([
      {
        entity: "schedule",
        kind: "failed",
        record: { ...original, failure: { error: "boom", retryAt } },
      },
    ]);
    expect(await run(store.dueSchedules(at, 10))).toEqual([]);
    expect(await run(store.dueSchedules(retryAt, 10))).toEqual([original]);
    expect(await run(store.nextScheduleAt())).toBe(retryAt);
    expect(await run(store.scheduleFailures(10))).toEqual([{ ...failure, retryAt }]);

    const before = await run(store.events(0, 100));
    expect(
      await run(store.failSchedule({ schedule: original, error: "boom", retryAt: null })),
    ).toBe(true);
    const disabled = { ...original, enabled: false, version: original.version + 1 };
    expect(await run(store.listSchedules())).toEqual([disabled]);
    expect((await run(store.events(0, 100))).slice(before.length)).toMatchObject([
      {
        entity: "schedule",
        kind: "failed",
        record: { ...disabled, failure: { error: "boom", retryAt: null } },
      },
    ]);
    expect(await run(store.scheduleFailures(10))).toEqual([{ ...failure, retryAt: null }]);
    expect(await run(store.nextScheduleAt())).toBeUndefined();

    await run(store.putSchedule(SCHEDULE));
    expect(await run(store.scheduleFailures(10))).toEqual([]);
  });

  test("toggles preserve a concurrent PUT and fire while rejecting pre-toggle snapshots", async () => {
    const store = await makeStore();
    const original = await run(store.putSchedule(SCHEDULE));

    const replacement = await run(
      store.putSchedule({ ...original, cron: "0 * * * *", input: "new" }),
    );

    const nextFireAt = "2026-10-16T01:00:00.000Z";
    const fire = { schedule: replacement, next: nextFireAt, run: newRun() };
    expect(await run(store.fireSchedule(fire))).toBe(true);

    const disabled = await run(
      store.setScheduleEnabled({
        ...original,
        enabled: false,
        nextFireAt: undefined,
      }),
    );

    const fired = { ...replacement, nextFireAt, lastFireKey: `test@${replacement.nextFireAt}` };
    expect(disabled).toEqual({ ...fired, enabled: false, version: 3 });
    const before = await run(store.events(0, 100));
    expect(await run(store.fireSchedule(fire))).toBe(false);
    expect(await run(store.fireSchedule({ ...fire, schedule: { ...disabled, nextFireAt } }))).toBe(
      false,
    );
    expect(await allRuns(store)).toHaveLength(1);
    expect(await run(store.events(0, 100))).toEqual(before);

    const enabled = await run(store.setScheduleEnabled({ ...disabled, enabled: true, nextFireAt }));

    expect(enabled).toEqual({ ...disabled, enabled: true, version: 4 });
  });
}
