import { type PutScheduleBody, type SavedLoopy, scheduleView } from "@loopy/contract";
import { DEFAULT_TIME_ZONE, errorMessage, nextFire, validateTimeZone } from "@loopy/core";
import { Clock, Effect } from "effect";
import type { ServiceContext } from "./context";
import { requireDefinition } from "./definition";
import { ServiceError } from "./error";
import { validateDefinitionInput } from "./input";

export function makeScheduleOperations(context: ServiceContext) {
  const scheduleOverview = Effect.fn("schedules.scheduleOverview")(function* () {
    return yield* context.store.scheduleOverview();
  });

  const listSchedules = Effect.fn("schedules.listSchedules")(function* (callerWorkspace: string) {
    const workspace = yield* context.canonicalWorkspace(callerWorkspace);
    const schedules = yield* context.store.listSchedules();

    const failures = new Map(
      (yield* context.store.scheduleFailures(schedules.length))
        .filter((failure) => failure.workspace === workspace)
        .map(({ slug, error, retryAt }) => [slug, { error, retryAt }]),
    );

    return schedules
      .filter((schedule) => schedule.workspace === workspace)
      .map((schedule) => scheduleView(schedule, failures.get(schedule.slug) ?? null));
  });

  const putSchedule = Effect.fn("schedules.putSchedule")(function* (
    slug: string,
    body: PutScheduleBody,
    callerWorkspace: string,
  ) {
    const workspace = yield* context.canonicalWorkspace(callerWorkspace);
    const saved = yield* requireDefinition(yield* context.registry(workspace), slug);
    const declared = saved.graph.meta.schedule;
    const cron = body.cron ?? declared?.cron;

    if (cron === undefined) {
      return yield* Effect.fail(
        new ServiceError(
          "invalid_schedule",
          `No schedule for '${slug}'. Pass --cron or add schedule to loopy().`,
        ),
      );
    }

    const tz = body.tz ?? declared?.tz ?? DEFAULT_TIME_ZONE;
    yield* validateTimezone(tz);
    const nextFireAt = yield* scheduleNextFire(cron, tz);
    const input = yield* scheduleInput(saved, body);

    return scheduleView(
      yield* context.store.putSchedule({
        workspace,
        slug,
        cron,
        tz,
        input,
        enabled: body.enabled ?? true,
        definitionSource: saved.source,
        nextFireAt,
      }),
      null,
    );
  });

  const validateTimezone = Effect.fn("schedules.validateTimezone")(function* (tz: string) {
    try {
      validateTimeZone(tz);
    } catch (error) {
      return yield* Effect.fail(new ServiceError("invalid_timezone", errorMessage(error)));
    }
  });

  const scheduleNextFire = Effect.fn("schedules.scheduleNextFire")(function* (
    cron: string,
    tz: string,
  ) {
    const from = new Date(yield* Clock.currentTimeMillis);

    try {
      return nextFire(cron, from, tz).toISOString();
    } catch (error) {
      return yield* Effect.fail(new ServiceError("invalid_cron", errorMessage(error)));
    }
  });

  // A schedule's input is checked when it is saved, so the form can point at the input field.
  const scheduleInput = (saved: SavedLoopy, body: PutScheduleBody) =>
    validateDefinitionInput(saved, body.input === undefined ? {} : body.input).pipe(
      Effect.mapError((error) => new ServiceError("invalid_schedule_input", error.message)),
    );

  const requireSchedule = Effect.fn("schedules.requireSchedule")(function* (
    slug: string,
    callerWorkspace: string,
  ) {
    const workspace = yield* context.canonicalWorkspace(callerWorkspace);

    const schedule = (yield* context.store.listSchedules()).find(
      (entry) => entry.workspace === workspace && entry.slug === slug,
    );

    if (!schedule) {
      yield* requireDefinition(yield* context.registry(workspace), slug);

      return yield* Effect.fail(new ServiceError("not_found"));
    }

    return schedule;
  });

  const setScheduleEnabled = Effect.fn("schedules.setScheduleEnabled")(function* (
    slug: string,
    enabled: boolean,
    callerWorkspace: string,
  ) {
    const current = yield* requireSchedule(slug, callerWorkspace);

    if (enabled) {
      yield* requireDefinition(yield* context.registry(current.workspace), slug);
    }

    // Saving or toggling bumps the version, which retires any failure of the previous version.
    const schedule = yield* context.store.setScheduleEnabled({
      workspace: current.workspace,
      slug,
      enabled,
      nextFireAt: enabled ? yield* scheduleNextFire(current.cron, current.tz) : undefined,
    });

    return scheduleView(schedule, null);
  });

  const deleteSchedule = Effect.fn("schedules.deleteSchedule")(function* (
    slug: string,
    callerWorkspace: string,
  ) {
    const workspace = yield* context.canonicalWorkspace(callerWorkspace);

    if (
      !(yield* context.store.listSchedules()).some(
        (entry) => entry.workspace === workspace && entry.slug === slug,
      )
    ) {
      yield* requireDefinition(yield* context.registry(workspace), slug);
    }

    yield* context.store.deleteSchedule(workspace, slug);

    return { deleted: true as const };
  });

  return { scheduleOverview, listSchedules, putSchedule, setScheduleEnabled, deleteSchedule };
}

export type ScheduleOperations = ReturnType<typeof makeScheduleOperations>;
