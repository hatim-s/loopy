import type { Json } from "@loopy/contract";
import { executionKeyString, isPendingWait, type RunRecord } from "@loopy/core";
import { Effect } from "effect";
import type { ServiceContext } from "./context";
import { requireDefinition } from "./definition";
import { ServiceError } from "./error";
import { requireSecrets, validateDefinitionInput } from "./input";
import type { RunViews } from "./run-views";

export function makeRunOperations(context: ServiceContext, { view }: RunViews) {
  const { store, now, requireRun } = context;

  const startRun = Effect.fn("mutations.startRun")(function* (
    slug: string,
    input: Json,
    workspace: string,
  ) {
    const saved = yield* requireDefinition(yield* context.registry(), slug);
    const validated = yield* validateDefinitionInput(saved, input);
    const runWorkspace = yield* context.runWorkspace(workspace, saved.graph.meta.mode);
    yield* requireSecrets(context.secrets, saved);

    const createdAt = yield* now;

    const run: RunRecord = {
      id: crypto.randomUUID(),
      slug,
      input: validated,
      workspace: runWorkspace,
      revision: saved.revision,
      status: "queued",
      createdAt,
      updatedAt: createdAt,
    };

    yield* store.createRun(run);

    return yield* view(run);
  });

  const resumeRun = Effect.fn("mutations.resumeRun")(function* (id: string) {
    const code = yield* store.wakeRun(id, yield* now);

    if (code === "not_claimable" && (yield* requireRun(id)).status === "cancelling") {
      return yield* Effect.fail(
        new ServiceError(code, `Run '${id}' is cancelling and cannot be resumed.`),
      );
    }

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
      const cancelling = (yield* requireRun(id)).status === "cancelling";

      return yield* Effect.fail(
        new ServiceError(
          code,
          cancelling
            ? `Run '${id}' is cancelling and cannot be paused.`
            : `Run '${id}' has finished and cannot be stopped.`,
        ),
      );
    }

    if (code) {
      return yield* Effect.fail(new ServiceError(code));
    }

    return yield* view(yield* requireRun(id));
  });

  const cancelRun = Effect.fn("mutations.cancelRun")(function* (id: string) {
    // Reports a missing run with the same guidance as every other run command.
    yield* requireRun(id);
    const request = yield* store.requestCancel(id);

    if (request.kind === "rejected") {
      return yield* Effect.fail(
        request.code === "not_claimable"
          ? new ServiceError(request.code, `Run '${id}' has finished and cannot be cancelled.`)
          : new ServiceError(request.code),
      );
    }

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
