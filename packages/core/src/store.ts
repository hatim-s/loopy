import type { Effect } from "effect";
import { Data } from "effect";
import type { StoreEffect } from "./effects";
import type { AttemptLog } from "./executor";
import type { ExecutionKey, NodeRun } from "./graph";
import type { Json } from "./json";
import type {
  LogRecord,
  RunRecord,
  RuntimeEvent,
  RuntimeEventChange,
  Schedule,
  WaitRecord,
} from "./model";
import type { RateLimitResult } from "./rate-limit";

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly reason: "unavailable" | "corrupt" | "rejected";
  readonly cause: unknown;
}> {
  override get message(): string {
    const detail =
      this.cause instanceof Error ? this.cause.message : "Inspect the cause before retrying.";

    return `Storage operation '${this.operation}' failed: ${detail}`;
  }
}

export class OwnershipError extends Data.TaggedError("OwnershipError")<{ readonly runId: string }> {
  constructor(runId: string) {
    super({ runId });
  }
  override get message(): string {
    return `Run '${this.runId}' is not owned by this token. Claim the run before writing.`;
  }
}

export type WakeError = "not_found" | "owned_elsewhere" | "not_claimable";

/** A cancelled run finished at once. A cancelling run waits for a host to stop its attempts. */
export type CancelRequest =
  | { kind: "cancelled" }
  | { kind: "cancelling" }
  | { kind: "rejected"; code: WakeError };

export type WaitResolution =
  | { kind: "resolved"; runId: string }
  | { kind: "rejected"; code: "unknown_hook" | "bad_request"; message: string };

type HookSignal = { payload: Json; at: string };

export type NamedHookSignal = HookSignal & { runId: string; name: string };

type ScheduleSlot = Pick<Schedule, "workspace" | "slug" | "version" | "nextFireAt">;

// The source path is private to stored schedule work. Retained rows may have no binding.
export type ScheduledWork = Schedule & { definitionSource?: string };

export type ScheduleFailure = Pick<Schedule, "workspace" | "slug"> & {
  error: string;
  retryAt: string | null;
};

const NONE = [] as const;

const DAEMON = [null] as const;

/** A null target wakes the daemon. An active run listens under its own id. */
export function wakeTargets(event: RuntimeEventChange): readonly (string | null)[] {
  const { runId } = event;

  if (event.entity === "run" && event.kind === "cancel_requested") {
    return runId === null ? DAEMON : [null, runId];
  }

  if (
    (event.entity === "run" &&
      (event.kind === "woken" || (event.kind === "created" && event.record.status === "queued"))) ||
    (event.entity === "schedule" && event.kind === "saved")
  ) {
    return DAEMON;
  }

  if (
    runId !== null &&
    ((event.entity === "hook" && event.kind === "resolved") ||
      (event.entity === "run" && event.kind === "pause_requested"))
  ) {
    return [runId];
  }

  return NONE;
}

