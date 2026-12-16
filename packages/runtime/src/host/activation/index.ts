import { type Executor, type Graph, type Store, withLease } from "@loopy/core";
import type { EngineEvent } from "@loopy/core/engine";
import { Effect } from "effect";
import { withHeartbeat } from "../heartbeat";
import { clockIso } from "../helpers";
import { commitTurn, type TurnOptions } from "../turn";
import { makeActivationWork } from "./work";

export type ActivationOptions = { store: Store; executor: Executor; runId: string; graph: Graph };

function drive(options: ActivationOptions, turn: TurnOptions) {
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
              while (true) {
                const { disposition, work: next, deadline } = yield* commitTurn(turn, event);

                if (disposition.kind === "finished") {
                  return disposition.outcome;
                }

                if (disposition.kind === "suspended") {
                  return { status: "suspended" } as const;
                }

                if (disposition.kind === "pausing") {
                  if (!(yield* work.hasAdmittedWork)) {
                    return { status: "paused" } as const;
                  }
                } else {
                  yield* work.dispatch(next, deadline);
                }

                event = yield* work.next;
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
      drive(options, { store, graph, runId, token, input: run.input }),
    ),
  );
}
