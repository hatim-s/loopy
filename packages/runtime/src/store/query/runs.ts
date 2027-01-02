import {
  type DashboardReader,
  decodeRunCursor,
  emptyRunCounts,
  type OverviewQuery,
  type OverviewView,
  overviewBucketCount,
  type PendingHook,
  type RecentRun,
  type RunDefinitionCount,
  type RunPageQuery,
  type RunPreview,
  type StatusCounts,
} from "@loopy/contract";
import { hookRecordSchema, type RunRecord } from "@loopy/core";
import { Schema } from "effect";
import type { SqlContext } from "../context";
import type { SqlValue } from "../driver";
import { storedDecoder } from "../row-codec";
import {
  decodeRunOutput,
  type PreviewRunRow,
  previewRun,
  type RunRow,
  runPreviewColumns,
} from "../rows";
import { PENDING_WAITS } from "../waits";

type RunFilter = Pick<RunPageQuery, "slug" | "workspace" | "status" | "from" | "to">;

const pendingHook = (column: string) => `SELECT ${column} FROM ${PENDING_WAITS} LIMIT 1`;

function runWhere(filter: RunFilter) {
  const clauses: string[] = [];
  const values: SqlValue[] = [];

  for (const [field, value] of [
    ["slug", filter.slug],
    ["workspace", filter.workspace],
    ["status", filter.status],
  ] as const) {
    if (field === "status" && value === "active") {
      clauses.push("r.status IN ('running','pausing','cancelling')");
    } else if (value !== undefined) {
      clauses.push(`r.${field}=?`);
      values.push(value);
    }
  }

  if (filter.from !== undefined) {
    clauses.push("r.created_at>=?");
    values.push(filter.from);
  }

  if (filter.to !== undefined) {
    clauses.push("r.created_at<?");
    values.push(filter.to);
  }

  return { clauses, values };
}

const decodePendingHook = storedDecoder(
  Schema.Struct({ ...hookRecordSchema.fields, expiresAt: Schema.NullOr(Schema.String) }),
  "waits",
);

export function readRunReference(ctx: SqlContext, id: string) {
  return (
    ctx.db
      .query<Pick<RunRecord, "id" | "slug" | "workspace" | "revision">, [string]>(
        "SELECT id,slug,workspace,revision FROM runs WHERE id=?",
      )
      .get(id) ?? undefined
  );
}

export function readRunOutput(ctx: SqlContext, id: string) {
  const row = ctx.db
    .query<Pick<RunRow, "id" | "status" | "output_json">, [string]>(
      "SELECT id,status,output_json FROM runs WHERE id=?",
    )
    .get(id);

  if (!row) {
    return undefined;
  }

  return row.status === "succeeded" ? { output: decodeRunOutput(row) } : {};
}

export function readDefinitionRuns(
  ctx: SqlContext,
  ...[workspace, definitions, limit, payload]: Parameters<
    Required<DashboardReader>["definitionRuns"]
  >
) {
  const runs = new Map<string, { counts: StatusCounts; latest: RunPreview[] }>(
    definitions.map(({ slug }) => [slug, { counts: emptyRunCounts(), latest: [] }]),
  );

  const catalog = JSON.stringify(
    Object.fromEntries(definitions.map(({ slug, scope }) => [slug, scope === "global"])),
  );

  const counts = ctx.db
    .query<Omit<RunDefinitionCount, "workspace">, [string, string]>(
      `SELECT r.slug,r.status,count(*) AS count FROM json_each(?) d CROSS JOIN runs r
       WHERE r.slug=d.key AND (d.value OR r.workspace=?) GROUP BY r.slug,r.status`,
    )
    .all(catalog, workspace);

  for (const row of counts) {
    const definition = runs.get(row.slug);

    if (definition) {
      definition.counts[row.status] = row.count;
    }
  }

  // Drive one indexed top-N lookup per slug from the catalog, then fetch only those run rows.
  const rows = ctx.db
    .query<PreviewRunRow, [string, string, number]>(
      `SELECT ${runPreviewColumns(payload, ctx.db)} FROM json_each(?) d CROSS JOIN runs r
       WHERE r.id IN (SELECT id FROM runs WHERE slug=d.key AND (d.value OR workspace=?)
         ORDER BY created_at DESC,id DESC LIMIT ?)
       ORDER BY d.key,r.created_at DESC,r.id DESC`,
    )
    .all(catalog, workspace, limit);

  for (const row of rows) {
    runs.get(row.slug)?.latest.push(previewRun(row));
  }

  return runs;
}

