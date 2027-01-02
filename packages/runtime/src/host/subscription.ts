import { type Store, wakeTargets } from "@loopy/core";
import { Effect } from "effect";

export const subscribeWake = (store: Store, runId: string | null, wake: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      store.subscribeWake
        ? store.subscribeWake(runId, wake)
        : store.subscribe((events) => {
            if (events.some((event) => wakeTargets(event).includes(runId))) {
              wake();
            }
          }),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  ).pipe(Effect.asVoid);
