import {
  decodeEventBatch,
  decodeRouteResponse,
  type Route,
  type RouteName,
  type RouteOutcome,
  routeRequest,
  routes,
  routeUrl,
  type ServerEvent,
  splitSseFrames,
} from "@loopy/contract";
import {
  type ApiInput,
  type ApiResult,
  BackendError,
  type EventSubscription,
  type LoopyBackend,
  type StreamEnd,
} from "./backend";

const RETRY_MS = { first: 500, max: 10_000 } as const;

type Cursor = { after: number; received: boolean };

type LocalHttpOptions = {
  baseUrl: string;
  token: string | null;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
};

function failure(path: string, status: number, outcome: RouteOutcome<Route>) {
  return outcome.kind === "error"
    ? new BackendError(outcome.error.code, outcome.error.message)
    : new BackendError(
        "malformed_response",
        `${path} answered ${status} with a body that does not match the contract.`,
      );
}

function decodeBatch(data: string): ServerEvent[] {
  try {
    return decodeEventBatch(data);
  } catch {
    throw new BackendError("malformed_response", "An event frame does not match the contract.");
  }
}

// EventSource cannot send the bearer header. Keep the fetch signal alive through body consumption.
async function readBatches(
  body: ReadableStream<Uint8Array>,
  cursor: Cursor,
  subscription: EventSubscription,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (!subscription.signal.aborted) {
      const { done, value } = await reader.read();

      if (done) {
        return;
      }

      const text = decoder.decode(value, { stream: true });
      buffer += text;

      // A large JSON line can span many chunks. Only a newline can complete a frame.
      if (!text.includes("\n")) {
        continue;
      }

      const split = splitSseFrames(buffer);
      buffer = split.rest;

      for (const { data } of split.frames) {
        subscription.signal.throwIfAborted();
        const batch = decodeBatch(data);
        cursor.received = true;
        cursor.after = batch.reduce((max, event) => Math.max(max, event.sequence), cursor.after);
        subscription.onBatch(batch);
      }
    }
  } finally {
    // Malformed frames and callback failures must also close the HTTP response.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function pause(ms: number, signal: AbortSignal) {
  if (!signal.aborted) {
    const wake = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    await new Promise<void>((resolve) =>
      wake.addEventListener("abort", () => resolve(), { once: true }),
    );
  }
}

function unreachable(signal?: AbortSignal): never {
  signal?.throwIfAborted();
  throw new BackendError("unreachable");
}

export function localHttpBackend(options: LocalHttpOptions): LoopyBackend {
  const headers: Record<string, string> = options.token
    ? { Authorization: `Bearer ${options.token}` }
    : {};

  const wait = options.pause ?? pause;

  function request(url: string, init: RequestInit, signal?: AbortSignal) {
    return fetch(`${options.baseUrl}${url}`, {
      ...init,
      signal,
      headers: { ...headers, ...init.headers },
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    }).catch(() => unreachable(signal));
  }

  async function call<K extends RouteName>(
    name: K,
    input: ApiInput<K>,
    signal?: AbortSignal,
  ): Promise<ApiResult<K>> {
    const route = routes[name];
    const { url, ...init } = routeRequest(route, input);
    const response = await request(url, init, signal);
    const text = await response.text().catch(() => unreachable(signal));
    const outcome = decodeRouteResponse(route, response.status, text);

    if (outcome.kind !== "ok") {
      throw failure(route.path, response.status, outcome);
    }

    return outcome.value;
  }

  async function follow(
    subscription: EventSubscription,
    cursor: Cursor,
  ): Promise<StreamEnd | "dropped"> {
    const { epoch, signal, onState } = subscription;

    const url = routeUrl(routes.events, {
      query: { after: cursor.after, epoch, watch: "dashboard" },
    });

    const response = await request(url, { headers: { Accept: "text/event-stream" } }, signal);

    if (!response.ok || response.body === null) {
      const text = await response.text().catch(() => unreachable(signal));
      const outcome = decodeRouteResponse(routes.events, response.status, text);
      const error = failure(routes.events.path, response.status, outcome);

      if (error.code === "stale_cursor") {
        return "reset";
      }

      throw error;
    }

    onState("live");
    await readBatches(response.body, cursor, subscription);

    return signal.aborted ? "aborted" : "dropped";
  }

  async function events(subscription: EventSubscription): Promise<StreamEnd> {
    const { signal, onState } = subscription;
    const cursor = { after: subscription.after, received: false };
    let delay: number = RETRY_MS.first;

    onState("connecting");

    while (!signal.aborted) {
      try {
        cursor.received = false;
        const end = await follow(subscription, cursor);

        if (end !== "dropped") {
          return end;
        }
      } catch (error) {
        if (signal.aborted) {
          break;
        }

        if (error instanceof BackendError && error.code !== "unreachable") {
          onState("stale");
          throw error;
        }
      }

      if (cursor.received) {
        delay = RETRY_MS.first;
      }

      onState("reconnecting");
      await wait(delay, signal);
      delay = Math.min(delay * 2, RETRY_MS.max);
    }

    return "aborted";
  }

  return { call, events };
}
