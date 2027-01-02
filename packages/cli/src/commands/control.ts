import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand, RUN_ID } from "../command";
import { CliError } from "../errors";
import { printJson, report } from "../output";
import { readRun } from "../run-result";

function control(action: "stop" | "resume", summary: string) {
  const route = action === "stop" ? routes.pauseRun : routes.resumeRun;

  return defineCommand({
    path: [action],
    summary,
    options: {},
    positionals: [RUN_ID],
    run: (cli) => Effect.map(request(cli, route, { params: { id: cli.args[0] } }), printJson),
  });
}

export const stop = control("stop", "Pause a run after its admitted work finishes");

export const resume = control("resume", "Continue a paused, suspended, queued or abandoned run");

export const cancel = defineCommand({
  path: ["cancel"],
  summary: "Cancel a run, stopping its running steps",
  options: {
    wait: {
      type: "boolean",
      description:
        "Wait until the run ends. Exits nonzero unless it ends cancelled, for example when a running step finishes first.",
    },
  },
  positionals: [RUN_ID],
  run: (cli) =>
    Effect.gen(function* () {
      const [id] = cli.args;
      const requested = yield* request(cli, routes.cancelRun, { params: { id } });

      if (!cli.values.wait) {
        printJson(requested);

        if (requested.status === "cancelling") {
          report(
            `Cancelling run ${id}. Running steps get SIGTERM, then SIGKILL after 5 s, and finally cleanup runs before the run ends. Use loopy cancel ${id} --wait or loopy inspect ${id} --wait to follow it.`,
          );
        }

        return;
      }

      const { run, hasUncertainExecutions } = yield* readRun(cli, id, "run", true);
      printJson({ run, hasUncertainExecutions });

      if (run.status !== "cancelled") {
        return yield* new CliError({
          message: `Run ${id} ended ${run.status} instead of cancelled. Its steps finished before they could be stopped.`,
        });
      }

      if (hasUncertainExecutions) {
        report(
          `A step of run ${id} was stopped while running and may have had side effects. Check the workspace before running it again.`,
        );
      }
    }),
});
