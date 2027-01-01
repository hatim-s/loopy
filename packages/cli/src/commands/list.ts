import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { printJson } from "../output";

export const list = defineCommand({
  path: ["list"],
  summary: "List saved loopies",
  options: {
    summary: { type: "boolean", description: "Skip input schemas, schedules and run history." },
  },
  positionals: [],
  run: (cli) => {
    const route = cli.values.summary ? routes.catalog : routes.loopies;

    return Effect.map(request(cli, route, { query: { workspace: cli.cwd } }), printJson);
  },
});
