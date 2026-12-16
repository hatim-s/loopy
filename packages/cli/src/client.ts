import { spawn } from "node:child_process";
import { closeSync, existsSync } from "node:fs";
import {
  decodeRouteResponse,
  type ErrorCode,
  type Route,
  type RouteInput,
  routeRequest,
} from "@loopy/contract";
import { errnoCode, errorMessage } from "@loopy/core";
import { daemonLogPath, openDaemonLog, readDaemonFile } from "@loopy/runtime/local";
import { Data, Effect, Exit } from "effect";
import type { Context } from "./context";
import { cliVersion, requireSameVersion, versionRefusal } from "./daemon-version";
import { daemonCommand } from "./entry";
import { CliError, cliSync } from "./errors";

type Method = Route["method"];

const DISCOVERY_TIMEOUT_MS = 5000;

const DISCOVERY_POLL_MS = 50;

const COMPLETION_TIMEOUT_MS = 1500;

export class HttpError extends Data.TaggedError("HttpError")<{
  status: number;
  code: ErrorCode;
  message: string;
}> {}

type DaemonAddress = { readonly pid: number; readonly port: number };

function transportCause(operation: "fetch" | "decode", cause: unknown): string {
  if (operation === "decode") {
    return "its response does not match this CLI version";
  }

  if (cause === undefined) {
    return "the connection closed";
  }

  if (cause instanceof Error && cause.name === "TimeoutError") {
    return "the request timed out";
  }

  const code = errnoCode(cause);

  if (code === "ConnectionRefused" || code === "ECONNREFUSED") {
    return "the connection was refused";
  }

  return errorMessage(cause);
}

export class TransportError extends Data.TaggedError("TransportError")<{
  operation: "fetch" | "decode";
  method: Method;
  /** The published daemon the request went to; undefined when none was published. */
  daemon: DaemonAddress | undefined;
  cause: unknown;
}> {
  override get message() {
    const { daemon, method, operation } = this;

    if (daemon === undefined) {
      return "No daemon is running for this home. Start one with loopy daemon run, then retry.";
    }

    const failed = `Daemon HTTP ${operation} failed for PID ${daemon.pid} on port ${daemon.port}: ${transportCause(operation, this.cause)}.`;

    const restart =
      operation === "decode"
        ? `It may run another Loopy version. Stop PID ${daemon.pid} so the next command starts a daemon from this version.`
        : `Check it with loopy daemon status. If it stays unreachable, stop PID ${daemon.pid} so the next command starts a new daemon.`;

    const retry =
      method === "GET"
        ? ""
        : ` The ${method} request may have reached the daemon. Check its result before retrying.`;

    return `${failed} ${restart}${retry}`;
  }
}

export function daemonEndpoint(
  record: { readonly port: number; readonly token: string },
  url: string,
  headers?: Readonly<Record<string, string>>,
) {
  return {
    url: `http://127.0.0.1:${record.port}${url}`,
    headers: { ...headers, Authorization: `Bearer ${record.token}` },
  };
}

export const discoverDaemon = Effect.fn(function* (context: Context) {
  const current = yield* cliSync(() => readDaemonFile(context.home));

  if (!current && context.requireDaemon) {
    return yield* new CliError({
      message: "No running daemon for this home. Start loopy daemon run first.",
    });
  }

  return current && (yield* requireSameVersion(current));
});

export const ensureDaemon = Effect.fn(function* (context: Context) {
  const current = yield* discoverDaemon(context);

  if (current) {
    return current;
  }

  return yield* autostartDaemon(context);
});

