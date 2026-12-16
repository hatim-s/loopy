import { routes } from "@loopy/contract";
import { daemonServiceFile } from "@loopy/runtime/local";
import { Effect } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { CliError, cliIO } from "../errors";
import { INPUT_JSON, jsonInput } from "../input";
import { printJson, report } from "../output";

/** An autostarted daemon ends with the session, so an active schedule needs the installed service. */
const reportDaemonService = Effect.fn(function* () {
  const file = daemonServiceFile();

  if (file === null) {
    report(
      "Schedules fire only while the daemon runs. Keep loopy daemon run going under a process supervisor.",
    );

    return;
  }

  if (!(yield* cliIO(() => Bun.file(file).exists()))) {
    report(
      "Schedules fire only while the daemon runs, and an autostarted daemon stops at logout or reboot. Run loopy daemon install to start it at login.",
    );
  }
});

export const schedules = defineCommand({
  path: ["schedules"],
  summary: "List schedules, next slots and failures for this workspace",
  options: {
    all: { type: "boolean", description: "Include schedules in every workspace." },
  },
  positionals: [],
  cwdPolicy: () => "allow-missing",
  run: (cli) =>
    Effect.gen(function* () {
      printJson(
        yield* request(cli, routes.schedules, {
          query: cli.values.all ? { scope: "all" } : { workspace: cli.cwd },
        }),
      );
    }),
});

export const schedule = defineCommand({
  path: ["schedule"],
  summary: "Set, toggle or remove a loopy's schedule",
  options: {
    cron: { type: "string", value: "expr", description: "Cron expression for the schedule." },
    tz: { type: "string", value: "zone", description: "IANA time zone for the cron expression." },
    "input-json": INPUT_JSON,
    enable: { type: "boolean", description: "Enable the saved schedule." },
    disable: { type: "boolean", description: "Disable the saved schedule." },
    off: { type: "boolean", description: "Remove the schedule." },
  },
  positionals: [{ name: "slug", label: "Slug", kind: "slug" }],
  cwdPolicy: (parsed) =>
    parsed.flags.has("off") || parsed.flags.has("disable") ? "allow-missing" : undefined,
  run: (cli) =>
    Effect.gen(function* () {
      const [slug] = cli.args;
      const { off, enable, disable, cron, tz } = cli.values;
      const actions = Number(off) + Number(enable) + Number(disable);

      if (
        actions > 1 ||
        (actions > 0 &&
          (cron !== undefined || tz !== undefined || cli.values["input-json"] !== undefined))
      ) {
        return yield* new CliError({
          message: "Choose one schedule action: --cron, --off, --enable, or --disable.",
        });
      }

      const target = { params: { slug }, query: { workspace: cli.cwd } };

      if (off) {
        printJson(yield* request(cli, routes.deleteSchedule, target));

        return;
      }

      if (enable || disable) {
        printJson(
          yield* request(cli, routes.setScheduleEnabled, { ...target, body: { enabled: enable } }),
        );

        if (enable) {
          yield* reportDaemonService();
        }

        return;
      }

      printJson(
        yield* request(cli, routes.putSchedule, {
          ...target,
          body: { cron, tz, input: yield* jsonInput(cli) },
        }),
      );
      yield* reportDaemonService();
    }),
});