export interface Store {
  getWaits(runId: string): Effect.Effect<WaitRecord[], StorageError>;
  resolveWait(options: HookSignal & { token: string }): Effect.Effect<WaitResolution, StorageError>;
  /** Resolve a unique pending name under the same lock as its token. */
  resolveNamedWait?(options: NamedHookSignal): Effect.Effect<WaitResolution, StorageError>;
  wakeRun(runId: string, at: string): Effect.Effect<WakeError | undefined, StorageError>;
  pauseRun(runId: string): Effect.Effect<WakeError | undefined, StorageError>;
  /**
   * Cancels a run that never started, or marks any other unfinished run `cancelling` for a host
   * to stop its attempts and run finally cleanup. Repeating the request changes nothing.
   */
  requestCancel(runId: string): Effect.Effect<CancelRequest, StorageError>;
  recoverPauses(): Effect.Effect<void, StorageError>;
  oldestEventSequence(): Effect.Effect<number | undefined, StorageError>;
  transactionEvents(txn: string, after: number): Effect.Effect<RuntimeEvent[], StorageError>;
  events(after: number, limit: number): Effect.Effect<RuntimeEvent[], StorageError>;
  epoch(): Effect.Effect<string, StorageError>;
  eventCursor(): Effect.Effect<{ cursor: number; epoch: string }, StorageError>;
  pruneEvents(now: string): Effect.Effect<number, StorageError>;
  /**
   * Delivers each non-empty batch after it commits through this store instance. Writes from
   * another connection are not observed; the daemon is the only writer of a local home.
   */
  subscribe(listener: (events: RuntimeEvent[]) => void): () => void;
  subscribeWake?(runId: string | null, wake: () => void): () => void;
  acquireRateLimit(
    key: string,
    count: number,
    windowMs: number,
    now: string,
  ): Effect.Effect<RateLimitResult, StorageError>;
  readonly leaseMs: number;
  /** True when the run's owner has lost its lease, so a resume or cancel may claim the run. */
  ownerStale(run: RunRecord, now: string): boolean;
  createRun(run: RunRecord): Effect.Effect<void, StorageError>;
  getRun(id: string): Effect.Effect<RunRecord | undefined, StorageError>;
  claim(runId: string, token: string): Effect.Effect<RunRecord, StorageError | OwnershipError>;
  heartbeat(runId: string, token: string): Effect.Effect<boolean, StorageError>;
  release(runId: string, token: string): Effect.Effect<void, StorageError | OwnershipError>;
  getNodeRun(key: ExecutionKey): Effect.Effect<NodeRun | undefined, StorageError>;
  getNodeRuns(runId: string): Effect.Effect<NodeRun[], StorageError>;
  apply(batch: {
    runId: string;
    token: string;
    effects: StoreEffect[];
    /** A local turn may commit only this prefix when a pause or cancel wins the write race. */
    settleCount?: number;
    /** The turn saw the run cancelling. A turn that did not commits only its settlement. */
    cancelling?: boolean;
  }): Effect.Effect<"applied" | "pausing" | "cancelling", StorageError | OwnershipError>;
  /** Appends a batch to an admitted attempt while its owner still holds the run. */
  appendAttemptLogs(batch: {
    executionKey: ExecutionKey;
    attempt: number;
    token: string;
    index: number;
    logs: readonly AttemptLog[];
    at: string;
  }): Effect.Effect<void, StorageError | OwnershipError>;
  getLogs(runId: string, after?: number, limit?: number): Effect.Effect<LogRecord[], StorageError>;
  /** The `limit` earliest runs a host may activate now. A host asks for no more than it can start. */
  dueRuns(now: string, limit: number): Effect.Effect<RunRecord[], StorageError>;
  nextWakeAt(): Effect.Effect<string | undefined, StorageError>;
  nextScheduleAt(): Effect.Effect<string | undefined, StorageError>;
  putSchedule(schedule: Omit<ScheduledWork, "version">): Effect.Effect<Schedule, StorageError>;
  /** Enabling without an explicit deadline computes the next slot from the stored cron and clock. */
  setScheduleEnabled(
    options: Pick<Schedule, "workspace" | "slug" | "enabled"> & {
      nextFireAt?: string;
    },
  ): Effect.Effect<Schedule, StorageError>;
  listSchedules(): Effect.Effect<Schedule[], StorageError>;
  deleteSchedule(workspace: string, slug: string): Effect.Effect<void, StorageError>;
  dueSchedules(now: string, limit: number): Effect.Effect<ScheduledWork[], StorageError>;
  /** Fences on the observed slot; the store derives the fire key from it. */
  fireSchedule(options: {
    schedule: ScheduleSlot;
    next: string;
    run: RunRecord;
  }): Effect.Effect<boolean, StorageError>;
  /** Advances past a missed slot without a run, with the same slot fence as fireSchedule. */
  skipSchedule(options: {
    schedule: ScheduleSlot;
    next: string;
  }): Effect.Effect<boolean, StorageError>;
  /** Fences on the observed slot. A null retry disables it until it is saved or enabled again. */
  failSchedule(options: {
    schedule: ScheduleSlot;
    error: string;
    retryAt: string | null;
  }): Effect.Effect<boolean, StorageError>;
  scheduleFailures(limit: number): Effect.Effect<ScheduleFailure[], StorageError>;
}