/** Starts a background daemon for this home and waits until it publishes discovery. */
export const autostartDaemon = Effect.fn(function* (context: Context) {
  // A schedule can still name a workspace that has since been removed.
  const cwd = existsSync(context.cwd) ? context.cwd : process.cwd();

  return yield* Effect.acquireUseRelease(
    cliSync(() => startDaemon(context.home, cwd)),
    ({ child, failure }) =>
      Effect.gen(function* () {
        for (let waited = 0; waited < DISCOVERY_TIMEOUT_MS; waited += DISCOVERY_POLL_MS) {
          const record = yield* cliSync(() => readDaemonFile(context.home));

          if (record) {
            // A concurrent command may have started the daemon that won discovery, perhaps from
            // another Loopy version.
            if (record.pid !== child.pid) {
              child.kill();

              return yield* requireSameVersion(record);
            }

            return record;
          }

          const cause = failure();

          if (cause !== undefined) {
            return yield* new CliError({
              message: `Cannot start the daemon: ${errorMessage(cause)} Run loopy daemon run to inspect the error.`,
              cause,
            });
          }

          yield* Effect.sleep(DISCOVERY_POLL_MS);
        }

        return yield* new CliError({
          message: `The daemon did not publish discovery within ${DISCOVERY_TIMEOUT_MS} ms. Check ${daemonLogPath(context.home)}, or run loopy daemon run to see the error.`,
        });
      }),
    ({ child }, exit) => (Exit.isFailure(exit) ? Effect.sync(() => child.kill()) : Effect.void),
  );
});

/**
 * Starts the daemon in its own session, so Ctrl-C in this terminal never reaches it, with its
 * output appended to the home's daemon log. A spawn error arrives later, so it is kept for the
 * discovery loop to report.
 */
function startDaemon(home: string, cwd: string) {
  const [program, ...args] = daemonCommand({ home, cwd, port: 0 });
  const log = openDaemonLog(home);

  try {
    const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", log, log] });
    let failure: Error | undefined;

    child.once("error", (cause) => {
      failure = cause;
    });
    child.unref();

    return { child, failure: () => failure };
  } finally {
    closeSync(log);
  }
}

const fetchRoute = <R extends Route>(
  record: DaemonAddress & { readonly token: string },
  route: R,
  input: RouteInput<R>,
  timeoutMs?: number,
) =>
  Effect.gen(function* () {
    const { method, url, headers, body } = yield* cliSync(() => routeRequest(route, input));
    const endpoint = daemonEndpoint(record, url, headers);

    // Consume the body while fetch still owns its cancellation signal. Never retry mutations.
    const { status, text } = yield* Effect.tryPromise({
      try: async (signal) => {
        const requestSignal =
          timeoutMs === undefined
            ? signal
            : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

        const response = await fetch(endpoint.url, {
          method,
          headers: endpoint.headers,
          body,
          signal: requestSignal,
        });

        return { status: response.status, text: await response.text() };
      },
      catch: (cause) =>
        new TransportError({
          operation: "fetch",
          method,
          daemon: { pid: record.pid, port: record.port },
          cause,
        }),
    });

    const outcome = decodeRouteResponse(route, status, text);

    switch (outcome.kind) {
      case "ok": {
        return outcome.value;
      }

      case "error": {
        return yield* new HttpError({ status, ...outcome.error });
      }

      case "malformed": {
        return yield* new TransportError({
          operation: "decode",
          method,
          daemon: { pid: record.pid, port: record.port },
          cause: undefined,
        });
      }
    }
  });

export const request = <R extends Route>(context: Context, route: R, input: RouteInput<R>) =>
  Effect.gen(function* () {
    const record = yield* ensureDaemon(context);

    return yield* fetchRoute(record, route, input);
  });

/**
 * Calls one contract route only when a daemon is already published for this home.
 * Tab completion uses this so pressing Tab never spawns a daemon or activates workflows.
 */
export const requestIfRunning = <R extends Route>(
  context: Pick<Context, "home">,
  route: R,
  input: RouteInput<R>,
) =>
  Effect.gen(function* () {
    const record = yield* cliSync(() => readDaemonFile(context.home));

    // Completion stays quiet when the daemon runs another version; the next command explains it.
    if (!record || versionRefusal(record, yield* cliVersion) !== undefined) {
      return null;
    }

    return yield* fetchRoute(record, route, input, COMPLETION_TIMEOUT_MS);
  });
