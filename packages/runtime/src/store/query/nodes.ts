import {
  executionKeySchema,
  type NodePageQuery,
  PAGE_LIMIT,
  type RunPageQuery,
  type ScopeCountsView,
  type ScopeItemsPage,
  type ScopeItemsQuery,
} from "@loopy/contract";
import { MAX_PREVIEW_BYTES, type NodeRunStatus, outputBytes } from "@loopy/core";
import type { SqlContext } from "../context";
import type { SqlValue } from "../driver";
import { CURSOR_COLUMNS, type CursorRow, decodeCursor } from "../events";
import { readNode } from "../nodes";
import { storedDecoder } from "../row-codec";
import { decodeNodeRun, type PreviewRunRow, previewRun, runPreviewColumns } from "../rows";
import { readHooks } from "../waits";

const decodeScope = storedDecoder(executionKeySchema.fields.scope, "node_scopes");

// Deep JSON that SQLite cannot project goes through the same preview rules after decoding.
const OUTPUT_BYTES = "length(CAST(output AS BLOB))";

const NODE_PAGE_PROJECTION = `execution_key, CASE
  WHEN NOT json_valid(record) THEN record
  WHEN status='succeeded' AND ${OUTPUT_BYTES}>${MAX_PREVIEW_BYTES}
    THEN json_remove(json_set(record,'$.output',NULL),'$.inputView')
  ELSE json_remove(record,'$.inputView') END AS record,
  CASE WHEN status='succeeded' THEN ${OUTPUT_BYTES} ELSE 0 END AS bytes`;

const ATTEMPT_BYTES = "length(CAST(record->'$.output' AS BLOB))";

const ATTEMPT_PROJECTION = `attempt, CASE WHEN json_valid(record) THEN ${ATTEMPT_BYTES} END AS bytes,
  CASE WHEN NOT json_valid(record) THEN record
       WHEN ${ATTEMPT_BYTES}>${MAX_PREVIEW_BYTES} THEN json_set(record,'$.output',NULL)
       ELSE record END AS record`;

export function readNodePage(ctx: SqlContext, runId: string, query: NodePageQuery) {
  const clauses = ["run_id=?", "scope=?"];
  const values: SqlValue[] = [runId, query.scope];

  if (query.nodeId !== undefined) {
    clauses.push("node_id=?");
    values.push(query.nodeId);
  }

  if (query.status !== undefined) {
    clauses.push("status=?");
    values.push(query.status);
  }

  if (query.after !== undefined) {
    clauses.push("execution_key>?");
    values.push(query.after);
  }

  const rows = ctx.db
    .query<{ record: string; bytes: number; execution_key: string }, SqlValue[]>(
      `SELECT ${NODE_PAGE_PROJECTION} FROM node_runs WHERE ${clauses.join(" AND ")} ORDER BY execution_key LIMIT ?`,
    )
    .all(...values, query.limit + 1);

  const selected = rows.slice(0, query.limit);
  const truncatedOutputs: Record<string, number> = {};

  const items = selected.map((row) => {
    const node = decodeNodeRun(row.record);
    delete node.inputView;

    if (row.bytes > MAX_PREVIEW_BYTES && node.status === "succeeded") {
      truncatedOutputs[row.execution_key] = row.bytes;
      node.output = null;
    }

    return node;
  });

  return {
    items,
    next: rows.length > query.limit ? (selected.at(-1)?.execution_key ?? null) : null,
    truncatedOutputs,
  };
}

export function readScopeCounts(
  ctx: SqlContext,
  runId: string,
  parentScope: string,
): ScopeCountsView[] {
  const rows = ctx.db
    .query<
      { map_node: string; status: NodeRunStatus; count: number; total: number },
      [string, string, number]
    >(
      `WITH maps AS (SELECT map_node,count(DISTINCT item_index) AS total FROM node_scopes WHERE run_id=?1 AND parent_scope=?2 GROUP BY map_node ORDER BY map_node LIMIT ?3) SELECT m.map_node,m.total,s.status,count(*) AS count FROM maps m JOIN node_scopes s ON s.run_id=?1 AND s.parent_scope=?2 AND s.map_node=m.map_node GROUP BY m.map_node,s.status`,
    )
    .all(runId, parentScope, PAGE_LIMIT);

  const summaries = new Map<string, ScopeCountsView>();

  for (const row of rows) {
    const summary = summaries.get(row.map_node) ?? {
      nodeId: row.map_node,
      parentScope: decodeScope(parentScope),
      total: row.total,
      totalKind: "materialized" as const,
      counts: {},
    };

    summary.counts[row.status] = row.count;
    summaries.set(row.map_node, summary);
  }

  return [...summaries.values()];
}

