import type { RuntimeEvent } from "@loopy/core";
import type { Schema } from "effect";
import type { routes } from "./api";
import { eventPreview, previewRun } from "./derive";

export type EventsQuery = Schema.Schema.Type<typeof routes.events.query>;

// A filtered transaction can end after its last visible event.
export type EventBatch = { cursor: number; events: RuntimeEvent[] };

// Filtering may hide both ends of a committed transaction. Readers still advance past all of it.
export type TransactionRange = { first: number; cursor: number };

export type EventListener = (events: RuntimeEvent[], range?: TransactionRange) => void;

export function selectEvents(
  transaction: RuntimeEvent[],
  { runId, watch }: Pick<EventsQuery, "watch" | "runId">,
) {
  if (runId === undefined && (watch === undefined || watch === "dashboard")) {
    return transaction;
  }

  return transaction.filter((event) => {
    if (runId !== undefined && event.runId !== runId) {
      return false;
    }

    if (watch === "status" || watch === "logs") {
      return event.entity === "run" || (watch === "logs" && event.entity === "log");
    }

    return true;
  });
}

// Remove large fields before copying a transaction for each live reader.
export function streamPreviews(events: RuntimeEvent[], watch: EventsQuery["watch"]) {
  const payload = watch === "logs" || watch === "status" ? "omit" : undefined;

  return selectEvents(events, { watch }).map((event) => {
    switch (event.entity) {
      case "run":
        return { ...event, record: previewRun(event.record, payload) };
      case "log":
      case "node":
        return eventPreview(event, watch === "dashboard");
      default:
        return event;
    }
  });
}

// Artifact validation and SSE framing run only where artifacts are stored and events are served.
export {
  CompiledHashError,
  CompiledValidationError,
  validateCompiled,
} from "./compiled-validation";

export { DASHBOARD_NODE_BYTES } from "./derive";

export { eventFrame } from "./sse";
