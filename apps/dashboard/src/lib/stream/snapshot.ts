import {
  executionKeyString,
  PAGE_LIMIT,
  type RunSnapshotView,
  type RunView,
  type ServerEvent,
} from "@loopy/contract";

export type HookEvent = Extract<ServerEvent, { entity: "hook" }>;

export function newer(current: Pick<RunView, "updatedAt">, next: RunView): boolean {
  return next.updatedAt >= current.updatedAt;
}

// SQLite compares UTF-8 bytes, so compare Unicode code points where the strings diverge.
// JavaScript's default ordering puts supplementary characters before part of the BMP.
function beforeKey(left: string, right: string) {
  let index = 0;

  while (index < left.length && left.charCodeAt(index) === right.charCodeAt(index)) {
    index++;
  }

  return (left.codePointAt(index) ?? -1) < (right.codePointAt(index) ?? -1);
}

// The snapshot already arrives in key order. Find one slot without sorting or re-encoding all keys.
function upsert<T, K extends string | number>(
  items: T[],
  item: T,
  keyOf: (value: T) => K,
  before: (a: K, b: K) => boolean,
) {
  const key = keyOf(item);
  let start = 0;
  let end = items.length;

  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    const current = items[middle];

    if (current !== undefined && before(keyOf(current), key)) {
      start = middle + 1;
    } else {
      end = middle;
    }
  }

  const result = items.slice();
  const existing = items[start];
  result.splice(start, existing !== undefined && keyOf(existing) === key ? 1 : 0, item);

  return result;
}

/** A hook event carries wait identity; the run view carries its native expiry. */
export function waitingAfter(run: RunView, event: HookEvent): RunView["waitingOn"] {
  const hook = event.record;

  if (hook.resolvedAt !== undefined || hook.expiredAt !== undefined) {
    return run.waitingOn?.token === hook.token ? null : run.waitingOn;
  }

  if (run.waitingOn) {
    return run.waitingOn;
  }

  return {
    hook: hook.name,
    token: hook.token,
    seq: hook.seq,
    since: hook.createdAt,
    expiresAt: null,
  };
}

function withSnapshotHook(snapshot: RunSnapshotView, event: HookEvent): RunSnapshotView {
  const hooks = upsert(
    snapshot.hooks,
    event.record,
    (hook) => hook.seq,
    (a, b) => a < b,
  );

  const overflow = hooks.length > PAGE_LIMIT;

  if (overflow) {
    hooks.pop();
  }

  const run = snapshot.run;

  return {
    ...snapshot,
    hooks,
    hooksTruncated: snapshot.hooksTruncated || overflow,
    run: event.at >= run.updatedAt ? { ...run, waitingOn: waitingAfter(run, event) } : run,
  };
}

function withSnapshotNode(
  snapshot: RunSnapshotView,
  event: Extract<ServerEvent, { entity: "node" }>,
): RunSnapshotView {
  const { record, truncatedOutputBytes } = event;

  if (record.key.scope.length > 0) {
    return snapshot;
  }

  const key = executionKeyString(record.key);

  const nodeRuns = upsert(
    snapshot.nodeRuns,
    record,
    (node) => executionKeyString(node.key),
    beforeKey,
  );

  const discarded = nodeRuns.length > PAGE_LIMIT ? nodeRuns.pop() : undefined;
  const truncatedOutputs = { ...snapshot.truncatedOutputs };

  if (truncatedOutputBytes === undefined) {
    delete truncatedOutputs[key];
  } else {
    truncatedOutputs[key] = truncatedOutputBytes;
  }

  if (discarded) {
    delete truncatedOutputs[executionKeyString(discarded.key)];
  }

  const last = nodeRuns.at(-1);

  return {
    ...snapshot,
    nodeRuns,
    truncatedOutputs,
    nodeRunsNext: discarded && last ? executionKeyString(last.key) : snapshot.nodeRunsNext,
  };
}

/**
 * Applies one event to a run snapshot. Events at or below the snapshot cursor are already
 * part of it, so a replayed batch changes nothing.
 */
export function applyToSnapshot(snapshot: RunSnapshotView, event: ServerEvent): RunSnapshotView {
  if (event.sequence <= snapshot.cursor || event.runId !== snapshot.run.id) {
    return snapshot;
  }

  const next = { ...snapshot, cursor: event.sequence };

  if (event.entity === "run") {
    next.run = newer(snapshot.run, event.record) ? event.record : snapshot.run;
  } else if (event.entity === "node") {
    // A step cancelled while running is as uncertain as one whose worker was lost.
    if (
      (event.record.status === "failed" || event.record.status === "cancelled") &&
      event.record.error?.code === "uncertain"
    ) {
      next.hasUncertainExecutions = true;
    }

    return withSnapshotNode(next, event);
  } else if (event.entity === "hook") {
    return withSnapshotHook(next, event);
  }

  return next;
}
