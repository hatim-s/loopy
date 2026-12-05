import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { compileFile } from "../compile";
import { printJson } from "../output";

export const save = defineCommand({
  path: ["save"],
  summary: "Compile and save a graph",
  options: {
    replace: {
      type: "boolean",
      description: "Replace a saved loopy of the same name that came from another source.",
    },
  },
  positionals: [{ name: "file.ts", label: "TypeScript file" }],
  run: (cli) =>
    Effect.gen(function* () {
      const compiled = yield* compileFile(cli.cwd, cli.args[0]);

      printJson(
        yield* request(cli, routes.putLoopy, {
          params: { slug: compiled.graph.name },
          body: {
            graph: compiled.graph,
            revision: compiled.revision,
            sourceArtifact: compiled.sourceArtifact,
            bundles: compiled.bundles,
            source: { path: compiled.source, workspace: cli.cwd },
            replace: cli.values.replace,
          },
        }),
      );
    }),
});
