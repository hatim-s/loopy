import {
  type CursorView,
  decodeEventBatch,
  decodeRouteResponse,
  routeRequest,
  routes,
  type ServerEvent,
  splitSseFrames,
} from "@loopy/contract";
import { readDaemonFile } from "@loopy/runtime/local";
import { Effect, Schedule } from "effect";
import { daemonEndpoint, HttpError, TransportError } from "./client";
import type { Context } from "./context";
import { requireSameVersion } from "./daemon-version";
import { cliSync } from "./errors";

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

const streamEvents = (
  context: Context,
  from: CursorView,
  onBatch: (events: ServerEvent[]) => boolean,
) =>
  Effect.gen(function* () {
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

    const { url } = yield* cliSync(() =>
      routeRequest(routes.events, { query: { after: from.cursor, epoch: from.epoch } }),
    );

    const endpoint = daemonEndpoint(record, url, { Accept: "text/event-stream" });

    const outcome = yield* Effect.tryPromise({
      try: async (signal): Promise<StreamOutcome> => {
        const response = await fetch(endpoint.url, { headers: endpoint.headers, signal });

        return response.ok
          ? readEvents(response, onBatch)
          : { kind: "rejected", status: response.status, text: await response.text() };
      },
      catch: (cause) =>
        new TransportError({
          operation: "fetch",
          method: "GET",
          daemon: { pid: record.pid, port: record.port },
          cause,
        }),
    });

    switch (outcome.kind) {
      case "stopped": {
        return;
      }

      case "ended": {
        return yield* new TransportError({
          operation: "fetch",
          method: "GET",
          daemon: { pid: record.pid, port: record.port },
          cause: undefined,
        });
      }

      case "malformed": {
        return yield* new TransportError({
          operation: "decode",
          method: "GET",
          daemon: { pid: record.pid, port: record.port },
          cause: undefined,
        });
      }

      case "rejected": {
        const decoded = decodeRouteResponse(routes.events, outcome.status, outcome.text);

        return yield* decoded.kind === "error"
          ? new HttpError({ status: outcome.status, ...decoded.error })
          : new TransportError({
              operation: "decode",
              method: "GET",
              daemon: { pid: record.pid, port: record.port },
              cause: undefined,
            });
      }
    }
  });

/** Resumes after the last delivered transaction when a connection drops. */
export const followEvents = (
  context: Context,
  from: CursorView,
  onBatch: (events: ServerEvent[]) => boolean,
) =>
  Effect.gen(function* () {
    let cursor = from.cursor;

    yield* Effect.suspend(() =>
      streamEvents(context, { epoch: from.epoch, cursor }, (events) => {
        const stop = onBatch(events);
        cursor = events.at(-1)?.sequence ?? cursor;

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
