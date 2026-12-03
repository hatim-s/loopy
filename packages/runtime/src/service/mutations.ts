import { cleanupRefusal, isTerminalRun, type Json, runningRefusal } from "@loopy/contract";
import {
  cancelledNodeRun,
  executionKeyString,
  isPendingWait,
  type RunRecord,
  type StoreEffect,
  withLease,
} from "@loopy/core";
import { Effect } from "effect";
import type { ServiceContext } from "./context";
import { requireDefinition } from "./definition";
import { ServiceError } from "./error";
import { validateDefinitionInput } from "./input";
import type { RunViews } from "./run-views";

function cancelRefusal(run: RunRecord) {
  if (run.status === "paused" || run.status === "pausing") {
    return new ServiceError("not_claimable", "Resume the run before cancelling it.");
  }

  return isTerminalRun(run.status) ? new ServiceError("not_claimable") : null;
}

export function makeRunOperations(context: ServiceContext, { view }: RunViews) {
  const { store, now, requireRun } = context;

  const startRun = Effect.fn("mutations.startRun")(function* (
    slug: string,
    input: Json,
    workspace: string,
  ) {
    const saved = yield* requireDefinition(yield* context.registry(workspace), slug);
    const validated = yield* validateDefinitionInput(saved, input);

    const createdAt = yield* now;

    const run: RunRecord = {
      id: crypto.randomUUID(),
      slug,
      input: validated,
      workspace: yield* context.canonicalWorkspace(workspace),
      revision: saved.revision,
      status: "queued",
      createdAt,
      updatedAt: createdAt,
    };

    yield* store.createRun(run);

    return yield* view(run);
  });

  const claim = Effect.fn("mutations.claim")(function* (id: string, token: string) {
    const refusal = cancelRefusal(yield* requireRun(id));

    if (refusal) {
      return yield* Effect.fail(refusal);
    }

    return yield* store.claim(id, token).pipe(
      Effect.catchTag("OwnershipError", () =>
        Effect.gen(function* () {
          const current = yield* requireRun(id);
          const owner = current.owner;
          const error = cancelRefusal(current);

          return yield* Effect.fail(
            error ??
              new ServiceError(
                "owned_elsewhere",
                owner
                  ? `Run '${id}' is owned by PID ${owner.pid} on ${owner.host}. Stop its runner before retrying.`
                  : `Run '${id}' changed ownership. Try cancelling it again.`,
              ),
          );
        }),
      ),
      Effect.catchTag("StorageError", (error) =>
        error.reason === "rejected"
          ? Effect.gen(function* () {
              const current = yield* store.getRun(id);

              if (current && isTerminalRun(current.status)) {
                return yield* Effect.fail(new ServiceError("not_claimable"));
              }

              return yield* Effect.fail(error);
            })
          : Effect.fail(error),
      ),
    );
  });

  const resumeRun = Effect.fn("mutations.resumeRun")(function* (id: string) {
    const code = yield* store.wakeRun(id, yield* now);

    if (code === "owned_elsewhere" && (yield* requireRun(id)).status === "pausing") {
      return yield* Effect.fail(
        new ServiceError(
          code,
          `Run '${id}' is pausing. Resume it after its admitted work finishes.`,
        ),
      );
    }

    if (code) {
      return yield* Effect.fail(new ServiceError(code));
    }

    return yield* view(yield* requireRun(id));
  });

  const pauseRun = Effect.fn("mutations.pauseRun")(function* (id: string) {
    const code = yield* store.pauseRun(id);

    if (code === "not_claimable") {
      return yield* Effect.fail(
        new ServiceError(code, `Run '${id}' has finished and cannot be stopped.`),
      );
    }

    if (code) {
      return yield* Effect.fail(new ServiceError(code));
    }

    return yield* view(yield* requireRun(id));
  });

  const cancellableNodes = Effect.fn("mutations.cancellableNodes")(function* (id: string) {
    const nodes = yield* store.getNodeRuns(id);

    // An unstarted run has nothing to clean up, so its graph is never read.
    const refusal =
      runningRefusal(nodes) ??
      (nodes.length === 0 ? null : cleanupRefusal((yield* context.runGraph(id)).graph));

    if (refusal !== null) {
      return yield* Effect.fail(new ServiceError("not_claimable", refusal));
    }

    return nodes;
  });

  const cancelRun = Effect.fn("mutations.cancelRun")(function* (id: string) {
    const refusal = cancelRefusal(yield* requireRun(id));

    if (refusal) {
      return yield* Effect.fail(refusal);
    }

    yield* cancellableNodes(id);
    yield* withLease(
      { claim, release: (runId, token) => store.release(runId, token) },
      id,
      (token) =>
        Effect.gen(function* () {
          const nodes = yield* cancellableNodes(id);
          const at = yield* now;

          const effects: StoreEffect[] = nodes.flatMap((node) => {
            const nodeRun = cancelledNodeRun(node, at);

            return nodeRun === null ? [] : [{ kind: "write_node_run", nodeRun }];
          });

          effects.push({ kind: "finish_run", outcome: { status: "cancelled" }, at });
          const result = yield* store.apply({ runId: id, token, effects, settleCount: 0 });

          if (result === "pausing") {
            return yield* Effect.fail(
              new ServiceError("not_claimable", "The run is pausing. Resume it before cancelling."),
            );
          }
        }),
    );

    return yield* view(yield* requireRun(id));
  });

  const resolveNamedHook = Effect.fn("mutations.resolveNamedHook")(function* (
    id: string,
    name: string,
    payload: Json,
  ) {
    const run = yield* requireRun(id);
    const at = yield* now;
    const named = (yield* store.getWaits(id)).filter((wait) => wait.name === name);

    const nodes = new Map(
      (named.length === 0 ? [] : yield* store.getNodeRuns(id)).map((node) => [
        executionKeyString(node.key),
        node,
      ]),
    );

    const waits = named.filter((wait) =>
      isPendingWait({ wait, node: nodes.get(executionKeyString(wait.executionKey)), run, at }),
    );

    if (waits.length > 1) {
      return yield* Effect.fail(
        new ServiceError(
          "bad_request",
          "More than one pending wait has this name. Resolve a specific hook token.",
        ),
      );
    }

    const wait = waits[0];

    if (!wait) {
      return yield* Effect.fail(new ServiceError("unknown_hook"));
    }

    return yield* resolveHook(wait.token, payload);
  });

  const resolveHook = Effect.fn("mutations.resolveHook")(function* (token: string, payload: Json) {
    const result = yield* store.resolveWait({ token, payload, at: yield* now });

    if (result.kind === "rejected") {
      return yield* Effect.fail(new ServiceError(result.code, result.message));
    }

    return yield* view(yield* requireRun(result.runId));
  });

  return { startRun, pauseRun, resumeRun, cancelRun, resolveNamedHook, resolveHook };
}

export type RunOperations = ReturnType<typeof makeRunOperations>;
