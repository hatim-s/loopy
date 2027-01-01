import { type Executor, type Graph, type Store, withLease } from "@loopy/core";
import type { EngineEvent } from "@loopy/core/engine";
import { Deferred, Effect } from "effect";
import { withHeartbeat } from "../heartbeat";
import { clockIso } from "../helpers";
import { commitTurn, type TurnOptions, type TurnSnapshot } from "../turn";
import { makeActivationWork } from "./work";

export type ActivationOptions = {
  store: Store;
  executor: Executor;
  runId: string;
  graph: Graph;
  /** Completes when the host shuts down. The run then finishes admitted work and releases. */
  stopping?: Deferred.Deferred<void>;
};

/**
 * A fenced first turn retries as run_started so it still dispatches rehydrated
 * attempts for reconciliation. The fence carries the new cancellation state.
 */
function afterCancelFence(fenced: EngineEvent) {
  return Effect.map(
    clockIso,
    (at): EngineEvent =>
      fenced.kind === "run_started"
        ? { kind: "run_started", at }
        : { kind: "cancel_requested", at },
  );
}

function drive(options: ActivationOptions, turn: TurnOptions, cancelling: boolean) {
  return Effect.scoped(
    Effect.gen(function* () {
      let event: EngineEvent = {
        kind: "run_started",
        at: yield* clockIso,
      };

      const work = yield* makeActivationWork({ ...options, token: turn.token });

      return yield* Effect.acquireUseRelease(
        Effect.succeed(work),
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              let previous: TurnSnapshot = { cancelling };

              while (true) {
                const {
                  disposition,
                  work: next,
                  deadline,
                  snapshot,
                } = yield* commitTurn(turn, event, previous);

                previous = snapshot;

                if (disposition.kind === "finished") {
                  return disposition.outcome;
                }

                if (disposition.kind === "cancelling") {
                  event = yield* afterCancelFence(event);
                  continue;
                }

                if (disposition.kind === "suspended") {
                  return { status: "suspended" } as const;
                }

                const stopping =
                  options.stopping !== undefined && Deferred.isDoneUnsafe(options.stopping);

                // A stopping host persists completions but dispatches nothing new. A node this
                // turn wrote as running is dispatched for the first time by the next host.
                if (disposition.kind === "pausing" || stopping) {
                  yield* work.dispatch(
                    next.filter((item) => item.kind === "abort"),
                    null,
                  );

                  if (!(yield* work.hasAdmittedWork)) {
                    return {
                      status: disposition.kind === "pausing" ? "paused" : "released",
                    } as const;
                  }
                } else {
                  yield* work.dispatch(next, deadline);
                }

                // A cancelling run never suspends, so it may wait here with nothing in flight.
                event = yield* work.next(snapshot.cancelling);
              }
            }),
          ),
        (owned, primary) => owned.checkCleanup(primary),
      );
    }),
  );
}

export function activate(options: ActivationOptions) {
  const { store, runId, graph } = options;

  return withLease(store, runId, (token, run) =>
    withHeartbeat(
      store,
      runId,
      token,
      drive(options, { store, graph, runId, token, input: run.input }, run.status === "cancelling"),
    ),
  );
}
