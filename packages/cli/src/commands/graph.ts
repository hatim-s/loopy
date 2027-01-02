import { resolve, sep } from "node:path";
import { type GraphView, graphView, routes } from "@loopy/contract";
import { arms } from "@loopy/core";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { compileFile } from "../compile";
import { CliError, cliIO } from "../errors";
import { printJson, printLine, report } from "../output";
import { stepNoticeLines } from "../step-notices";

function text(graph: GraphView) {
  const nodes = new Map(
    graph.nodes.map(({ id, scope }) => [id, { scope, outgoing: new Array<string>() }]),
  );

  for (const { from, kind, to } of graph.edges) {
    nodes.get(from)?.outgoing.push(`${kind} -> ${to}`);
  }

  return graph.nodes
    .map((node) => {
      let depth = 0;

      for (let scope = node.scope; scope !== null; scope = nodes.get(scope)?.scope ?? null) {
        depth++;
      }

      const edges = [
        ...(nodes.get(node.id)?.outgoing ?? []),
        ...arms(node).map(([name, entry]) => `arm ${name} -> ${entry}`),
      ].join(", ");

      return `${"  ".repeat(depth)}${node.id} ${node.kind}${edges ? ` [${edges}]` : ""}`;
    })
    .join("\n");
}

/** A target that looks like a file must not fall back to a slug lookup, which would start the daemon. */
function looksLikePath(target: string) {
  return /\.(ts|tsx|js)$/.test(target) || target.includes("/") || target.includes(sep);
}

export const graph = defineCommand({
  path: ["graph"],
  summary: "Print a saved graph by name, or compile a file and print its graph",
  options: {
    format: {
      type: "choice",
      choices: ["json", "text"],
      default: "json",
      description: "Output format.",
    },
  },
  positionals: [{ name: "name|file", label: "Name or file", kind: "target" }],
  run: (cli) =>
    Effect.gen(function* () {
      const [target] = cli.args;
      let view: GraphView;
      let notices: string[] = [];

      const file = resolve(cli.cwd, target);

      if (yield* cliIO(() => Bun.file(file).exists())) {
        const compiled = yield* compileFile(cli.cwd, target);
        view = graphView(compiled.graph);
        notices = stepNoticeLines(compiled.notices);
      } else if (looksLikePath(target)) {
        return yield* new CliError({
          message: `File not found: ${file}. Check the path, or pass a saved loopy's name.`,
        });
      } else {
        ({ graph: view } = yield* request(cli, routes.graph, {
          params: { slug: target },
          query: { workspace: cli.cwd },
        }));
      }

      if (cli.values.format === "text") {
        printLine(text(view));
      } else {
        printJson(view);
      }

      notices.forEach(report);
    }),
});
