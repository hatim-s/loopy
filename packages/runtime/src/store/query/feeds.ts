import type {
  EventHistoryPage,
  EventPageQuery,
  EventSummaryView,
  GlobalLogsPage,
  LogPageQuery,
  LogSummaryView,
} from "@loopy/contract";
import type { SqlContext } from "../context";
import type { SqlValue } from "../driver";
import { StoredDataError } from "../operation";

const SCAN_LIMIT = 2000;

const STREAM_TEXT = `CASE WHEN f.message IN ('stdout','stderr') AND json_valid(f.record)
  THEN CASE WHEN json_type(f.record,'$.data')='text' THEN json_extract(f.record,'$.data') END END`;

const LOG_COLUMNS = `f.id,f.run_id AS runId,r.slug,f.seq,f.at,
  f.node_id AS nodeId,f.execution_key AS executionKey,f.attempt,f.level,
  substr(f.message,1,1024) AS message,substr(${STREAM_TEXT},1,1024) AS textPreview,
  f.data_bytes AS dataBytes`;

const EVENT_COLUMNS = `f.sequence,f.at,f.txn,f.run_id AS runId,COALESCE(r.slug,f.slug) AS slug,
  f.node_id AS nodeId,f.entity,f.kind`;

type FeedRows = {
  logs: Omit<LogSummaryView, "textPreview"> & { textPreview: string | null };
  events: EventSummaryView;
};

type FeedProgress = Pick<
  GlobalLogsPage,
  "scanned" | "next" | "oldest" | "newest" | "oldestAt" | "newestAt" | "scannedToAt"
>;

function feedFilters(
  query: LogPageQuery | EventPageQuery,
  logs: boolean,
): [string, string | undefined][] {
  return [
    [logs ? "r.slug=?" : "COALESCE(r.slug,f.slug)=?", query.slug],
    [logs ? "r.workspace=?" : "COALESCE(r.workspace,f.workspace)=?", query.workspace],
    ["r.status=?", query.status],
    ["f.node_id=?", query.nodeId],
    ["f.at>=?", query.from],
    ["f.at<?", query.to],
  ];
}

function readFeed<Table extends keyof FeedRows>(
  ctx: SqlContext,
  query: LogPageQuery | EventPageQuery,
  table: Table,
  filters: [string, string | undefined][],
) {
  const logs = table === "logs";
  const key = logs ? "id" : "sequence";

  const { order, bound, direction, fence, end } =
    query.after === undefined
      ? { order: "DESC", bound: "MIN", direction: "<", fence: ">=", end: 0 }
      : { order: "ASC", bound: "MAX", direction: ">", fence: "<=", end: Number.MAX_SAFE_INTEGER };

  const cursor = query.after ?? query.before ?? Number.MAX_SAFE_INTEGER;
  const scope = query.runId === undefined ? "" : "AND f.run_id=?2";
  const start = `f.${key}${direction}?1 ${scope}`;
  const base: SqlValue[] = query.runId === undefined ? [cursor] : [cursor, query.runId];
  const values = [...base];
  const tests: string[] = [];

  for (const [condition, value] of [...feedFilters(query, logs), ...filters]) {
    if (value !== undefined) {
      values.push(value);
      tests.push(condition.replaceAll("?", `?${values.length}`));
    }
  }

  // Bound the search by key first. Only matches need their previews read.
  const cap = Math.min(SCAN_LIMIT, query.limit);

  const boundKey = `(SELECT ${key} FROM ${table} f WHERE ${start}
    ORDER BY ${key} ${order} LIMIT 1 OFFSET ${SCAN_LIMIT - 1})`;

  if (tests.length) {
    tests.push(`f.${key}${fence}COALESCE(${boundKey},${end})`);
  }

  const items = ctx.db
    .query<FeedRows[Table], SqlValue[]>(
      `SELECT ${logs ? LOG_COLUMNS : EVENT_COLUMNS} FROM ${table} f
       ${logs ? "" : "LEFT"} JOIN runs r ON r.id=f.run_id
       WHERE ${[start, ...tests].join(" AND ")} ORDER BY f.${key} ${order} LIMIT ?`,
    )
    .all(...values, cap);

  const last = items.length === cap ? items.at(-1) : undefined;
  const tail = last && ("id" in last ? last.id : last.sequence);
  const full = tail !== undefined;
  const stop = full ? `AND f.${key}${fence}?` : "";

  const progress = ctx.db
    .query<FeedProgress, SqlValue[]>(
      `WITH scanned AS (
         SELECT COUNT(*) AS scanned, ${bound}(${key}) AS tail
         FROM (SELECT ${key} FROM ${table} f WHERE ${start} ${stop}
           ORDER BY ${key} ${order} LIMIT ${SCAN_LIMIT})
       ), bounds AS (
         SELECT (SELECT MIN(${key}) FROM ${table}) AS oldest, (SELECT MAX(${key}) FROM ${table}) AS newest
       )
       SELECT oldest, newest, scanned,
         (SELECT at FROM ${table} WHERE ${key}=oldest) AS oldestAt,
         (SELECT at FROM ${table} WHERE ${key}=newest) AS newestAt,
         (SELECT at FROM ${table} WHERE ${key}=tail) AS scannedToAt,
         CASE WHEN EXISTS(SELECT 1 FROM ${table} f WHERE f.${key}${direction}tail ${scope}) THEN tail END AS next
       FROM scanned, bounds`,
    )
    .get(...base, ...(full ? [tail] : []));

  if (!progress) {
    throw new StoredDataError("Cannot read the feed cursor. Check storage.");
  }

  return { items, ...progress, hasMore: progress.next !== null };
}

export function readLogPage(ctx: SqlContext, query: LogPageQuery): GlobalLogsPage {
  const page = readFeed(ctx, query, "logs", [
    ["f.level=?", query.level],
    ["f.execution_key=?", query.executionKey],
    [`(instr(lower(f.message),lower(?))>0 OR instr(lower(${STREAM_TEXT}),lower(?))>0)`, query.text],
  ]);

  return {
    ...page,
    items: page.items.map((row) => ({ ...row, textPreview: row.textPreview ?? undefined })),
  };
}

export function readEventPage(ctx: SqlContext, query: EventPageQuery): EventHistoryPage {
  return readFeed(ctx, query, "events", [
    ["f.entity=?", query.entity],
    ["f.kind=?", query.kind],
    ["f.txn=?", query.txn],
  ]);
}
