import {
  type ExecutionKey,
  executionKeyString,
  OwnershipError,
  type Store,
  type StoreEffect,
} from "@loopy/core";
import type { SqlWrite } from "./context";
import { readNode, writeLog, writeNodeRun } from "./nodes";
import { StoreInvariantError, StoreRejectedError } from "./operation";
import { finishRun, requireOwner, suspendRun } from "./runs";
import { earliestWakeAt } from "./timestamps";
import { expireNodeWait, expireWaits, insertWait } from "./waits";

function effectKey(effect: StoreEffect): ExecutionKey | null {
  switch (effect.kind) {
    case "write_node_run":
      return effect.nodeRun.key;
    case "write_log":
    case "register_wait":
      return effect.executionKey;
    default:
      return null;
  }
}

function applyEffect(write: SqlWrite, runId: string, token: string, effect: StoreEffect): void {
  switch (effect.kind) {
    case "write_node_run": {
      writeNodeRun(write, runId, effect.nodeRun);

      if (effect.nodeRun.status !== "waiting") {
        expireNodeWait(write, effect.nodeRun);
      }

      return;
    }

    case "write_log": {
      writeLog(write, effect);

      return;
    }

    case "finish_run": {
      finishRun(write, runId, token, effect.outcome);
      expireWaits(write, runId, effect.at);

      return;
    }

    case "register_wait": {
      insertWait(write, runId, effect);

      return;
    }

    case "suspend_run": {
      suspendRun(write, runId, token, effect.wakeAt);

      return;
    }
  }
}

export function applyBatch(
  write: SqlWrite,
  { runId, token, effects, settleCount }: Parameters<Store["apply"]>[0],
) {
  const row = requireOwner(write, runId, token);
  const pausing = row.status === "pausing";

  if (pausing && settleCount === undefined) {
    throw new OwnershipError(runId);
  }

  if (!pausing && row.status !== "running") {
    throw new StoreRejectedError(`Run '${runId}' cannot transition from '${row.status}'.`);
  }

  // A wake stored before this batch, such as a resolved hook, must survive the batch's suspension.
  const resolvedWake = row.wake_at;

  if (
    settleCount !== undefined &&
    (!Number.isSafeInteger(settleCount) || settleCount < 0 || settleCount > effects.length)
  ) {
    throw new StoreInvariantError(
      "The settlement count must identify a prefix of the effect batch.",
    );
  }

  const selected = pausing ? effects.slice(0, settleCount) : effects;

  if (
    pausing &&
    selected.some((effect) => effect.kind === "finish_run" || effect.kind === "suspend_run")
  ) {
    throw new StoreInvariantError("A pausing settlement cannot finish or suspend the run.");
  }

  if (selected.some((effect) => (effectKey(effect)?.runId ?? runId) !== runId)) {
    throw new StoreInvariantError("A batch effect belongs to another run.");
  }

  for (const effect of selected) {
    applyEffect(
      write,
      runId,
      token,
      effect.kind === "suspend_run"
        ? { ...effect, wakeAt: earliestWakeAt(resolvedWake, effect.wakeAt) }
        : effect,
    );
  }

  return pausing ? "pausing" : "applied";
}

export function appendAttemptLogs(
  write: SqlWrite,
  { executionKey, attempt, token, index, logs, at }: Parameters<Store["appendAttemptLogs"]>[0],
): void {
  const runId = executionKey.runId;
  const row = requireOwner(write, runId, token);
  const key = executionKeyString(executionKey);
  const node = readNode(write, runId, key);

  if (
    (row.status !== "running" && row.status !== "pausing") ||
    node?.status !== "running" ||
    node.attempt !== attempt
  ) {
    throw new StoreRejectedError(`Attempt ${attempt} of ${key} is no longer running.`);
  }

  for (const [offset, log] of logs.entries()) {
    writeLog(write, { kind: "write_log", executionKey, attempt, index: index + offset, log, at });
  }
}
