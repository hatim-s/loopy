import { type Executor, type Graph, type Store, withLease } from "@loopy/core";
import type { EngineEvent } from "@loopy/core/engine";
import { Deferred, Effect } from "effect";
import { withHeartbeat } from "../heartbeat";
import { clockIso } from "../helpers";
import { makeTurn, type TurnOptions } from "../turn";
import { makeActivationWork } from "./work";

export type ActivationOptions = {
  store: Store;
  executor: Executor;
  runId: string;
  graph: Graph;
  /** Completes when the host shuts down. The run then finishes admitted work and releases. */
  stopping?: Deferred.Deferred<void>;
};

const drive = Effect.fnUntraced(function* (
  options: ActivationOptions,
  turn: TurnOptions,
  claimedCancelling: boolean,
) {
  const commit = makeTurn(turn, claimedCancelling);
  const work = yield* makeActivationWork({ ...options, token: turn.token });

  const turns = Effect.gen(function* () {
    let event: EngineEvent = { kind: "run_started", at: yield* clockIso };

    while (true) {
      const { disposition, work: next, deadline, cancelling } = yield* commit(event);

      if (disposition.kind === "finished") {
        return disposition.outcome;
      }

      if (disposition.kind === "cancelling") {
        // A fenced first turn must still dispatch its rehydrated attempts for reconciliation.
        event = {
          kind: event.kind === "run_started" ? "run_started" : "cancel_requested",
          at: yield* clockIso,
        };
        continue;
      }

      if (disposition.kind === "suspended") {
        return { status: "suspended" } as const;
      }

      const stopping = options.stopping !== undefined && Deferred.isDoneUnsafe(options.stopping);
      const draining = disposition.kind === "pausing" || stopping;
      // Drain admitted work. The next host dispatches any new attempts written by this turn.
      yield* work.dispatch(next, draining);

      if (draining && !work.hasAdmittedWork) {
        return { status: disposition.kind === "pausing" ? "paused" : "released" } as const;
      }

      event = yield* work.next(cancelling, draining ? null : deadline);
    }
  });

  // Join the attempt fibers before inspecting any failure that never reached the inbox reader.
  return yield* Effect.onExit(Effect.scoped(turns), work.checkCleanup);
}, Effect.scoped);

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
