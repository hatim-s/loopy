import { isTerminalRun, PAGE_LIMIT, routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand, RUN_ID } from "../command";
import type { Context } from "../context";
import { followEvents } from "../events";
import { printJson, printNdjson } from "../output";

function drainLogs(context: Context, id: string, follow: boolean, after = 0) {
  return Effect.gen(function* () {
    let cursor = after;

    while (true) {
      const logs = yield* request(context, routes.logs, {
        params: { id },
        query: { after: cursor, limit: PAGE_LIMIT },
      });

      for (const log of logs) {
        if (follow) {
          printNdjson(log);
        } else {
          printJson(log);
        }

        cursor = log.seq;
      }

      if (logs.length < PAGE_LIMIT) {
        return cursor;
      }
    }
  });
}

export const logs = defineCommand({
  path: ["logs"],
  summary: "Print logs as JSON",
  options: {
    follow: {
      type: "boolean",
      description: "Keep printing until the run finishes, one NDJSON line per log.",
    },
  },
  positionals: [RUN_ID],
  run: (cli) =>
    Effect.gen(function* () {
      const [id] = cli.args;

      if (!cli.values.follow) {
        yield* drainLogs(cli, id, false);

        return;
      }

      let printed = 0;

      const follow = Effect.gen(function* () {
        // Take a cursor first so the stream replays commits made during the reads below.
        const from = yield* request(cli, routes.cursor, {});
        const snapshot = yield* request(cli, routes.run, { params: { id } });
        printed = yield* drainLogs(cli, id, true, printed);

        if (isTerminalRun(snapshot.run.status)) {
          return;
        }

        yield* followEvents(cli, from, (events) => {
          let finished = false;

          for (const event of events.filter((candidate) => candidate.runId === id)) {
            if (event.entity === "log" && event.record.seq > printed) {
              printNdjson(event.record);
              printed = event.record.seq;
            }

            finished ||= event.entity === "run" && isTerminalRun(event.record.status);
          }

          return finished;
        });
      });

      yield* follow.pipe(
        Effect.retry({
          times: 1,
          while: (error) => error._tag === "HttpError" && error.code === "stale_cursor",
        }),
      );
    }),
});
