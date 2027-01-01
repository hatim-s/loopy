import { realpath } from "node:fs/promises";
import { type ExecutionSpec, specBundleHash } from "@loopy/core";
import { Effect } from "effect";
import { secretRedactor } from "../os";
import { executionError, type WorkerOptions } from "./worker-protocol";

const pathOf = (path: string) =>
  Effect.tryPromise({
    try: () => realpath(path),
    catch: executionError,
  });

/** Resolve inputs before claiming. Missing artifacts must not consume an execution attempt. */
export const prepareExecution = Effect.fn("ExecutionWorker.prepare")(function* (
  options: WorkerOptions,
  spec: ExecutionSpec,
) {
  const { env } = options;
  const home = yield* pathOf(options.home);
  const workspace = yield* pathOf(options.workspace);

  const hash = specBundleHash(spec);
  const source = hash === undefined ? undefined : options.bundles[hash];

  if (hash !== undefined && source === undefined) {
    return yield* executionError(
      new Error("Execution bundle was not supplied. Save the loopy again."),
    );
  }

  return {
    env,
    redact: secretRedactor(Object.values(env)),
    home,
    workspace,
    bundle: source === undefined ? undefined : yield* pathOf(source),
  };
});

export type PreparedExecution = Effect.Success<ReturnType<typeof prepareExecution>>;
