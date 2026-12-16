import { closeSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { errorMessage } from "@loopy/core";
import { Effect } from "effect";
import { awaitDiscoveredDaemon, stopDiscoveredDaemon } from "./handover";
import { DaemonInstallError, daemonOperations } from "./install-files";
import { openDaemonLog } from "./log";
import { launchdManager, type ServiceSpec, systemdManager } from "./managers";

type InstallOptions = {
  home: string;
  /** The complete service argv; the first entry is the absolute executable. */
  command: readonly [string, ...string[]];
};

const serviceManager = Effect.suspend(() => {
  const userHome = homedir();
  const uid = process.getuid?.();

  if (process.platform === "linux") {
    return Effect.succeed(systemdManager({ userHome, operations: daemonOperations }));
  }

  if (process.platform === "darwin" && uid !== undefined) {
    return Effect.succeed(launchdManager({ userHome, uid, operations: daemonOperations }));
  }

  return Effect.fail(
    new DaemonInstallError({
      message: "Daemon services require macOS or Linux. Run loopy daemon run under a supervisor.",
    }),
  );
});

/** The service definition's values, refused before anything is written when a manager could misread them. */
export const serviceSpec = Effect.fn(function* (options: InstallOptions, path: string) {
  if (!isAbsolute(options.home) || !isAbsolute(options.command[0])) {
    return yield* Effect.fail(
      new DaemonInstallError({
        message:
          "Daemon paths must be absolute. Resolve the home and executable before installing.",
      }),
    );
  }

  if ([options.home, ...options.command, path].some((value) => /[\0\r\n]/.test(value))) {
    return yield* Effect.fail(
      new DaemonInstallError({
        message:
          "Service values cannot contain NUL or line breaks. Use paths and arguments without these characters.",
      }),
    );
  }

  const spec: ServiceSpec = { home: options.home, command: options.command, path };

  return spec;
});

// Without lingering, systemd stops user services at logout and starts them only at login.
const lingerDisabled = Effect.suspend(() => {
  if (process.platform !== "linux") {
    return Effect.succeed(undefined);
  }

  const user = userInfo().username;

  return daemonOperations.exec(["loginctl", "show-user", user, "--property=Linger"]).pipe(
    Effect.map((result) =>
      result.code === 0 && result.stdout.trim() === "Linger=no" ? user : undefined,
    ),
    // A host without loginctl has no logind sessions to outlive.
    Effect.orElseSucceed(() => undefined),
  );
});

const createLog = (home: string) =>
  Effect.try({
    try: () => closeSync(openDaemonLog(home)),
    catch: (cause) =>
      new DaemonInstallError({
        message: `Cannot create the daemon log: ${errorMessage(cause)} Check permissions on ${home}/logs and retry.`,
        cause,
      }),
  });

/**
 * Installs and starts the service, then waits until its daemon publishes discovery.
 * `lingerUser` names the Linux user whose services stop at logout, when lingering is off.
 */
export function installDaemon(options: InstallOptions) {
  return Effect.gen(function* () {
    const manager = yield* serviceManager;
    const spec = yield* serviceSpec(options, process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin");
    // The service manager creates the log itself with a permissive mode.
    yield* createLog(options.home);
    yield* stopDiscoveredDaemon(options.home);
    yield* manager.install(spec);
    const daemon = yield* awaitDiscoveredDaemon(options.home);

    return { daemon, lingerUser: yield* lingerDisabled };
  });
}

export function uninstallDaemon() {
  return Effect.flatMap(serviceManager, (manager) => manager.uninstall);
}
