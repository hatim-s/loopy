import { resolve } from "node:path";
import { migrateCatalog, rollbackCatalog } from "@loopy/runtime/local";
import { Effect } from "effect";
import { defineCommand } from "../command";
import { CliError } from "../errors";
import { printJson } from "../output";

const apply = {
  type: "boolean",
  description: "Write catalog changes. By default, report the changes only.",
} as const;

export const catalogMigrate = defineCommand({
  path: ["catalog", "migrate"],
  summary: "Upgrade saved global entries or import a legacy project catalog",
  options: {
    project: {
      type: "string",
      value: "directory",
      description: "Import registrations from this project's .loopy/loopies directory.",
    },
    apply,
  },
  positionals: [{ name: "slug", label: "Slug", arity: "optional", kind: "slug" }],
  run: (cli) =>
    Effect.gen(function* () {
      const project = cli.values.project;

      const report = yield* migrateCatalog({
        home: cli.home,
        project: project === undefined ? undefined : resolve(cli.cwd, project),
        slug: cli.args[0],
        mode: cli.values.apply ? "apply" : "preview",
      });

      printJson(report);

      if (report.entries.some(({ status }) => status === "blocked" || status === "conflict")) {
        return yield* new CliError({
          message:
            "Some entries could not be migrated. See the entry messages in the report, then retry by slug.",
        });
      }
    }),
});

export const catalogRollback = defineCommand({
  path: ["catalog", "rollback"],
  summary: "Restore a catalog entry from its migration backup",
  options: { apply },
  positionals: [{ name: "slug", label: "Slug", kind: "slug" }],
  run: (cli) =>
    rollbackCatalog(cli.home, cli.args[0], cli.values.apply ? "apply" : "preview").pipe(
      Effect.tap((result) => Effect.sync(() => printJson(result))),
      Effect.asVoid,
    ),
});
