import { isTerminalRun, type RunView, routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "./client";
import type { Context } from "./context";
import { CliError } from "./errors";
import { followEvents } from "./events";

export function readRun(
  context: Context,
  id: string,
  view: "run" | "result" | "full",
  wait: boolean | undefined,
) {
  const params = { id };
  const payload = view === "full" ? "omit" : view === "result" ? "omit-input" : undefined;
  const summary = request(context, routes.runSummary, { params, query: { payload } });
  const read = view === "full" ? request(context, routes.run, { params }) : summary;

  if (!wait) {
    return read;
  }

  return Effect.gen(function* () {
    // Wait on the summary cursor. A full inspection only needs the final step history.
    const snapshot = yield* summary;

    if (isTerminalRun(snapshot.run.status)) {
      return view === "full" ? yield* read : snapshot;
    }

    yield* followEvents(
      context,
      { after: snapshot.cursor, epoch: snapshot.epoch, runId: id, watch: "status" },
      (events) =>
        events.some(
          (event) =>
            event.entity === "run" && event.runId === id && isTerminalRun(event.record.status),
        ),
    );

    // The final read includes uncertain attempts even after a successful rescue.
    const finished = yield* read;

    if (!isTerminalRun(finished.run.status)) {
      return yield* new CliError({
        message: "The terminal event disagrees with the run snapshot.",
      });
    }

    return finished;
  }).pipe(
    Effect.retry({
      times: 1,
      while: (error) => error._tag === "HttpError" && error.code === "stale_cursor",
    }),
    Effect.mapError(
      (cause) =>
        new CliError({
          message: `Lost track of run ${id}. ${cause.message} Use loopy inspect ${id} to check its status.`,
          cause,
        }),
    ),
  );
}

export const runOutput = Effect.fn(function* (
  context: Context,
  run: Extract<RunView, { status: "succeeded" }>,
) {
  if (run.truncatedFields?.output === undefined) {
    return run.output;
  }

  const { id } = run;

  const { output } = yield* request(context, routes.runOutput, { params: { id } }).pipe(
    Effect.mapError(
      (cause) =>
        new CliError({ message: `Could not read output for run ${id}. ${cause.message}`, cause }),
    ),
  );

  if (output === undefined) {
    return yield* new CliError({ message: `Run ${id} has no stored output.` });
  }

  return output;
});
