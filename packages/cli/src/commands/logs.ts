import { isTerminalRun, PAGE_LIMIT, routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand, RUN_ID } from "../command";
import type { Context } from "../context";
import { followEvents } from "../events";
import { printJson, printNdjson } from "../output";

const drainLogs = Effect.fn(function* (
  context: Context,
  id: string,
  print: typeof printJson,
  after: number,
  tail?: number,
) {
  let cursor = after;

  while (true) {
    const logs = yield* request(context, routes.logs, {
      params: { id },
      query: { after: cursor, limit: tail ?? PAGE_LIMIT, order: tail ? "desc" : undefined },
    });

    for (const log of tail ? logs.reverse() : logs) {
      print(log);
      cursor = log.seq;
    }

    if (tail || logs.length < PAGE_LIMIT) {
      return cursor;
    }
  }
});

function followLogs(context: Context, id: string, after: number, initialTail?: number) {
  let printed = after;
  let tail = initialTail;

  return Effect.gen(function* () {
    // The summary cursor replays any logs committed while we drain the stored pages.
    const { run, cursor, epoch } = yield* request(context, routes.runSummary, {
      params: { id },
      query: { payload: "omit" },
    });

    printed = yield* drainLogs(context, id, printNdjson, printed, tail);
    // On a cursor reset, catch up from the last printed record without skipping a burst.
    tail = undefined;

    if (isTerminalRun(run.status)) {
      return;
    }

    yield* followEvents(context, { after: cursor, epoch, runId: id, watch: "logs" }, (events) => {
      let finished = false;

      for (const event of events) {
        if (event.runId !== id) {
          continue;
        }

        if (event.entity === "log" && event.record.seq > printed) {
          printNdjson(event.record);
          printed = event.record.seq;
        }

        finished ||= event.entity === "run" && isTerminalRun(event.record.status);
      }

      return finished;
    });
  }).pipe(
    Effect.retry({
      times: 1,
      while: (error) => error._tag === "HttpError" && error.code === "stale_cursor",
    }),
  );
}

export const logs = defineCommand({
  path: ["logs"],
  summary: "Print logs as JSON",
  options: {
    after: {
      type: "integer",
      value: "seq",
      description: "Resume after this run's last printed log sequence.",
      min: 0,
      default: 0,
    },
    tail: {
      type: "integer",
      value: "count",
      description: "Start with the most recent matching records, oldest first.",
      min: 1,
      max: PAGE_LIMIT,
    },
    follow: {
      type: "boolean",
      description: "Keep printing until the run finishes, one NDJSON line per log.",
    },
  },
  positionals: [RUN_ID],
  run: (cli) => {
    const { after, tail, follow } = cli.values;

    return follow
      ? followLogs(cli, cli.args[0], after, tail)
      : drainLogs(cli, cli.args[0], printJson, after, tail).pipe(Effect.asVoid);
  },
});
