import { closeSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { errorMessage } from "@loopy/core";
import { Effect } from "effect";
import { readDaemonFile } from "./file";
import {
  awaitDiscoveredDaemon,
  awaitPublishedOrFree,
  awaitRelease,
  stopDiscoveredDaemon,
} from "./handover";
import { DaemonControlError, daemonOperations } from "./install-files";
import { openDaemonLog } from "./log";
import { launchdManager, type ServiceManager, type ServiceSpec, systemdManager } from "./managers";

type InstallOptions = {
  home: string;
  /** The complete service argv; the first entry is the absolute executable. */
  command: readonly [string, ...string[]];
};

function platformManager(): ServiceManager | undefined {
  const userHome = homedir();
  const uid = process.getuid?.();

  if (process.platform === "linux") {
    return systemdManager({ userHome, operations: daemonOperations });
  }

  if (process.platform === "darwin" && uid !== undefined) {
    return launchdManager({ userHome, uid, operations: daemonOperations });
  }

  return undefined;
}

const serviceManager = Effect.suspend(() => {
  const manager = platformManager();

  if (manager !== undefined) {
    return Effect.succeed(manager);
  }

  return Effect.fail(
    new DaemonControlError({
      message: "Daemon services require macOS or Linux. Run loopy daemon run under a supervisor.",
    }),
  );
});

/** The service definition's values, refused before anything is written when a manager could misread them. */
export const serviceSpec = Effect.fn(function* (options: InstallOptions, path: string) {
  if (!isAbsolute(options.home) || !isAbsolute(options.command[0])) {
    return yield* Effect.fail(
      new DaemonControlError({
        message:
          "Daemon paths must be absolute. Resolve the home and executable before installing.",
      }),
    );
  }

  if ([options.home, ...options.command, path].some((value) => /[\0\r\n]/.test(value))) {
    return yield* Effect.fail(
      new DaemonControlError({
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
      new DaemonControlError({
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
    // A service already running this home is stopped through its manager, so it cannot restart
    // the old daemon between this stop and the new install.
    yield* stopDaemon(options.home, "loopy daemon install");
    yield* manager.install(spec);
    const daemon = yield* awaitDiscoveredDaemon(options.home);

    return { daemon, lingerUser: yield* lingerDisabled };
  });
}

export function uninstallDaemon() {
  return Effect.flatMap(serviceManager, (manager) => manager.uninstall);
}

/** The service manager whose installed service runs this home's daemon, if any. */
const serviceFor = (home: string) =>
  Effect.gen(function* () {
    const manager = platformManager();

    return manager !== undefined && (yield* manager.installedFor(home)) ? manager : undefined;
  });

/**
 * Stops this home's daemon and waits until it releases the home. An installed service is stopped
 * through its manager first, which would otherwise start it again at once. Any other daemon, such
 * as one a CLI command autostarted, is signalled. Returns the stopped PID and whether a service
 * runs this home.
 */
export const stopDaemon = (home: string, retry: string) =>
  Effect.gen(function* () {
    const service = yield* serviceFor(home);

    const running = yield* Effect.try({
      try: () => readDaemonFile(home),
      catch: (cause) =>
        new DaemonControlError({
          message: `Cannot read daemon discovery: ${errorMessage(cause)} Inspect ${home}/daemon.json and retry.`,
          cause,
        }),
    });

    if (service !== undefined) {
      yield* service.stop;
    }

    let signalled = yield* stopDiscoveredDaemon(home, { retry });

    // A daemon can hold the lock before it publishes. Stop it once it does, or once it exits.
    if (signalled === undefined && (yield* awaitPublishedOrFree(home, { retry })) !== undefined) {
      signalled = yield* stopDiscoveredDaemon(home, { retry });
    }

    const stopped = [running?.pid, signalled].filter((pid) => pid !== undefined);

    // Also covers a daemon that withdrew discovery before this call and is still draining.
    yield* awaitRelease(home, { retry, stopped });

    return { pid: signalled ?? running?.pid, service: service !== undefined };
  });

/** Starts the installed service for this home and waits for its daemon to publish discovery. */
export const startServiceDaemon = (home: string) =>
  Effect.gen(function* () {
    const service = yield* serviceFor(home);

    if (service === undefined) {
      return undefined;
    }

    yield* service.start;

    return yield* awaitDiscoveredDaemon(home);
  });
