import {
  errorMessage,
  type Graph,
  nextFire,
  type ScheduledWork,
  type Store,
  validateGraphInput,
} from "@loopy/core";
import { Cause, Clock, Data, Effect } from "effect";

export class ScheduleDefinitionError extends Data.TaggedError("ScheduleDefinitionError")<{
  cause: unknown;
}> {
  override get message() {
    return errorMessage(this.cause);
  }
}

export type ScheduleDefinition = { revision: string; graph: Graph } | { blocked: string };

const SCHEDULE_POLICY = {
  batch: 32,
  retryMs: 5000,
  errorChars: 1000,
  graceMs: 60_000,
} as const;

export type ScheduleFiringOptions = {
  store: Pick<Store, "dueSchedules" | "fireSchedule" | "skipSchedule" | "failSchedule">;
  definitionFor: (
    schedule: ScheduledWork,
  ) => Effect.Effect<ScheduleDefinition, ScheduleDefinitionError>;
  stopped: () => boolean;
  report: (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
};

const fireResolved = (
  options: ScheduleFiringOptions,
  schedule: ScheduledWork,
  definition: ScheduleDefinition,
  now: Date,
) =>
  Effect.gen(function* () {
    if ("blocked" in definition) {
      yield* options.store.failSchedule({ schedule, error: definition.blocked, retryAt: null });

      return false;
    }

    const { revision, graph } = definition;
    const input = validateGraphInput(graph, schedule.input);

    if (!input.ok) {
      yield* options.store.failSchedule({
        schedule,
        error: `Schedule disabled because the saved input no longer matches the current graph: ${input.error}`,
        retryAt: null,
      });

      return false;
    }

    return yield* options.store.fireSchedule({
      schedule,
      next: nextFire(schedule.cron, now, schedule.tz).toISOString(),
      run: {
        id: crypto.randomUUID(),
        slug: schedule.slug,
        revision,
        workspace: schedule.workspace,
        input: input.value,
        status: "queued",
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    });
  });

const fireOne = (options: ScheduleFiringOptions, schedule: ScheduledWork) =>
  Effect.gen(function* () {
    const slot = Date.parse(schedule.nextFireAt);
    const withinGrace = (now: number) => now >= slot && now - slot <= SCHEDULE_POLICY.graceMs;
    let now = yield* Clock.currentTimeMillis;

    if (withinGrace(now)) {
      const definition = yield* options.definitionFor(schedule);
      now = yield* Clock.currentTimeMillis;

      if (withinGrace(now)) {
        return yield* fireResolved(options, schedule, definition, new Date(now));
      }
    }

    if (now - slot > SCHEDULE_POLICY.graceMs) {
      const next = nextFire(schedule.cron, new Date(now), schedule.tz).toISOString();
      yield* options.store.skipSchedule({ schedule, next });
    }

    return false;
  });

const recordFailure = (
  options: ScheduleFiringOptions,
  schedule: ScheduledWork,
  cause: Cause.Cause<unknown>,
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    const recorded = yield* options.store.failSchedule({
      schedule,
      error: errorMessage(Cause.squash(cause)).slice(0, SCHEDULE_POLICY.errorChars),
      retryAt: new Date(now + SCHEDULE_POLICY.retryMs).toISOString(),
    });

    if (recorded) {
      yield* options.report(cause);
    }

    return false;
  });

/**
 * A due slot fires once as now, and the next slot follows the current time. A failed schedule
 * waits for a persisted retry deadline so later schedules still enter the batch.
 */
export const fireDueSchedules = (options: ScheduleFiringOptions, now: string) =>
  Effect.gen(function* () {
    let fired = 0;

    for (const schedule of yield* options.store.dueSchedules(now, SCHEDULE_POLICY.batch)) {
      if (options.stopped()) {
        break;
      }

      fired += Number(
        yield* fireOne(options, schedule).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : recordFailure(options, schedule, cause),
          ),
        ),
      );
    }

    return fired;
  });