function selectRuns<Row>(ctx: SqlContext, query: RunPageQuery, columns: string) {
  const { clauses, values } = runWhere(query);

  if (query.before !== undefined) {
    const cursor = decodeRunCursor(query.before);
    clauses.push("(r.created_at,r.id)<(?,?)");
    values.push(cursor.createdAt, cursor.id);
  }

  if (query.waiting !== undefined) {
    clauses.push(`${query.waiting ? "" : "NOT "}EXISTS(${pendingHook("1")})`);
    values.push(query.now);
  }

  return ctx.db
    .query<Row, SqlValue[]>(
      `SELECT ${columns} FROM runs r ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY r.created_at DESC,r.id DESC LIMIT ?`,
    )
    .all(...values, query.limit);
}

export function recentRuns(ctx: SqlContext, query: RunPageQuery) {
  return selectRuns<RecentRun>(ctx, query, "id,slug,workspace,status,updated_at AS updatedAt");
}

export function queryRuns(ctx: SqlContext, query: RunPageQuery): RunPreview[] {
  return selectRuns<PreviewRunRow>(ctx, query, runPreviewColumns(query.payload, ctx.db)).map(
    previewRun,
  );
}

export function readRunCountsByDefinition(ctx: SqlContext) {
  return ctx.db
    .query<RunDefinitionCount, []>(
      "SELECT workspace,slug,status,count(*) AS count FROM runs GROUP BY workspace,slug,status",
    )
    .all();
}

export function readPendingHooks(ctx: SqlContext, ids: string[], now: string) {
  const hooks = new Map<string, PendingHook>();

  if (ids.length === 0) {
    return hooks;
  }

  // One array binding keeps a full run page below SQLite's variable limit.
  const rows = ctx.db
    .query<{ id: string; record: string }, [string, string]>(
      `SELECT r.id,(${pendingHook(
        "json_set(json_remove(w.record,'$.executionKey','$.schema'),'$.expiresAt',json_extract(n.record,'$.wakeAt'))",
      )}) AS record FROM runs r WHERE r.id IN (SELECT value FROM json_each(?)) AND record IS NOT NULL`,
    )
    .all(now, JSON.stringify(ids));

  for (const row of rows) {
    hooks.set(row.id, decodePendingHook(row.record));
  }

  return hooks;
}

function overviewBuckets(query: OverviewQuery): OverviewView {
  const count = overviewBucketCount(query);

  return {
    from: query.from,
    to: query.to,
    bucketSeconds: query.bucketSeconds,
    counts: emptyRunCounts(),
    buckets: Array.from(Array(count).keys(), (index) => ({
      at: new Date(Date.parse(query.from) + index * query.bucketSeconds * 1000).toISOString(),
      counts: emptyRunCounts(),
    })),
  };
}

export function readOverview(ctx: SqlContext, query: OverviewQuery) {
  const overview = overviewBuckets(query);
  const { clauses, values } = runWhere(query);

  const rows = ctx.db
    .query<{ bucket: number; status: keyof StatusCounts; count: number }, SqlValue[]>(
      `SELECT CAST((unixepoch(created_at,'subsec')-?)/? AS INTEGER) AS bucket,status,count(*) AS count FROM runs r WHERE ${clauses.join(" AND ")} GROUP BY bucket,status`,
    )
    .all(Date.parse(query.from) / 1000, query.bucketSeconds, ...values);

  for (const row of rows) {
    const bucket = overview.buckets[row.bucket];

    if (bucket) {
      bucket.counts[row.status] = row.count;
      overview.counts[row.status] += row.count;
    }
  }

  return overview;
}
