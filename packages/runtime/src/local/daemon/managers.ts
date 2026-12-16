import { join } from "node:path";
import { Effect } from "effect";
import {
  checkedExec,
  DaemonControlError,
  type DaemonOperations,
  SERVICE_CONTROL_TIMEOUT_MS,
} from "./install-files";
import { daemonLogPath } from "./log";

export type ServiceSpec = { home: string; command: readonly [string, ...string[]]; path: string };

export type ServiceManager = {
  install: (spec: ServiceSpec) => Effect.Effect<void, DaemonControlError>;
  uninstall: Effect.Effect<void, DaemonControlError>;
  /** Whether the installed service runs the daemon for this home. */
  installedFor: (home: string) => Effect.Effect<boolean, DaemonControlError>;
  /** Stops the service's daemon without removing the service. */
  stop: Effect.Effect<void, DaemonControlError>;
  start: Effect.Effect<void, DaemonControlError>;
};

/**
 * Above the daemon's bounded stop (the 30 s grace, then the worker's kill grace and lease
 * release), so the manager does not SIGKILL a daemon that is still interrupting attempts.
 */
const SERVICE_STOP_TIMEOUT_S = 75;

const installedWith = (operations: DaemonOperations, file: string, line: string) =>
  Effect.map(operations.readFile(file), (content) => content?.includes(line) ?? false);

const LAUNCHD_LABEL = "com.loopy.daemon";

// bootout exits 3 or 113 when the service is not loaded; print exits 113 for an unknown service.
const LAUNCHD_NOT_LOADED = [3, 113];

const LAUNCHD_UNKNOWN = 113;

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

const launchdHomeLine = (home: string) =>
  `<key>WorkingDirectory</key><string>${xml(home)}</string>`;

function plist({ home, command, path }: ServiceSpec): string {
  const log = xml(daemonLogPath(home));

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LAUNCHD_LABEL}</string>
<key>ProgramArguments</key><array>${command.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ExitTimeOut</key><integer>${SERVICE_STOP_TIMEOUT_S}</integer>
${launchdHomeLine(home)}
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
<key>StandardOutPath</key><string>${log}</string>
<key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
}

export function launchdManager(options: {
  userHome: string;
  uid: number;
  operations: DaemonOperations;
}): ServiceManager {
  const { operations } = options;
  const domain = `gui/${options.uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const file = join(options.userHome, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);

  // Older launchctl lacks bootstrap and bootout, so both fall back to load and unload.
  const start = Effect.gen(function* () {
    yield* operations.exec(["launchctl", "bootout", target], SERVICE_CONTROL_TIMEOUT_MS);

    if ((yield* operations.exec(["launchctl", "bootstrap", domain, file])).code === 0) {
      return;
    }

    yield* operations.exec(["launchctl", "unload", "-w", file], SERVICE_CONTROL_TIMEOUT_MS);
    yield* checkedExec(operations, ["launchctl", "load", "-w", file]);

    if ((yield* operations.exec(["launchctl", "print", target])).code !== 0) {
      return yield* Effect.fail(
        new DaemonControlError({
          message: `Daemon did not load. Check launchctl print ${target} and the daemon logs, then retry installation.`,
        }),
      );
    }
  });

  const stop = Effect.gen(function* () {
    const { code } = yield* operations.exec(
      ["launchctl", "bootout", target],
      SERVICE_CONTROL_TIMEOUT_MS,
    );

    if (code === 0 || LAUNCHD_NOT_LOADED.includes(code)) {
      return;
    }

    yield* checkedExec(operations, ["launchctl", "unload", "-w", file], SERVICE_CONTROL_TIMEOUT_MS);

    if ((yield* operations.exec(["launchctl", "print", target])).code !== LAUNCHD_UNKNOWN) {
      return yield* Effect.fail(
        new DaemonControlError({
          message: `Cannot confirm the daemon was unloaded. Check launchctl print ${target} and retry uninstallation. The plist has been kept.`,
        }),
      );
    }
  });

  return {
    install: (spec) => operations.writeFile(file, plist(spec)).pipe(Effect.andThen(start)),
    uninstall: stop.pipe(Effect.andThen(operations.removeFile(file))),
    installedFor: (home) => installedWith(operations, file, launchdHomeLine(home)),
    stop,
    start,
  };
}

const SYSTEMD_UNIT = "loopy-daemon.service";

// systemctl exits 5 when the unit is not loaded.
const SYSTEMD_NOT_LOADED = 5;

function unitQuote(value: string): string {
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")}"`;
}

const systemdHomeLine = (home: string) => `WorkingDirectory=${home.replaceAll("%", "%%")}\n`;

// KillMode=mixed sends SIGTERM to the daemon alone, so its running steps get the bounded drain
// instead of a signal of their own. SIGKILL still reaches the whole group at the timeout.
function unit({ home, command, path }: ServiceSpec): string {
  const log = daemonLogPath(home).replaceAll("%", "%%");

  return `[Unit]
Description=Loopy daemon

[Service]
ExecStart=${command.map((arg) => unitQuote(arg.replaceAll("$", () => "$$"))).join(" ")}
Restart=always
KillMode=mixed
TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}
${systemdHomeLine(home)}Environment=${unitQuote(`LOOPY_HOME=${home}`)} ${unitQuote(`PATH=${path}`)}
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

export function systemdManager(options: {
  userHome: string;
  operations: DaemonOperations;
}): ServiceManager {
  const { operations } = options;
  const file = join(options.userHome, ".config/systemd/user", SYSTEMD_UNIT);

  // Restart and disable --now wait for the running daemon's bounded drain.
  const systemctl = (...args: string[]) =>
    checkedExec(operations, ["systemctl", "--user", ...args], SERVICE_CONTROL_TIMEOUT_MS);

  const stop = Effect.gen(function* () {
    const { code } = yield* operations.exec(
      ["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT],
      SERVICE_CONTROL_TIMEOUT_MS,
    );

    if (code !== 0 && code !== SYSTEMD_NOT_LOADED) {
      return yield* Effect.fail(
        new DaemonControlError({
          message: `Cannot disable the daemon. Check systemctl --user status ${SYSTEMD_UNIT} and retry.`,
        }),
      );
    }
  });

  return {
    install: (spec) =>
      Effect.gen(function* () {
        yield* operations.writeFile(file, unit(spec));
        yield* systemctl("daemon-reload");
        yield* systemctl("enable", "--now", SYSTEMD_UNIT);
        yield* systemctl("restart", SYSTEMD_UNIT);
      }),
    uninstall: Effect.gen(function* () {
      yield* stop;
      yield* operations.removeFile(file);
      yield* systemctl("daemon-reload");
    }),
    installedFor: (home) => installedWith(operations, file, systemdHomeLine(home)),
    stop: Effect.gen(function* () {
      const { code } = yield* operations.exec(
        ["systemctl", "--user", "stop", SYSTEMD_UNIT],
        SERVICE_CONTROL_TIMEOUT_MS,
      );

      if (code !== 0 && code !== SYSTEMD_NOT_LOADED) {
        return yield* Effect.fail(
          new DaemonControlError({
            message: `Cannot stop the daemon service. Check systemctl --user status ${SYSTEMD_UNIT} and retry.`,
          }),
        );
      }
    }),
    start: systemctl("start", SYSTEMD_UNIT).pipe(Effect.asVoid),
  };
}
