import {
  encodeInlineOutput,
  executionKeyString,
  type NodeRun,
  outSchemaMessage,
} from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { emit } from "./events";
import { StoreRejectedError } from "./operation";
import { decodeNodeRun } from "./rows";
import { normalizeNode } from "./timestamps";

// The store is a public port, so it holds the inline cap even for writers other than the reducer.
function nodeOutput(node: NodeRun) {
  if (node.status !== "succeeded") {
    return null;
  }

  const output = encodeInlineOutput(node.output);

  if (output === undefined) {
    throw new StoreRejectedError(outSchemaMessage("Node output", "output_limit"));
  }

  return output;
}

export function readNodes(ctx: SqlContext, runId: string): NodeRun[] {
  return ctx.db
    .query<{ record: string }, [string]>(
      "SELECT record FROM node_runs WHERE run_id=? ORDER BY rowid",
    )
    .all(runId)
    .map((row) => decodeNodeRun(row.record));
}

export function readNode(ctx: SqlContext, runId: string, key: string): NodeRun | undefined {
  const row = ctx.db
    .query<{ record: string }, [string, string]>(
      "SELECT record FROM node_runs WHERE run_id=? AND execution_key=?",
    )
    .get(runId, key);

  return row ? decodeNodeRun(row.record) : undefined;
}

export function writeNodeRun(write: SqlWrite, runId: string, nodeRun: NodeRun): void {
  const node = normalizeNode(nodeRun);
  const key = executionKeyString(node.key);
  const output = nodeOutput(node);
  const record = JSON.stringify(node);

  if (node.status === "running") {
    write.db.query("UPDATE runs SET wake_at=NULL WHERE id=?").run(runId);
  }

  write.db
    .query(
      `INSERT INTO node_runs(run_id,execution_key,attempt,status,started_at,finished_at,output,error,receipt,record,node_id,scope) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,execution_key) DO UPDATE SET attempt=excluded.attempt,status=excluded.status,started_at=excluded.started_at,finished_at=excluded.finished_at,output=excluded.output,error=excluded.error,receipt=excluded.receipt,record=excluded.record,node_id=excluded.node_id,scope=excluded.scope`,
    )
    .run(
      runId,
      key,
      node.attempt,
      node.status,
      node.startedAt,
      "endedAt" in node ? node.endedAt : null,
      output,
      "error" in node ? JSON.stringify(node.error) : null,
      node.receipt,
      record,
      node.key.nodeId,
      JSON.stringify(node.key.scope),
    );
  write.db
    .query(
      "INSERT INTO node_attempts VALUES (?,?,?,?) ON CONFLICT(run_id,execution_key,attempt) DO UPDATE SET record=excluded.record",
    )
    .run(runId, key, node.attempt, record);

  for (const [depth, scope] of node.key.scope.entries()) {
    write.db
      .query(
        "INSERT INTO node_scopes VALUES (?,?,?,?,?,?) ON CONFLICT(run_id,execution_key,map_node,parent_scope) DO UPDATE SET status=excluded.status",
      )
      .run(
        runId,
        key,
        scope.nodeId,
        JSON.stringify(node.key.scope.slice(0, depth)),
        scope.index,
        node.status,
      );
  }

  emit(write, { entity: "node", kind: node.status, runId, record: node }, record);
}
