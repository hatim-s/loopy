import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand, RUN_ID } from "../command";
import { printJson } from "../output";
import { runOutput, waitForRun } from "../run-result";

export const inspect = defineCommand({
  path: ["inspect"],
  summary: "Show the run snapshot, cursor and epoch",
  options: {
    wait: {
      type: "boolean",
      description: "Wait for the existing run to finish. Failed runs are returned as data.",
    },
    result: {
      type: "boolean",
      description: "Show only run identity, status, execution uncertainty and complete result.",
    },
  },
  positionals: [RUN_ID],
  run: (cli) =>
    Effect.gen(function* () {
      const [id] = cli.args;

      const snapshot = cli.values.wait
        ? yield* waitForRun(cli, id)
        : yield* request(cli, routes.run, { params: { id } });

      if (!cli.values.result) {
        printJson(snapshot);

        return;
      }

      const { run, hasUncertainExecutions } = snapshot;
      const { slug, workspace, revision, status } = run;
      printJson({
        run: {
          id: run.id,
          slug,
          workspace,
          revision,
          status,
          output: run.status === "succeeded" ? yield* runOutput(cli, run) : undefined,
          error: run.status === "failed" ? run.error : undefined,
        },
        hasUncertainExecutions,
      });
    }),
});