export function readScopeItems(
  ctx: SqlContext,
  runId: string,
  query: ScopeItemsQuery,
): ScopeItemsPage {
  const values: SqlValue[] = [runId, query.nodeId, query.parentScope, query.after ?? -1];
  const status = query.status === undefined ? "" : " AND status=?";

  if (query.status !== undefined) {
    values.push(query.status);
  }

  const scope = "run_id=?1 AND map_node=?2 AND parent_scope=?3";

  // The status filter selects whole items. Their counts include every status.
  const rows = ctx.db
    .query<{ item_index: number; status: NodeRunStatus; count: number }, SqlValue[]>(
      `SELECT item_index,status,count(*) AS count FROM node_scopes WHERE ${scope} AND item_index IN (
        SELECT DISTINCT item_index FROM node_scopes WHERE ${scope} AND item_index>?${status}
        ORDER BY item_index LIMIT ?
      ) GROUP BY item_index,status ORDER BY item_index`,
    )
    .all(...values, query.limit + 1);

  const items = new Map<number, ScopeItemsPage["items"][number]>();

  for (const row of rows) {
    const item = items.get(row.item_index) ?? { index: row.item_index, counts: {} };
    item.counts[row.status] = row.count;
    items.set(row.item_index, item);
  }

  const selected = [...items.values()].slice(0, query.limit);

  return {
    items: selected,
    next: items.size > query.limit ? (selected.at(-1)?.index ?? null) : null,
  };
}

export function readRunSummary(ctx: SqlContext, id: string, payload?: RunPageQuery["payload"]) {
  // A rescue can finish successfully after a nested execution lost its receipt.
  const row = ctx.db
    .query<PreviewRunRow & CursorRow & { uncertain: number }, [string]>(
      `SELECT ${runPreviewColumns(payload, ctx.db)}, ${CURSOR_COLUMNS}, EXISTS(
         SELECT 1 FROM node_runs WHERE run_id=r.id AND status IN ('failed','cancelled')
         AND json_extract(error,'$.code')='uncertain'
       ) AS uncertain FROM runs r WHERE r.id=?`,
    )
    .get(id);

  if (!row) {
    return undefined;
  }

  return {
    run: previewRun(row),
    hasUncertainExecutions: Boolean(row.uncertain),
    ...decodeCursor(row),
  };
}

export function readDashboardSnapshot(ctx: SqlContext, id: string) {
  const summary = readRunSummary(ctx, id);

  if (!summary) {
    return undefined;
  }

  const nodes = readNodePage(ctx, id, { scope: "[]", limit: PAGE_LIMIT });
  const hooks = readHooks(ctx, id, PAGE_LIMIT + 1);

  return {
    ...summary,
    nodeRuns: nodes.items,
    nodeRunsNext: nodes.next,
    truncatedOutputs: nodes.truncatedOutputs,
    hooks: hooks.slice(0, PAGE_LIMIT),
    hooksTruncated: hooks.length > PAGE_LIMIT,
  };
}

export function readExecution(ctx: SqlContext, runId: string, key: string, after: number) {
  const node = readNode(ctx, runId, key);

  if (!node) {
    return undefined;
  }

  const rows = ctx.db
    .query<
      { record: string; attempt: number; bytes: number | null },
      [string, string, number, number]
    >(
      `SELECT ${ATTEMPT_PROJECTION} FROM node_attempts WHERE run_id=? AND execution_key=? AND attempt>? ORDER BY attempt LIMIT ?`,
    )
    .all(runId, key, after, PAGE_LIMIT + 1);

  const selected = rows.slice(0, PAGE_LIMIT);
  const truncatedAttempts: Record<string, number> = {};

  const attempts = selected.map((row) => {
    const attempt = decodeNodeRun(row.record);

    if (attempt.status === "succeeded") {
      const bytes = row.bytes ?? outputBytes(attempt.output);

      if (bytes > MAX_PREVIEW_BYTES) {
        truncatedAttempts[row.attempt] = bytes;
        attempt.output = null;
      }
    }

    return attempt;
  });

  return {
    node,
    attempts,
    truncatedAttempts,
    attemptsNext: rows.length > PAGE_LIMIT ? (attempts.at(-1)?.attempt ?? null) : null,
  };
}
