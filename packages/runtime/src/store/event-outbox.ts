import { type EventListener, type EventsQuery, streamPreviews } from "@loopy/contract/server";
import { type RuntimeEvent, type RuntimeEventChange, wakeTargets } from "@loopy/core";
import { Effect } from "effect";

// Match replay and isolate each listener, including proxies that structuredClone rejects.
function copyEvents(events: RuntimeEvent[]): RuntimeEvent[] {
  return events.length ? JSON.parse(JSON.stringify(events)) : [];
}

// Listener failures after commit cannot roll back the write.
function deliver<A>(listeners: Set<A>, send: (listener: A) => void) {
  // Subscriptions added during delivery start on the next commit.
  for (const listener of [...listeners]) {
    if (!listeners.has(listener)) {
      continue;
    }

    try {
      send(listener);
    } catch (cause) {
      listeners.delete(listener);
      Effect.runSync(Effect.logError("A store event listener threw and was unsubscribed.", cause));
    }
  }
}

export class EventListeners {
  private readonly listeners = new Set<{ listener: EventListener; query?: EventsQuery }>();
  private readonly wakes = new Map<string | null, Set<() => void>>();

  fullRunEvents() {
    for (const { query } of this.listeners) {
      if (!query) {
        return true;
      }
    }

    return false;
  }

  subscribed(change: RuntimeEventChange) {
    return (
      this.listeners.size > 0 ||
      (this.wakes.size > 0 && wakeTargets(change).some((id) => this.wakes.has(id)))
    );
  }

  subscribe(listener: EventListener, query?: EventsQuery): () => void {
    const subscription = { listener, query: query && { ...query } };
    this.listeners.add(subscription);

    return () => {
      this.listeners.delete(subscription);
    };
  }

  subscribeWake(id: string | null, wake: () => void) {
    const listeners = this.wakes.get(id) ?? new Set<() => void>();
    listeners.add(wake);
    this.wakes.set(id, listeners);

    return () => {
      if (listeners.delete(wake) && listeners.size === 0) {
        this.wakes.delete(id);
      }
    };
  }

  publish(events: RuntimeEvent[]): void {
    if (events.length === 0) {
      return;
    }

    const previews = new Map<EventsQuery["watch"], RuntimeEvent[]>();

    // A wake callback may register a new reader. It must never see a batch retained only for wakes.
    deliver(this.listeners, ({ listener, query }) => {
      if (!query) {
        listener(copyEvents(events));

        return;
      }

      const { runId, watch } = query;
      let batch = previews.get(watch);

      if (!batch) {
        batch = streamPreviews(events, watch);
        previews.set(watch, batch);
      }

      const visible = runId === undefined ? batch : batch.filter((event) => event.runId === runId);
      listener(copyEvents(visible), {
        first: events[0]!.sequence,
        cursor: events[events.length - 1]!.sequence,
      });
    });

    if (this.wakes.size) {
      for (const id of new Set(events.flatMap(wakeTargets))) {
        const listeners = this.wakes.get(id);

        if (listeners) {
          deliver(listeners, (wake) => wake());

          if (this.wakes.get(id)?.size === 0) {
            this.wakes.delete(id);
          }
        }
      }
    }
  }
}
