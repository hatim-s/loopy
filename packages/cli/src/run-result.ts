import { isTerminalRun, type RunView, routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "./client";
import type { Context } from "./context";
import { CliError } from "./errors";
import { followEvents } from "./events";

const waitFromSnapshot = Effect.fn(function* (context: Context, id: string) {
  const read = request(context, routes.run, { params: { id } });
  const snapshot = yield* read;

  if (isTerminalRun(snapshot.run.status)) {
    return snapshot;
  }

  // Replay closes the gap between the snapshot and the stream. Only the store can
  // confirm whether an earlier attempt was uncertain, even after a successful rescue.
  yield* followEvents(context, snapshot, (events) =>
    events.some(
      (event) => event.entity === "run" && event.runId === id && isTerminalRun(event.record.status),
    ),
  );

  const finished = yield* read;

  if (!isTerminalRun(finished.run.status)) {
    return yield* new CliError({ message: "The terminal event disagrees with the run snapshot." });
  }

  return finished;
});

export const waitForRun = (context: Context, id: string) =>
  waitFromSnapshot(context, id).pipe(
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

export const runOutput = Effect.fn(function* (
  context: Context,
  run: Extract<RunView, { status: "succeeded" }>,
) {
  if (run.truncatedFields?.output === undefined) {
    return run.output;
  }

  const { id } = run;

  const { output } = yield* request(context, routes.runPayload, { params: { id } }).pipe(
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
