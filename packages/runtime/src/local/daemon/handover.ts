import { join } from "node:path";
import { routes, routeUrl } from "@loopy/contract";
import { errnoCode, errorMessage, isRecord } from "@loopy/core";
import { Effect } from "effect";
import { probePidLock } from "../../os";
import { readDaemonFile } from "./file";
import { DaemonControlError } from "./install-files";
import { daemonLogPath } from "./log";

const POLL_MS = 100;

const IDENTITY_TIMEOUT_MS = 3_000;

/**
 * Covers the daemon's bounded stop: 30 s for running attempts, 10 s to kill a worker, 5 s to
 * release a lease and 5 s to close the listener, with margin.
 */
export const DAEMON_STOP_WAIT_MS = 90_000;

const DEFAULT_START_MS = 15_000;

/** How long a daemon that no longer answers may take to withdraw its discovery. */
const WITHDRAW_GRACE_MS = 5_000;

type DaemonRecord = NonNullable<ReturnType<typeof readDaemonFile>>;

const discovered = (home: string) =>
  Effect.try({
    try: () => readDaemonFile(home),
    catch: (cause) =>
      new DaemonControlError({
        message: `Cannot read daemon discovery: ${errorMessage(cause)} Inspect ${home}/daemon.json and retry.`,
        cause,
      }),
  });

const lockState = (home: string) =>
  Effect.try({
    try: () => probePidLock(join(home, "daemon.lock")),
    catch: (cause) =>
      new DaemonControlError({
        message: `Cannot read the daemon lock: ${errorMessage(cause)} Inspect ${home}/daemon.lock and retry.`,
        cause,
      }),
  });

/** Polls until `done` returns a value. Returns undefined when the deadline passes first. */
const poll = <A, E>(timeoutMs: number, done: Effect.Effect<A | undefined, E>) =>
  Effect.gen(function* () {
    for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
      const result = yield* done;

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
// Only the PID is read, so a daemon from another Loopy version still proves its identity.
const answersAsDaemon = (record: DaemonRecord) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://127.0.0.1:${record.port}${routeUrl(routes.daemon, {})}`, {
      headers: { Authorization: `Bearer ${record.token}` },
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });

    const body: unknown = response.ok ? await response.json() : null;

    return isRecord(body) && body.pid === record.pid;
  }).pipe(Effect.orElseSucceed(() => false));

/**
 * True once the record is withdrawn or replaced. A daemon told to stop drops its connections a few
 * milliseconds before it withdraws discovery, and a service manager returns within that gap.
 */
const withdrawn = (home: string, record: DaemonRecord, waitMs: number) =>
  poll(
    Math.min(WITHDRAW_GRACE_MS, waitMs),
    Effect.map(discovered(home), (current) =>
      current?.token === record.token ? undefined : (true as const),
    ),
  ).pipe(Effect.map((result) => result ?? false));

/**
 * Waits until no stopping daemon holds this home: the lock is free, or a daemon other than the
 * stopped ones has published discovery. A holder without discovery is still draining, or is between
 * removing its lock marker and releasing the OS lock, so it is waited for too.
 */
export const awaitRelease = (
  home: string,
  { retry, stopped, waitMs = DAEMON_STOP_WAIT_MS }: StopOptions & { stopped: readonly number[] },
) =>
  Effect.gen(function* () {
    let holder: number | undefined;

    const released = yield* poll(
      waitMs,
      Effect.gen(function* () {
        const lock = yield* lockState(home);

        if (lock.kind === "free") {
          return true;
        }

        holder = lock.kind === "held" ? lock.pid : undefined;
        const record = yield* discovered(home);

        return record !== undefined && !stopped.includes(record.pid) ? true : undefined;
      }),
    );

    if (released === undefined) {
      const pid = holder ?? stopped[0];

      return yield* Effect.fail(
        new DaemonControlError({
          message:
            pid === undefined
              ? `A daemon is still starting or stopping for this home after ${waitMs} ms. Check loopy daemon status, then rerun ${retry}.`
              : `The daemon (PID ${pid}) is still stopping after ${waitMs} ms. An older Loopy version waits for every running step. Wait for it, or kill PID ${pid} and accept that its running steps will be marked uncertain, then rerun ${retry}.`,
        }),
      );
    }
  });

type StopOptions = {
  /** The command to name in errors, such as loopy daemon restart. */
  retry: string;
  waitMs?: number;
};

/**
 * Signals the daemon discovery names for this home and waits until it releases the home lock.
 * Discovery is not enough, because a daemon withdraws it before its bounded drain. Returns the
 * stopped PID, or undefined when none was running or it was already stopping.
 */
export const stopDiscoveredDaemon = (
  home: string,
  { retry, waitMs = DAEMON_STOP_WAIT_MS }: StopOptions,
) =>
  Effect.gen(function* () {
    const running = yield* discovered(home);

    if (running === undefined) {
      return undefined;
    }

    if (!(yield* answersAsDaemon(running))) {
      // It is already stopping. The caller waits for the lock, or for a replacement to publish.
      if (yield* withdrawn(home, running, waitMs)) {
        return undefined;
      }

      return yield* Effect.fail(
        new DaemonControlError({
          message: `Discovery names PID ${running.pid}, but no daemon answered for this home on port ${running.port}, so Loopy will not signal that process. Wait for a starting daemon to publish, or stop the old one, then rerun ${retry}.`,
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
        new DaemonControlError({
          message: `Cannot stop the running daemon (PID ${running.pid}): ${errorMessage(cause)} Stop it, then rerun ${retry}.`,
          cause,
        }),
    });

    yield* awaitRelease(home, { retry, waitMs, stopped: [running.pid] });

    return running.pid;
  });

/**
 * Waits out a daemon that holds the home lock without discovery, such as one still starting.
 * Returns the record it publishes, or undefined once the lock is free.
 */
export const awaitPublishedOrFree = (
  home: string,
  { retry, waitMs = DAEMON_STOP_WAIT_MS }: StopOptions,
) =>
  Effect.gen(function* () {
    const found = yield* poll(
      waitMs,
      Effect.gen(function* () {
        const record = yield* discovered(home);

        if (record !== undefined) {
          return { kind: "published" as const, record };
        }

        return (yield* lockState(home)).kind === "free" ? { kind: "free" as const } : undefined;
      }),
    );

    if (found === undefined) {
      return yield* Effect.fail(
        new DaemonControlError({
          message: `A daemon is still starting or stopping for this home after ${waitMs} ms. Check loopy daemon status, then rerun ${retry}.`,
        }),
      );
    }

    return found.kind === "published" ? found.record : undefined;
  });

/** Waits for a service's daemon to publish discovery, so the caller reports a daemon that answers. */
export const awaitDiscoveredDaemon = (
  home: string,
  { startMs = DEFAULT_START_MS }: { startMs?: number } = {},
) =>
  Effect.gen(function* () {
    const record = yield* poll(startMs, discovered(home));

    if (record === undefined) {
      return yield* Effect.fail(
        new DaemonControlError({
          message: `The service started, but no daemon published discovery within ${startMs} ms. Check ${daemonLogPath(home)} and the service manager, then retry.`,
        }),
      );
    }

    return record;
  });
