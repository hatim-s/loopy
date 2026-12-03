import { existsSync } from "node:fs";
import {
  type CursorView,
  decodeEventBatch,
  decodeRouteResponse,
  type ErrorCode,
  type Route,
  type RouteInput,
  routeRequest,
  routes,
  type ServerEvent,
  splitSseFrames,
} from "@loopy/contract";
import { readDaemonFile } from "@loopy/runtime/local";
import { Data, Effect, Exit } from "effect";
import type { Context } from "./context";
import { daemonCommand } from "./entry";
import { CliError, cliSync } from "./errors";

type ClientContext = Pick<Context, "home" | "cwd">;

type Method = Route["method"];

const DISCOVERY_TIMEOUT_MS = 5000;

const DISCOVERY_POLL_MS = 50;

export class HttpError extends Data.TaggedError("HttpError")<{
  status: number;
  code: ErrorCode;
  message: string;
}> {}

export class TransportError extends Data.TaggedError("TransportError")<{
  operation: "fetch" | "decode";
  method: Method;
  cause: unknown;
}> {
  override get message() {
    const next =
      this.method === "GET"
        ? "Check that the daemon is running and retry."
        : `Inspect the daemon before retrying the ${this.method} request.`;

    return `Daemon HTTP ${this.operation} failed. ${next}`;
  }
}

const daemon = Effect.fn(function* (context: ClientContext) {
  const current = yield* cliSync(() => readDaemonFile(context.home));

  if (current) {
    return current;
  }

  // A schedule can still name a workspace that has since been removed.
  const cwd = existsSync(context.cwd) ? context.cwd : process.cwd();

  return yield* Effect.acquireUseRelease(
    cliSync(() =>
      Bun.spawn(daemonCommand({ home: context.home, cwd, port: 0 }), {
        cwd,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    ),
    (child) =>
      Effect.gen(function* () {
        child.unref();

        for (let waited = 0; waited < DISCOVERY_TIMEOUT_MS; waited += DISCOVERY_POLL_MS) {
          const record = yield* cliSync(() => readDaemonFile(context.home));

          if (record) {
            // A concurrent command may have started the daemon that won discovery.
            if (record.pid !== child.pid) {
              child.kill();
            }

            return record;
          }

          yield* Effect.sleep(DISCOVERY_POLL_MS);
        }

        return yield* new CliError({
          message: `The daemon did not publish discovery within ${DISCOVERY_TIMEOUT_MS} ms. Run loopy daemon run to inspect the error.`,
        });
      }),
    (child, exit) => (Exit.isFailure(exit) ? Effect.sync(() => child.kill()) : Effect.void),
  );
});

const COMPLETION_TIMEOUT_MS = 1500;

const fetchRoute = <R extends Route>(
  record: { readonly port: number; readonly token: string },
  route: R,
  input: RouteInput<R>,
  timeoutMs?: number,
) =>
  Effect.gen(function* () {
    const { method, url, headers, body } = yield* cliSync(() => routeRequest(route, input));

    // Consume the body while fetch still owns its cancellation signal. Never retry mutations.
    const { status, text } = yield* Effect.tryPromise({
      try: async (signal) => {
        const requestSignal =
          timeoutMs === undefined
            ? signal
            : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

        const response = await fetch(`http://127.0.0.1:${record.port}${url}`, {
          method,
          headers: { ...headers, Authorization: `Bearer ${record.token}` },
          body,
          signal: requestSignal,
        });

        return { status: response.status, text: await response.text() };
      },
      catch: (cause) => new TransportError({ operation: "fetch", method, cause }),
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
        return yield* new TransportError({ operation: "decode", method, cause: undefined });
      }
    }
  });

/** Calls one contract route on the daemon, starting it first when no daemon is published. */
export const request = <R extends Route>(context: ClientContext, route: R, input: RouteInput<R>) =>
  Effect.gen(function* () {
    const record = yield* daemon(context);

    return yield* fetchRoute(record, route, input);
  });

/**
 * Calls one contract route only when a daemon is already published for this home.
 * Tab completion uses this so pressing Tab never spawns a daemon or activates workflows.
 */
export const requestIfRunning = <R extends Route>(
  context: Pick<ClientContext, "home">,
  route: R,
  input: RouteInput<R>,
  timeoutMs = COMPLETION_TIMEOUT_MS,
) =>
  Effect.gen(function* () {
    const record = yield* cliSync(() => readDaemonFile(context.home));

    if (!record) {
      return null;
    }

    return yield* fetchRoute(record, route, input, timeoutMs);
  });

type StreamOutcome =
  | { kind: "stopped" }
  | { kind: "ended" }
  | { kind: "malformed" }
  | { kind: "rejected"; status: number; text: string };

async function readEvents(
  response: Response,
  onBatch: (events: ServerEvent[]) => boolean,
): Promise<StreamOutcome> {
  const reader = response.body?.getReader();

  if (!reader) {
    return { kind: "ended" };
  }

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const split = splitSseFrames(buffer + decoder.decode(chunk.value, { stream: true }));
      buffer = split.rest;

      for (const frame of split.frames) {
        let events: ServerEvent[];

        try {
          events = decodeEventBatch(frame.data);
        } catch {
          return { kind: "malformed" };
        }

        if (onBatch(events)) {
          return { kind: "stopped" };
        }
      }
    }

    return { kind: "ended" };
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

/**
 * Streams event batches committed after `from` until `onBatch` returns true. The stream ending
 * first means the daemon stopped, which the caller sees as a transport failure.
 */
export const followEvents = (
  context: ClientContext,
  from: CursorView,
  onBatch: (events: ServerEvent[]) => boolean,
) =>
  Effect.gen(function* () {
    const record = yield* daemon(context);

    const { url } = yield* cliSync(() =>
      routeRequest(routes.events, { query: { after: from.cursor, epoch: from.epoch } }),
    );

    const outcome = yield* Effect.tryPromise({
      try: async (signal): Promise<StreamOutcome> => {
        const response = await fetch(`http://127.0.0.1:${record.port}${url}`, {
          headers: { Authorization: `Bearer ${record.token}` },
          signal,
        });

        return response.ok
          ? readEvents(response, onBatch)
          : { kind: "rejected", status: response.status, text: await response.text() };
      },
      catch: (cause) => new TransportError({ operation: "fetch", method: "GET", cause }),
    });

    switch (outcome.kind) {
      case "stopped": {
        return;
      }

      case "ended": {
        return yield* new TransportError({ operation: "fetch", method: "GET", cause: undefined });
      }

      case "malformed": {
        return yield* new TransportError({ operation: "decode", method: "GET", cause: undefined });
      }

      case "rejected": {
        const decoded = decodeRouteResponse(routes.events, outcome.status, outcome.text);

        return yield* decoded.kind === "error"
          ? new HttpError({ status: outcome.status, ...decoded.error })
          : new TransportError({ operation: "decode", method: "GET", cause: undefined });
      }
    }
  });
