import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { CliError } from "../errors";
import { graphInput, INPUT_FILE, INPUT_JSON, INPUT_SOURCE_HINT } from "../input";
import { printJson } from "../output";

export const run = defineCommand({
  path: ["run"],
  summary: "Queue a run with named, JSON or file input",
  options: {
    "input-json": INPUT_JSON,
    "input-file": INPUT_FILE,
  },
  positionals: [{ name: "slug", label: "Slug", kind: "slug" }],
  namedInput: true,
  run: (cli) =>
    Effect.gen(function* () {
      const [slug] = cli.args;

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

      printJson(
        yield* request(cli, routes.startRun, {
          params: { slug },
          body: { input: yield* graphInput(graph.input, cli), workspace: cli.cwd },
        }),
      );
    }),
});
