import { lstatSync, mkdirSync, realpathSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import {
  decodeJson,
  executionKeySchema,
  executionResultSchema,
  LOCAL_MAX_REQUEST_BYTES,
} from "@loopy/contract/worker";
import {
  type ExecutionError,
  type ExecutionKey,
  type ExecutionResult,
  ExecutorError,
  errnoCode,
  executionKeyString,
  positiveInt,
} from "@loopy/core";
import { Effect, Schema } from "effect";
import { processAlive, publishExclusive, readRegularFile, writeFileAtomically } from "../os";

const identity = {
  executionKey: executionKeySchema,
  attempt: positiveInt,
};

const receiptSchema = Schema.Union([
  Schema.Struct({
    ...identity,
    kind: Schema.Literal("started"),
    pid: positiveInt,
  }),
  Schema.Struct({
    ...identity,
    kind: Schema.Literal("finished"),
    result: executionResultSchema,
  }),
]);

const decodeReceipt = decodeJson(receiptSchema);

export type LocalReceipt = typeof receiptSchema.Type;

export type AttemptIdentity = Pick<LocalReceipt, "executionKey" | "attempt">;

type FinishedLocalReceipt = Extract<LocalReceipt, { kind: "finished" }>;

// A worker that dies before publishing leaves no file event, so liveness is rechecked on a timer.
const LIVENESS_CHECK_MS = 1000;

const sync = <A>(body: () => A) =>
  Effect.try({ try: body, catch: (cause) => new ExecutorError({ operation: "receipt", cause }) });

const rejected = (message: string) =>
  Effect.fail(new ExecutorError({ operation: "receipt", cause: new Error(message) }));

// Run ids may contain dots, which must not form "." or ".." path segments.
const runSegment = (runId: string) => encodeURIComponent(runId).replaceAll(".", "%2E");

// Recheck the path on each access. Existing directories are the usual case and
// need only lstat, even when several attempts share one run directory.
function ensureDirectory(path: string) {
  const existing = lstatSync(path, { throwIfNoEntry: false });

  if (existing === undefined) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") {
        throw error;
      }
    }
  }

  if (!(existing ?? lstatSync(path)).isDirectory()) {
    throw new Error("Receipt directories must be real directories inside the daemon home.");
  }
}

export const receiptPath = (home: string, key: ExecutionKey, attempt: number) =>
  sync(() => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    let directory = realpathSync(home);

    for (const segment of [
      "receipts",
      runSegment(key.runId),
      encodeURIComponent(executionKeyString(key)),
    ]) {
      directory = join(directory, segment);
      ensureDirectory(directory);
    }

    return join(directory, `${attempt}.json`);
  });

function receiptChange(directory: string) {
  return Effect.callback<void, ExecutorError>((resume) => {
    const watcher = watch(directory);
    const timer = setTimeout(() => settle(Effect.void), LIVENESS_CHECK_MS);

    function settle(effect: Effect.Effect<void, ExecutorError>) {
      watcher.close();
      clearTimeout(timer);
      resume(effect);
    }

    watcher.on("change", () => settle(Effect.void));
    watcher.on("error", (cause) =>
      settle(Effect.fail(new ExecutorError({ operation: "receipt", cause }))),
    );

    return Effect.sync(() => {
      watcher.close();
      clearTimeout(timer);
    });
  });
}

export const CANCELLED_WHILE_RUNNING = {
  code: "uncertain",
  message:
    "Cancelled while running. The step may have had side effects. Inspect the workspace before running it again.",
} as const;

/** Only the claiming child finishes live work. A parent confirms death and rereads first. */
const WORKER_LOST: ExecutionError = {
  code: "uncertain",
  message:
    "Executor stopped with an unfinished receipt. Inspect the workspace before starting a new run.",
};

export class FilesystemReceipts {
  constructor(private readonly home: string) {}

  read = Effect.fn("FilesystemReceipts.read")(function* (
    this: FilesystemReceipts,
    identity: AttemptIdentity,
  ) {
    const path = yield* receiptPath(this.home, identity.executionKey, identity.attempt);

    const bytes = yield* sync(() => readRegularFile(path, LOCAL_MAX_REQUEST_BYTES));

    if (bytes === null) {
      return null;
    }

    const receipt = yield* sync(() => decodeReceipt(bytes.toString("utf8")));

    if (
      executionKeyString(receipt.executionKey) !== executionKeyString(identity.executionKey) ||
      receipt.attempt !== identity.attempt
    ) {
      return yield* rejected("Receipt identity does not match this execution attempt.");
    }

    return receipt;
  });

