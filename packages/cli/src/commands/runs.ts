import { PAGE_LIMIT, routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { printJson } from "../output";

export const runs = defineCommand({
  path: ["runs"],
  summary: "List runs as JSON",
  options: {
    summary: {
      type: "boolean",
      description: "Print run IDs, slugs, workspaces, statuses and update times.",
    },
    limit: {
      type: "integer",
      value: "count",
      description: "Maximum number of recent runs.",
      min: 1,
      max: PAGE_LIMIT,
    },
  },
  positionals: [{ name: "slug", label: "Slug", arity: "optional", kind: "slug" }],
  run: (cli) => {
    const query = { slug: cli.args[0], limit: cli.values.limit };

    return cli.values.summary
      ? Effect.map(request(cli, routes.recentRuns, { query }), printJson)
      : Effect.map(request(cli, routes.runs, { query }), ({ runs }) => printJson(runs));
  },
});
