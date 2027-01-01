import { expect, test } from "bun:test";
import type { ScheduleView } from "@loopy/contract";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../src/lib/keys";
import { toggleSchedule } from "../src/lib/mutations";
import { applyBatch } from "../src/lib/stream/apply";
import { applyScheduleView } from "../src/lib/stream/schedules";
import { event } from "./stream-fixtures";

const schedule: ScheduleView = {
  workspace: "/work",
  slug: "triage",
  cron: "*/5 * * * *",
  tz: "UTC",
  input: {},
  enabled: true,
  nextFireAt: "2026-10-17T10:05:00.000Z",
  version: 2,
  lastFireKey: null,
  failure: null,
};

const key = keys.schedules(schedule.workspace);

const other = { ...schedule, slug: "digest" };

const fired = { ...schedule, nextFireAt: "2026-10-17T10:10:00.000Z", lastFireKey: "fire-1" };

function saved(
  sequence: number,
  record: ScheduleView,
  kind: "saved" | "failed" | "fired" = "saved",
) {
  return event(sequence, { entity: "schedule", kind, runId: null, record });
}

test.each([
  { label: "a later edit", next: { ...schedule, version: 4, enabled: false } },
  { label: "an edit to another schedule", next: { ...other, version: 4 } },
  { label: "a same-version fire", next: { ...fired, enabled: false } },
])("a failed optimistic toggle preserves $label", async ({ next }) => {
  const client = new QueryClient();
  const reply = Promise.withResolvers<ScheduleView>();
  const started = Promise.withResolvers<void>();
  client.setQueryData(key, [schedule, other]);

  const request = toggleSchedule(
    client,
    { slug: schedule.slug, workspace: schedule.workspace, enabled: false },
    () => {
      started.resolve();

      return reply.promise;
    },
  );

  await started.promise;
  expect(client.getQueryData<ScheduleView[]>(key)?.[0]?.enabled).toBe(false);
  applyBatch(client, [saved(11, next, next.lastFireKey ? "fired" : "saved")]);
  reply.reject(new Error("POST failed."));

  await expect(request).rejects.toThrow("POST failed.");
  expect(client.getQueryData<ScheduleView[]>(key)).toEqual(
    next.slug === schedule.slug ? [next, other] : [schedule, next],
  );
});

test("an older save cannot undo a failure that disabled a schedule", () => {
  const client = new QueryClient();
  client.setQueryData(key, [schedule, other]);
  const failure = { error: "Loopy 'triage' is not saved.", retryAt: null };
  const disabled = { ...schedule, enabled: false, version: 3, failure };

  applyBatch(client, [saved(11, disabled, "failed"), saved(12, schedule)]);
  expect(client.getQueryData<ScheduleView[]>(key)).toEqual([disabled, other]);
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);
});

test("a retried failure keeps the version and slot yet still reaches the row", () => {
  const client = new QueryClient();
  client.setQueryData(key, [schedule]);

  for (const [index, retryAt] of [
    "2026-10-17T10:05:30.000Z",
    "2026-10-17T10:06:00.000Z",
  ].entries()) {
    const failure = { error: "Run limit reached.", retryAt };
    const next = { ...schedule, failure };
    applyBatch(client, [saved(11 + index, next, "failed")]);
    expect(client.getQueryData<ScheduleView[]>(key)).toEqual([next]);
  }
});

test("a later HTTP response cannot undo a same-version fire or change its identity", () => {
  const client = new QueryClient();
  client.setQueryData(key, [schedule]);
  applyBatch(client, [saved(11, fired, "fired")]);
  applyScheduleView(client, schedule);
  applyScheduleView(client, { ...fired, lastFireKey: "fire-2" });
  expect(client.getQueryData<ScheduleView[]>(key)).toEqual([fired]);

  const next = { ...fired, nextFireAt: "2026-10-17T10:15:00.000Z" };
  applyScheduleView(client, next);
  expect(client.getQueryData<ScheduleView[]>(key)).toEqual([next]);
});

test("a delete removes only the matching workspace's row without a refetch", () => {
  const client = new QueryClient();
  const elsewhere = { ...schedule, workspace: "/elsewhere" };
  client.setQueryData(key, [schedule, elsewhere]);
  applyBatch(client, [
    saved(11, elsewhere),
    event(12, {
      entity: "schedule",
      kind: "deleted",
      runId: null,
      record: { workspace: schedule.workspace, slug: schedule.slug },
    }),
  ]);
  expect(client.getQueryData<ScheduleView[]>(key)).toEqual([elsewhere]);
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);
});

test("an unseen save cannot skip a later delete in the same batch", () => {
  const client = new QueryClient();
  client.setQueryData(key, [schedule]);
  applyBatch(client, [
    saved(11, { ...schedule, slug: "unseen" }),
    event(12, {
      entity: "schedule",
      kind: "deleted",
      runId: null,
      record: { workspace: schedule.workspace, slug: schedule.slug },
    }),
  ]);

  expect(client.getQueryData<ScheduleView[]>(key)).toEqual([]);
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});
