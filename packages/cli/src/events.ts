import {
  decodeEventBatch,
  decodeRouteResponse,
  type RouteInput,
  routes,
  routeUrl,
  type ServerEvent,
  splitSseFrames,
} from "@loopy/contract";
import { readDaemonFile } from "@loopy/runtime/local";
import { Effect, Schedule } from "effect";
import { daemonEndpoint, HttpError, TransportError } from "./client";
import { parseSafeInteger } from "./command";
import type { Context } from "./context";
import { requireSameVersion } from "./daemon-version";
import { cliSync } from "./errors";

type EventsQuery = RouteInput<typeof routes.events>["query"];

type OnFrame = (events: ServerEvent[], cursor: number) => boolean;

type StreamOutcome =
  | { kind: "stopped" }
  | { kind: "ended" }
  | { kind: "malformed" }
  | { kind: "rejected"; status: number; text: string };

async function readEvents(response: Response, onFrame: OnFrame): Promise<StreamOutcome> {
  if (!response.body) {
    return { kind: "ended" };
  }

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of response.body) {
    const split = splitSseFrames(buffer + decoder.decode(chunk, { stream: true }));
    buffer = split.rest;

    for (const frame of split.frames) {
      let events: ServerEvent[];

      try {
        events = decodeEventBatch(frame.data);
      } catch {
        return { kind: "malformed" };
      }

      // A filter can omit the transaction's last event. Only the frame ID acknowledges it.
      const cursor = frame.id === null ? undefined : parseSafeInteger(frame.id);

      if (cursor === undefined || cursor < (events.at(-1)?.sequence ?? 0)) {
        return { kind: "malformed" };
      }

      if (onFrame(events, cursor)) {
        return { kind: "stopped" };
      }
    }
  }

  return { kind: "ended" };
}

const streamEvents = Effect.fn(function* (context: Context, query: EventsQuery, onFrame: OnFrame) {
  const record = yield* cliSync(() => readDaemonFile(context.home));

  if (!record) {
    return yield* new TransportError({
      operation: "fetch",
      method: "GET",
      daemon: undefined,
      cause: undefined,
    });
  }

  // A daemon restarted from another version while this stream reconnected speaks another API.
  yield* requireSameVersion(record);

  const daemon = { pid: record.pid, port: record.port };
  const url = yield* cliSync(() => routeUrl(routes.events, { query }));
  const endpoint = daemonEndpoint(record, url, { Accept: "text/event-stream" });

  const outcome = yield* Effect.tryPromise({
    try: async (signal): Promise<StreamOutcome> => {
      const response = await fetch(endpoint.url, { headers: endpoint.headers, signal });

      return response.ok
        ? readEvents(response, onFrame)
        : { kind: "rejected", status: response.status, text: await response.text() };
    },
    catch: (cause) => new TransportError({ operation: "fetch", method: "GET", daemon, cause }),
  });

  if (outcome.kind === "stopped") {
    return;
  }

  if (outcome.kind === "rejected") {
    const decoded = decodeRouteResponse(routes.events, outcome.status, outcome.text);

    if (decoded.kind === "error") {
      return yield* new HttpError({ status: outcome.status, ...decoded.error });
    }
  }

  return yield* new TransportError({
    operation: outcome.kind === "ended" ? "fetch" : "decode",
    method: "GET",
    daemon,
    cause: undefined,
  });
});

/** Resumes after the last delivered transaction when a connection drops. */
export const followEvents = Effect.fn(function* (
  context: Context,
  query: EventsQuery,
  onBatch: (events: ServerEvent[]) => boolean,
) {
  let after = query.after;

  yield* Effect.suspend(() =>
    streamEvents(context, { ...query, after }, (events, cursor) => {
      const stop = onBatch(events);
      after = cursor;

      return stop;
    }),
  ).pipe(
    Effect.retry({
      times: 3,
      schedule: Schedule.spaced(250),
      while: (error) => error._tag === "TransportError" && error.operation === "fetch",
    }),
  );
});
