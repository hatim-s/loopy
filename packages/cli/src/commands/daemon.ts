import { DEFAULT_PORT } from "@loopy/contract";
import {
  installDaemon,
  readDaemonFile,
  runLocalDaemon,
  startServiceDaemon,
  stopDaemon,
  uninstallDaemon,
} from "@loopy/runtime/local";
import { DEFAULT_LEASE_MS } from "@loopy/runtime/store";
import { Cause, Deferred, Effect } from "effect";
import { autostartDaemon } from "../client";
import { defineCommand, type Options } from "../command";
import type { Context } from "../context";
import { cliVersion, versionRefusal } from "../daemon-version";
import { DASHBOARD_ASSETS, installedDaemonCommand } from "../entry";
import { CliError, cliIO, cliSync } from "../errors";
import { printJson, printLine, report } from "../output";

export function portOption(description: string): {
  readonly type: "integer";
  readonly value: "port";
  readonly min: 0;
  readonly max: 65535;
  readonly description: string;
};
export function portOption(
  description: string,
  defaultValue: number,
): {
  readonly type: "integer";
  readonly value: "port";
  readonly min: 0;
  readonly max: 65535;
  readonly default: number;
  readonly description: string;
};
export function portOption(description: string, defaultValue?: number) {
  const base = { type: "integer", value: "port", min: 0, max: 65535, description } as const;

  return defaultValue === undefined ? base : { ...base, default: defaultValue };
}

export const DAEMON_OPTIONS = {
  concurrency: {
    type: "integer",
    value: "n",
    min: 1,
    default: 4,
    description: "Runs executed at the same time.",
  },
  port: portOption("Dashboard and API port; 0 picks a free port.", DEFAULT_PORT),
  "lease-ms": {
    type: "integer",
    value: "ms",
    min: 1000,
    description: `Run ownership lease in milliseconds (store default ${DEFAULT_LEASE_MS}).`,
  },
} as const satisfies Options;

type ForegroundOptions = Context & {
  port: number;
  concurrency: number;
  leaseMs: number | undefined;
};

const TERMINATION_SIGNALS = ["SIGINT", "SIGTERM"] as const;

export const runForeground = Effect.fn(function* (
  options: ForegroundOptions,
  onStarted: (url: string) => void,
) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const terminated = yield* Deferred.make<void>();

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const terminate = () => Deferred.doneUnsafe(terminated, Effect.void);

          for (const signal of TERMINATION_SIGNALS) {
            process.once(signal, terminate);
          }

          return terminate;
        }),
        (terminate) =>
          Effect.sync(() => {
            for (const signal of TERMINATION_SIGNALS) {
              process.removeListener(signal, terminate);
            }
          }),
      );

      const version = yield* cliVersion;

      yield* Effect.raceFirst(
        runLocalDaemon(
          {
            ...options,
            version,
            assets: DASHBOARD_ASSETS,
            onError: (cause, run) =>
              report(`${run ? `Run ${run.id}: ` : ""}${Cause.pretty(cause)}`),
          },
          onStarted,
        ),
        Deferred.await(terminated),
      );
    }),
  );
});

export const daemonRun = defineCommand({
  path: ["daemon", "run"],
  summary: "Run the foreground daemon",
  options: DAEMON_OPTIONS,
  positionals: [],
  run: (cli) =>
    runForeground(
      {
        home: cli.home,
        cwd: cli.cwd,
        port: cli.values.port,
        concurrency: cli.values.concurrency,
        leaseMs: cli.values["lease-ms"],
      },
      (url) => {
        printLine(new URL(url).origin);
        printLine("Run loopy ui to open the dashboard.");
      },
    ),
});

export const daemonInstall = defineCommand({
  path: ["daemon", "install"],
  summary: "Install and start the user service",
  options: DAEMON_OPTIONS,
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      const command = yield* cliIO(() =>
        installedDaemonCommand({
          home: cli.home,
          port: cli.values.port,
          concurrency: cli.values.concurrency,
          leaseMs: cli.values["lease-ms"],
        }),
      );

      const { daemon, lingerUser } = yield* installDaemon({ home: cli.home, command });
      report(
        `Installed the daemon service. Its daemon is running as PID ${daemon.pid} on port ${daemon.port}. Use loopy daemon status to inspect it.`,
      );

      if (lingerUser !== undefined) {
        report(
          `systemd stops user services at logout. Run loginctl enable-linger ${lingerUser} so the daemon keeps running after logout and starts at boot.`,
        );
      }
    }),
});

export const daemonUninstall = defineCommand({
  path: ["daemon", "uninstall"],
  summary: "Remove the user service",
  options: {},
  positionals: [],
  run: () =>
    Effect.gen(function* () {
      yield* uninstallDaemon();
      report("Uninstalled the daemon service.");
    }),
});

export const daemonStatus = defineCommand({
  path: ["daemon", "status"],
  summary: "Show daemon.json PID, port, token and start time",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      const record = yield* cliSync(() => readDaemonFile(cli.home));
      printJson(record ?? { state: "stopped" });

      const refusal = record && versionRefusal(record, yield* cliVersion);

      if (refusal) {
        report(refusal);
      }
    }),
});

export const daemonStop = defineCommand({
  path: ["daemon", "stop"],
  summary: "Stop the daemon, interrupting steps still running after 30 s",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      const { pid, service } = yield* stopDaemon(cli.home, "loopy daemon stop");

      report(
        pid === undefined
          ? "No daemon is running for this home."
          : `Stopped the daemon (PID ${pid}). Interrupted steps are marked uncertain when the next daemon starts.`,
      );

      if (service) {
        report(
          "The installed service starts it again at your next login. Run loopy daemon restart to start it now.",
        );
      }
    }),
});

export const daemonRestart = defineCommand({
  path: ["daemon", "restart"],
  summary: "Stop the daemon and start one from this Loopy version",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      yield* stopDaemon(cli.home, "loopy daemon restart");

      const service = yield* startServiceDaemon(cli.home);
      const daemon = service ?? (yield* autostartDaemon({ home: cli.home, cwd: cli.cwd }));
      const version = yield* cliVersion;

      // The service starts the CLI it was installed from, which may be another installation.
      if (service !== undefined && service.version !== version) {
        return yield* new CliError({
          message: `Restarted the daemon service, but it runs Loopy ${service.version ?? "of an older version"} and this CLI is ${version}. Run loopy daemon install from this Loopy to point the service at it.`,
        });
      }

      report(
        `Restarted the daemon: Loopy ${daemon.version ?? "unknown"}, PID ${daemon.pid}, port ${daemon.port}.`,
      );
    }),
});
