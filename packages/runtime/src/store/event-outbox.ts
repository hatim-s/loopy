import type { RuntimeEvent } from "@loopy/core";
import { Effect } from "effect";

type Listener = (events: RuntimeEvent[]) => void;

function control(entity: RuntimeEvent["entity"]) {
  return entity === "run" || entity === "hook" || entity === "schedule";
}

// Delivery runs after commit. A listener failure must not turn a committed write into a storage
// error, so a throwing listener is logged and unsubscribed instead of being called again.
export class EventListeners {
  private readonly all = new Set<Listener>();
  private readonly control = new Set<Listener>();

  wants(entity: RuntimeEvent["entity"]) {
    return this.all.size > 0 || (this.control.size > 0 && control(entity));
  }

  subscribe(listener: Listener, scope?: "control"): () => void {
    const listeners = scope === "control" ? this.control : this.all;
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  }

  publish(events: RuntimeEvent[]): void {
    if (events.length === 0) {
      return;
    }

    // One copy per commit detaches listeners from the writer's records. Listeners only read it.
    const delivered = structuredClone(events);

    const selected =
      this.all.size > 0 && this.control.size > 0
        ? delivered.filter((event) => control(event.entity))
        : delivered;

    this.deliver(this.all, delivered);

    if (selected.length > 0) {
      this.deliver(this.control, selected);
    }
  }

  private deliver(listeners: Set<Listener>, delivered: RuntimeEvent[]) {
    for (const listener of listeners) {
      try {
        listener(delivered);
      } catch (cause) {
        listeners.delete(listener);
        Effect.runSync(
          Effect.logError("A store event listener threw and was unsubscribed.", cause),
        );
      }
    }
  }
}
