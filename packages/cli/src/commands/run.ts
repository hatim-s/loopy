import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { CliError } from "../errors";
import { graphInput, INPUT_FILE, INPUT_JSON, INPUT_SOURCE_HINT } from "../input";
import { printJson, report } from "../output";
import { runOutput, waitForRun } from "../run-result";

export const run = defineCommand({
  path: ["run"],
  summary: "Queue a run and optionally wait for its result",
  options: {
    "input-json": INPUT_JSON,
    "input-file": INPUT_FILE,
    wait: {
      type: "boolean",
      description:
        "Wait for completion and print the finished run. Exit nonzero if it fails or is cancelled.",
    },
    "output-only": {
      type: "boolean",
      description: "Print only the workflow output as JSON. Requires --wait.",
    },
  },
  positionals: [{ name: "slug", label: "Slug", kind: "slug" }],
  namedInput: true,
  run: (cli) =>
    Effect.gen(function* () {
      const [slug] = cli.args;
      const { wait, "output-only": outputOnly } = cli.values;

      if (outputOnly && !wait) {
        return yield* new CliError({ message: "Use --output-only with --wait." });
      }

      const sources =
        Number(cli.namedInput !== undefined) +
        Number(cli.values["input-json"] !== undefined) +
        Number(cli.values["input-file"] !== undefined);

      if (sources > 1) {
        return yield* new CliError({
          message: INPUT_SOURCE_HINT,
        });
      }

      const { graph } = yield* request(cli, routes.graph, {
        params: { slug },
        query: { workspace: cli.cwd },
      });

      const started = yield* request(cli, routes.startRun, {
        params: { slug },
        body: { input: yield* graphInput(graph.input, cli), workspace: cli.cwd },
      });

      if (!wait) {
        printJson(started);

        return;
      }

      const { run, hasUncertainExecutions } = yield* waitForRun(cli, started.id);

      if (run.status === "failed") {
        return yield* new CliError({ message: `Run ${run.id} failed. ${run.error}` });
      }

      if (run.status !== "succeeded") {
        return yield* new CliError({ message: `Run ${run.id} was cancelled.` });
      }

      if (hasUncertainExecutions) {
        report(
          `Run ${run.id} succeeded with an uncertain execution. Verify its effects before retrying.`,
        );
      }

      printJson(outputOnly ? yield* runOutput(cli, run) : run);
    }),
});