  claim = Effect.fn("FilesystemReceipts.claim")(function* (
    this: FilesystemReceipts,
    identity: AttemptIdentity,
  ) {
    const path = yield* receiptPath(this.home, identity.executionKey, identity.attempt);

    if (yield* this.publishStarted(path, { ...identity, kind: "started", pid: process.pid })) {
      return { kind: "created" as const };
    }

    const receipt = yield* this.read(identity);

    if (!receipt) {
      return yield* rejected(
        "Claimed receipt disappeared. Inspect the daemon home before retrying.",
      );
    }

    return { kind: "existing" as const, receipt };
  });

  protected publishStarted(path: string, started: LocalReceipt) {
    return sync(() => publishExclusive(path, JSON.stringify(started), 0o600));
  }

  private observeClaim = Effect.fn(function* (
    this: FilesystemReceipts,
    receipt: Extract<LocalReceipt, { kind: "started" }>,
  ) {
    if (yield* sync(() => processAlive(receipt.pid))) {
      return { kind: "started" as const };
    }

    const latest = yield* this.read(receipt);

    return latest?.kind === "finished" ? latest : { kind: "dead" as const };
  });

  private publish = Effect.fn(function* (this: FilesystemReceipts, value: FinishedLocalReceipt) {
    const path = yield* receiptPath(this.home, value.executionKey, value.attempt);
    yield* sync(() => writeFileAtomically(path, JSON.stringify(value), 0o600));

    return value;
  });

  /** Seals a started receipt whose worker died with `seal`, by default the uncertain message. */
  reconcile = Effect.fn("FilesystemReceipts.reconcile")(function* (
    this: FilesystemReceipts,
    identity: AttemptIdentity,
    seal: ExecutionError = WORKER_LOST,
  ) {
    const receipt = yield* this.read(identity);

    if (!receipt) {
      return { kind: "none" as const };
    }

    const observed = receipt.kind === "started" ? yield* this.observeClaim(receipt) : receipt;

    if (observed.kind === "finished") {
      return { kind: "finished" as const, receipt: observed, source: "stored" as const };
    }

    if (observed.kind === "started") {
      return observed;
    }

    // A copy, so a caller that changes this result cannot change the seal for later attempts.
    const result: ExecutionResult = {
      kind: "failed",
      error: { ...seal },
      exitCode: null,
      logs: [],
    };

    const finished = yield* this.publish({ kind: "finished", ...identity, result });

    return { kind: "finished" as const, receipt: finished, source: "reconciled" as const };
  });

  /** Waits for a started attempt to finish, sealing it as uncertain if its worker dies first. */
  settle = Effect.fn("FilesystemReceipts.settle")(function* (
    this: FilesystemReceipts,
    identity: AttemptIdentity,
  ) {
    const path = yield* receiptPath(this.home, identity.executionKey, identity.attempt);

    while (true) {
      const receipt = yield* this.reconcile(identity);

      if (receipt.kind === "finished") {
        return receipt.receipt;
      }

      if (receipt.kind === "none") {
        return yield* rejected(
          "Started receipt disappeared. Inspect the daemon home before retrying.",
        );
      }

      yield* receiptChange(dirname(path));
    }
  });

  finish = Effect.fn("FilesystemReceipts.finish")(function* (
    this: FilesystemReceipts,
    value: FinishedLocalReceipt,
  ): Effect.fn.Return<FinishedLocalReceipt, ExecutorError> {
    const receipt = yield* this.read(value);

    if (receipt?.kind === "finished") {
      return receipt;
    }

    if (!receipt) {
      return yield* rejected("Execution has no claimed receipt. Claim it before performing work.");
    }

    if (receipt.pid !== process.pid) {
      const observed = yield* this.observeClaim(receipt);

      if (observed.kind === "finished") {
        return observed;
      }

      if (observed.kind === "started") {
        return yield* rejected(
          "Execution worker is still alive. Reconcile its receipt before finishing.",
        );
      }
    }

    return yield* this.publish(value);
  });
}
