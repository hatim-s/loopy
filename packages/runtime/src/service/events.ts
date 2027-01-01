import { SSE_CONNECTED, SSE_HEARTBEAT } from "@loopy/contract";
import {
  type EventBatch,
  type EventListener,
  type EventsQuery,
  eventFrame,
  selectEvents,
  type TransactionRange,
} from "@loopy/contract/server";
import type { RuntimeEvent, StorageError, Store } from "@loopy/core";
import { Effect } from "effect";
import { ServiceError } from "./error";
import type { Service } from "./service";

export type EventReader = Pick<
  Store,
  "oldestEventSequence" | "eventCursor" | "events" | "transactionEvents"
> & {
  subscribe(listener: EventListener, query?: EventsQuery): () => void;
  eventBatch?(query: EventsQuery): Effect.Effect<EventBatch | undefined, StorageError>;
};

type EventService = Pick<Service, "events">;

// A full queue is normal while a reader drains; two seconds without a pull is a reader that stopped.
const STALLED_READER_MS = 2000;

const ENCODER = new TextEncoder();

export const eventStream = Effect.fn("events.eventStream")(function* (
  store: EventReader,
  service: EventService,
  request: EventsQuery,
  signal: AbortSignal,
) {
  const query = { ...request };
  const initial = yield* readBatch(store, query);
  const feed = new EventFeed(store, service, query, signal, initial);

  const stream = new ReadableStream<Uint8Array>(
    {
      start: (controller) => feed.start(controller),
      pull: () => feed.pull(),
      cancel: () => feed.close(),
    },
    new CountQueuingStrategy({ highWaterMark: 1 }),
  );

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

class EventFeed {
  private cursor: number;
  private closed = false;
  private pending = false;
  private dirty = false;
  private drained?: () => void;
  private stalled?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private controller?: ReadableStreamDefaultController<Uint8Array>;

  constructor(
    private readonly store: EventReader,
    private readonly service: EventService,
    private readonly query: EventsQuery,
    private readonly signal: AbortSignal,
    private next: EventBatch | undefined,
  ) {
    this.cursor = query.after;
  }

  start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    this.controller = controller;
    controller.enqueue(ENCODER.encode(SSE_CONNECTED));
    this.unsubscribe = this.store.subscribe(this.enqueue, this.query);

    this.heartbeat = setInterval(() => {
      if ((controller.desiredSize ?? 0) > 0) {
        controller.enqueue(ENCODER.encode(SSE_HEARTBEAT));
      }
    }, 15_000);
    this.signal.addEventListener("abort", this.abort, { once: true });

    if (this.signal.aborted) {
      this.abort();
    } else {
      this.enqueue();
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.next = undefined;
    this.pull();
    clearInterval(this.heartbeat);
    this.unsubscribe?.();
    this.signal.removeEventListener("abort", this.abort);
  }

  private readonly abort = () => {
    if (this.closed) {
      return;
    }

    this.close();
    this.controller?.close();
  };

  pull(): void {
    clearTimeout(this.stalled);
    this.drained?.();
    this.drained = undefined;
  }

  private async send(text: string): Promise<void> {
    const controller = this.controller;

    if (this.closed || !controller) {
      return;
    }

    // One queued and one pending transaction bound memory without splitting large frames.
    while (!this.closed && (controller.desiredSize ?? 0) <= 0) {
      await new Promise<void>((resolve) => {
        this.drained = resolve;
        this.stalled = setTimeout(() => {
          this.close();
          controller.error(new Error("SSE client fell behind. Reconnect from the last event ID."));
        }, STALLED_READER_MS);
      });
    }

    if (!this.closed) {
      controller.enqueue(ENCODER.encode(text));
    }
  }

  private readonly enqueue = (batch?: RuntimeEvent[], range?: TransactionRange) => {
    if (this.closed) {
      return;
    }

    // A range guarantees a private, already filtered batch. A shared notification
    // can change under another listener, so replay it from the durable cursor.
    if (!this.pending && batch && range?.first === this.cursor + 1) {
      if (batch.length === 0) {
        this.cursor = range.cursor;

        return;
      }

      this.next = { cursor: range.cursor, events: batch };
    } else {
      this.dirty = true;
    }

    if (!this.pending) {
      this.pending = true;
      queueMicrotask(() => void this.flush());
    }
  };

  private async flush(): Promise<void> {
    try {
      if (this.next && !this.closed) {
        const batch = this.next;
        this.next = undefined;
        await this.deliver(batch);
      }

      while (this.dirty && !this.closed) {
        this.dirty = false;

        const batch = await Effect.runPromise(
          readBatch(this.store, { ...this.query, after: this.cursor }),
        );

        this.dirty ||= batch.cursor > this.cursor;
        await this.deliver(batch);
      }
    } catch (error) {
      if (!this.closed) {
        this.close();
        this.controller?.error(error);
      }
    } finally {
      this.pending = false;
    }
  }

  private async deliver({ cursor, events: batch }: EventBatch): Promise<void> {
    this.cursor = cursor;

    if (batch.length > 0 && !this.closed) {
      const events = await Effect.runPromise(this.service.events(batch, this.query.watch));

      await this.send(eventFrame(this.cursor, events));
    }
  }
}

const readBatch = Effect.fn("events.readBatch")(function* (store: EventReader, query: EventsQuery) {
  if (store.eventBatch) {
    const batch = yield* store.eventBatch(query);

    return batch ?? (yield* Effect.fail(new ServiceError("stale_cursor")));
  }

  const { cursor, epoch } = yield* store.eventCursor();
  const { after } = query;
  const [first] = yield* store.events(after, 1);
  // Check retention after the read so a concurrent prune cannot silently skip a transaction.
  const oldest = yield* store.oldestEventSequence();

  if (
    epoch !== query.epoch ||
    after > cursor ||
    after < (oldest === undefined ? cursor : oldest - 1)
  ) {
    return yield* Effect.fail(new ServiceError("stale_cursor"));
  }

  if (!first) {
    return { cursor: after, events: [] };
  }

  const transaction = yield* store.transactionEvents(first.txn, 0);

  if (transaction[0]?.sequence !== first.sequence) {
    return yield* Effect.fail(new ServiceError("stale_cursor"));
  }

  return {
    cursor: transaction.at(-1)?.sequence ?? after,
    events: selectEvents(transaction, query),
  };
});
