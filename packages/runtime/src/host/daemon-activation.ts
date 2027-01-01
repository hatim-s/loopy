import {
  errorMessage,
  OwnershipError,
  type RunOutcome,
  type RunRecord,
  type Store,
  withLease,
} from "@loopy/core";
import { Cause, Data, Deferred, Effect, type Scope } from "effect";
import { type ActivationOptions, activate } from "./activation";
import { causeOnlyInstanceOf, clockIso } from "./helpers";

export class PreparationError extends Data.TaggedError("PreparationError")<{ cause: unknown }> {}

export type Prepare = (
  run: RunRecord,
) => Effect.Effect<Pick<ActivationOptions, "graph" | "executor">, PreparationError, Scope.Scope>;

type Options = {
  store: Store;
  prepare: Prepare;
  stopping: Deferred.Deferred<void>;
  report: (cause: Cause.Cause<unknown>, run: RunRecord) => Effect.Effect<void>;
};

// A run that cannot be prepared fails durably, so the daemon does not retry it forever.
function failPreparation(store: Store, run: RunRecord, preparation: PreparationError) {
  const outcome: RunOutcome = { status: "failed", error: errorMessage(preparation.cause) };

  return withLease(store, run.id, (token, claimed) =>
    Effect.flatMap(clockIso, (at) =>
      store.apply({
        runId: run.id,
        token,
        effects: [{ kind: "finish_run", outcome, at }],
        // A cancelling run cannot be stopped without its graph, so it fails with the diagnostic.
        cancelling: claimed.status === "cancelling",
      }),
    ),
  );
}

/** Returns whether the activation made progress. Claim contention between daemons is expected. */
export function activateRun(options: Options, run: RunRecord) {
  const report = (cause: Cause.Cause<unknown>) => options.report(cause, run);

  return Effect.gen(function* () {
    if (Deferred.isDoneUnsafe(options.stopping)) {
      return false;
    }

    // Only a lone preparation failure is a business failure. Interruption and defects propagate.
    const prepared = yield* options.prepare(run).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const reason = cause.reasons[0];

          if (cause.reasons.length !== 1 || !reason || !Cause.isFailReason(reason)) {
            return yield* Effect.failCause(cause);
          }

          yield* failPreparation(options.store, run, reason.error).pipe(
            Effect.ensuring(report(Cause.fail(reason.error))),
          );
        }),
      ),
    );

    if (prepared) {
      yield* activate({
        ...prepared,
        store: options.store,
        runId: run.id,
        stopping: options.stopping,
      });
    }

    return true;
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) => {
      if (Cause.hasInterrupts(cause)) {
        return Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : report(cause).pipe(Effect.andThen(Effect.failCause(cause)));
      }

      return causeOnlyInstanceOf(cause, OwnershipError)
        ? Effect.succeed(false)
        : report(cause).pipe(Effect.as(false));
    }),
  );
}
