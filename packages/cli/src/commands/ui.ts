import { DEFAULT_PORT } from "@loopy/contract";
import { daemonUrl } from "@loopy/runtime/local";
import { Effect } from "effect";
import { discoverDaemon } from "../client";
import { defineCommand } from "../command";
import { CliError } from "../errors";
import { printLine } from "../output";
import { DAEMON_OPTIONS, PORT_OPTION, runForeground } from "./daemon";

export const ui = defineCommand({
  path: ["ui"],
  summary: "Print the dashboard URL, starting the daemon if needed",
  options: {
    port: {
      ...PORT_OPTION,
      description: `Port when ui starts the daemon. A running daemon must match. Default: ${DEFAULT_PORT}.`,
    },
    "lease-ms": DAEMON_OPTIONS["lease-ms"],
  },
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      const { port } = cli.values;
      const daemon = yield* discoverDaemon(cli);

      if (daemon && port !== undefined && port !== 0 && port !== daemon.port) {
        return yield* new CliError({
          message: `A daemon is already running on port ${daemon.port}. Omit --port or stop that daemon first.`,
        });
      }

      if (daemon) {
        printLine(daemonUrl(daemon));

        return;
      }

      yield* runForeground(
        {
          home: cli.home,
          cwd: cli.cwd,
          port: port ?? DEFAULT_PORT,
          concurrency: DAEMON_OPTIONS.concurrency.default,
          leaseMs: cli.values["lease-ms"],
        },
        printLine,
      );
    }),
});
