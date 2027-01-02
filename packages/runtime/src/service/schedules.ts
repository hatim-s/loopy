import { type PutScheduleBody, type SavedLoopy, scheduleView } from "@loopy/contract";
import { DEFAULT_TIME_ZONE, errorMessage, nextFire, validateTimeZone } from "@loopy/core";
import { Clock, Effect } from "effect";
import type { ServiceContext } from "./context";
import { requireDefinition } from "./definition";
import { ServiceError } from "./error";
import { requireSecrets, validateDefinitionInput } from "./input";

export function makeScheduleOperations(context: ServiceContext) {
  const listSchedules = Effect.fn("schedules.listSchedules")(function* (
    callerWorkspace: string | undefined,
  ) {
    const workspace =
      callerWorkspace === undefined
        ? undefined
        : yield* context.canonicalWorkspace(callerWorkspace);

    return yield* context.scheduleViews(workspace);
  });

  const putSchedule = Effect.fn("schedules.putSchedule")(function* (
    slug: string,
    body: PutScheduleBody,
    callerWorkspace: string,
  ) {
    const saved = yield* requireDefinition(yield* context.registry(), slug);
    const workspace = yield* context.runWorkspace(callerWorkspace, saved.graph.meta.mode);
    yield* requireSecrets(context.secrets, saved);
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
    yield* Effect.try({
      try: () => validateTimeZone(tz),
      catch: (error) => new ServiceError("invalid_timezone", errorMessage(error)),
    });
    const from = new Date(yield* Clock.currentTimeMillis);

    const nextFireAt = yield* Effect.try({
      try: () => nextFire(cron, from, tz).toISOString(),
      catch: (error) => new ServiceError("invalid_cron", errorMessage(error)),
    });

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

    const found = yield* context.store.hasSchedule?.(workspace, slug) ??
      Effect.map(context.scheduleViews(workspace), (schedules) =>
        schedules.some((schedule) => schedule.slug === slug),
      );

    if (!found) {
      yield* requireDefinition(yield* context.registry(), slug);

      return yield* Effect.fail(new ServiceError("not_found"));
    }

    return workspace;
  });

  const setScheduleEnabled = Effect.fn("schedules.setScheduleEnabled")(function* (
    slug: string,
    enabled: boolean,
    callerWorkspace: string,
  ) {
    const workspace = yield* requireSchedule(slug, callerWorkspace);

    if (enabled) {
      yield* requireDefinition(yield* context.registry(), slug);
    }

    // Saving or toggling bumps the version, which retires any failure of the previous version.
    const schedule = yield* context.store.setScheduleEnabled({
      workspace,
      slug,
      enabled,
    });

    return scheduleView(schedule, null);
  });

  const deleteSchedule = Effect.fn("schedules.deleteSchedule")(function* (
    slug: string,
    callerWorkspace: string,
  ) {
    const workspace = yield* requireSchedule(slug, callerWorkspace);
    yield* context.store.deleteSchedule(workspace, slug);

    return { deleted: true as const };
  });

  return {
    scheduleOverview: () => context.store.scheduleOverview(),
    listSchedules,
    putSchedule,
    setScheduleEnabled,
    deleteSchedule,
  };
}
