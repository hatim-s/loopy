import { graphView, routes } from "@loopy/contract";
import { type Graph, recordFields } from "@loopy/core";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { compileFile } from "../compile";
import { printJson, report } from "../output";
import { stepNoticeLines } from "../step-notices";

const REVISION_PREFIX = 8;

/** The next steps after a save, for people; stdout keeps the saved view for scripts. */
function saveHints(graph: Graph, revision: string): string[] {
  const { name, input, meta } = graph;

  const flags =
    input === "schema"
      ? []
      : recordFields(input).flatMap(({ key, optional, kind }) =>
          optional ? [] : [`--${key} <${kind}>`],
        );

  const hints = [
    `Saved ${name} (revision ${revision.slice(0, REVISION_PREFIX)}). Run it with: ${["loopy run", name, ...flags, "--wait"].join(" ")}`,
  ];

  if (meta.mode === "full") {
    hints.push(
      `${name} uses mode "full", so its commands run with the daemon's full environment and filesystem access.`,
    );
  }

  if (meta.schedule !== null) {
    hints.push(
      `${name} declares a schedule (${meta.schedule.cron}), but it stays inactive until you run loopy schedule ${name} in the workspace where it should run.`,
    );
  }

  return hints;
}

export const save = defineCommand({
  path: ["save"],
  summary: "Compile and save a graph",
  options: {
    summary: { type: "boolean", description: "Print only the saved slug and revision." },
    replace: {
      type: "boolean",
      description: "Replace a saved loopy of the same name that came from another source.",
    },
  },
  positionals: [{ name: "file.ts", label: "TypeScript file" }],
  run: (cli) =>
    Effect.gen(function* () {
      const compiled = yield* compileFile(cli.cwd, cli.args[0]);

      const saved = yield* request(cli, routes.saveRevision, {
        params: { slug: compiled.graph.name },
        body: {
          graph: compiled.graph,
          revision: compiled.revision,
          sourceArtifact: compiled.sourceArtifact,
          bundles: compiled.bundles,
          source: { path: compiled.source, workspace: cli.cwd },
          replace: cli.values.replace,
        },
      });

      printJson(
        cli.values.summary ? { slug: compiled.graph.name, ...saved } : graphView(compiled.graph),
      );
      saveHints(compiled.graph, saved.revision).forEach(report);
      stepNoticeLines(compiled.notices).forEach(report);
    }),
});
