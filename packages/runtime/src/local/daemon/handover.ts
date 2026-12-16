import { decodeRouteResponse, routes, routeUrl } from "@loopy/contract";
import { errnoCode, errorMessage } from "@loopy/core";
import { Effect } from "effect";
import { readDaemonFile } from "./file";
import { DaemonInstallError } from "./install-files";
import { daemonLogPath } from "./log";

const POLL_MS = 100;

const IDENTITY_TIMEOUT_MS = 3_000;

type Timeouts = { stopMs?: number; startMs?: number };

type DaemonRecord = NonNullable<ReturnType<typeof readDaemonFile>>;

const discovered = (home: string) =>
  Effect.try({
    try: () => readDaemonFile(home),
    catch: (cause) =>
      new DaemonInstallError({
        message: `Cannot read daemon discovery: ${errorMessage(cause)} Inspect ${home}/daemon.json and retry.`,
        cause,
      }),
  });

/** Polls discovery until `done` accepts it. Returns undefined when the deadline passes first. */
const pollDiscovery = <A>(
  home: string,
  timeoutMs: number,
  done: (record: ReturnType<typeof readDaemonFile>) => A | undefined,
) =>
  Effect.gen(function* () {
    for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
      const result = done(yield* discovered(home));

      if (result !== undefined) {
        return result;
      }

      yield* Effect.sleep(POLL_MS);
    }

    return undefined;
  });

// A held home lock and a live PID do not prove the record is current. A crashed daemon's PID
// can be reused while a replacement holds the lock but has not written its marker yet. Only the
// daemon that published the record knows its token, so its answer is required before a signal.
const answersAsDaemon = (record: DaemonRecord) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://127.0.0.1:${record.port}${routeUrl(routes.daemon, {})}`, {
      headers: { Authorization: `Bearer ${record.token}` },
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });

    const outcome = decodeRouteResponse(routes.daemon, response.status, await response.text());

    return outcome.kind === "ok" && outcome.value.pid === record.pid;
  }).pipe(Effect.orElseSucceed(() => false));

/**
 * Stops a daemon that already holds the home, such as one the CLI autostarted. The service
 * manager would otherwise restart its own daemon forever against the held home lock.
 */
export const stopDiscoveredDaemon = (home: string, { stopMs = 15_000 }: Timeouts = {}) =>
  Effect.gen(function* () {
    const running = yield* discovered(home);

    if (running === undefined) {
      return;
    }

    if (!(yield* answersAsDaemon(running))) {
      return yield* Effect.fail(
        new DaemonInstallError({
          message: `Discovery names PID ${running.pid}, but no daemon answered for this home on port ${running.port}, so install will not signal that process. Wait for a starting daemon to publish, or stop the old one, then rerun loopy daemon install.`,
        }),
      );
    }

    yield* Effect.try({
      try: () => {
        try {
          process.kill(running.pid, "SIGTERM");
        } catch (cause) {
          // The daemon exited between discovery and the signal.
          if (errnoCode(cause) !== "ESRCH") {
            throw cause;
          }
        }
      },
      catch: (cause) =>
        new DaemonInstallError({
          message: `Cannot stop the running daemon (PID ${running.pid}): ${errorMessage(cause)} Stop it, then rerun loopy daemon install.`,
          cause,
        }),
    });

    // A service that already runs this home may restart its daemon at once under a new PID.
    const stopped = yield* pollDiscovery(home, stopMs, (record) =>
      record?.pid === running.pid ? undefined : true,
    );

    if (stopped === undefined) {
      return yield* Effect.fail(
        new DaemonInstallError({
          message: `The running daemon (PID ${running.pid}) did not stop within ${stopMs} ms. Stop it, then rerun loopy daemon install.`,
        }),
      );
    }
  });

/** Waits for the service's daemon to publish discovery, so install reports a daemon that answers. */
export const awaitDiscoveredDaemon = (home: string, { startMs = 15_000 }: Timeouts = {}) =>
  Effect.gen(function* () {
    const record = yield* pollDiscovery(home, startMs, (current) => current);

    if (record === undefined) {
      return yield* Effect.fail(
        new DaemonInstallError({
          message: `The service started, but no daemon published discovery within ${startMs} ms. Check ${daemonLogPath(home)} and the service manager, then retry.`,
        }),
      );
    }

    return record;
  });
