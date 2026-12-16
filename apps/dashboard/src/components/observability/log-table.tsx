import { nodeIdParts } from "@loopy/contract";
import { Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { Fragment, type ReactNode, useState } from "react";
import { preciseTime, shortId } from "../../lib/format";
import { useLog } from "../../lib/ui-data";
import type { LogRow } from "../../lib/view-models";
import { JsonBlock } from "../json-preview";
import { Load } from "../ui/load";
import { LevelPill } from "../ui/status";

const isText = Schema.is(Schema.String);

export function LogMessage({ log }: { log: Pick<LogRow, "message" | "textPreview"> }) {
  if (log.textPreview === undefined) {
    return log.message;
  }

  return (
    <>
      <span className="text-muted">{log.message} </span>
      {log.textPreview}
    </>
  );
}

export function LogDetail({ log }: { log: LogRow }) {
  const detail = useLog(log.id);

  return (
    <Load
      value={detail}
      pending={
        <>
          <p className="font-mono text-xs break-words whitespace-pre-wrap">
            <LogMessage log={log} />
          </p>
          <p className="text-xs text-muted">Loading the full line.</p>
        </>
      }
    >
      {(record) => {
        const streamText =
          log.textPreview !== undefined && isText(record.data) ? record.data : undefined;

        return (
          <div className="grid gap-2">
            <p className="max-h-96 overflow-auto font-mono text-xs break-words whitespace-pre-wrap">
              <LogMessage log={{ message: record.message, textPreview: streamText }} />
            </p>
            {streamText === undefined && record.data !== undefined && (
              <JsonBlock value={record.data} />
            )}
          </div>
        );
      }}
    </Load>
  );
}

const COLUMNS = [
  { key: "time", label: "Time", className: "w-32" },
  { key: "level", label: "Level", className: "w-20" },
  { key: "run", label: "Run", className: "w-48" },
  { key: "node", label: "Node", className: "w-44" },
  { key: "message", label: "Message" },
  { key: "open", label: <span className="sr-only">Full line</span>, className: "w-16" },
] satisfies { key: string; label: ReactNode; className?: string }[];

export function LogTable({
  rows,
  busy,
  withRun,
}: {
  rows: LogRow[];
  busy: boolean;
  withRun: boolean;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const columns = COLUMNS.filter((column) => withRun || column.key !== "run");

  return (
    <div className="table-scroll">
      <table className={`data dense ${busy ? "busy" : ""}`}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={column.className}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((log) => (
            <Fragment key={log.id}>
              <tr aria-selected={open === log.id}>
                <td className="font-mono text-xs text-muted tabular-nums" title={log.at}>
                  {preciseTime(log.at)}
                </td>
                <td>
                  <LevelPill level={log.level} />
                </td>
                {withRun && (
                  <td className="max-w-48 truncate text-xs">
                    <Link
                      to="/runs/$runId"
                      params={{ runId: log.runId }}
                      className="text-ink hover:text-active"
                    >
                      {log.slug} <span className="font-mono text-muted">{shortId(log.runId)}</span>
                    </Link>
                  </td>
                )}
                <td className="max-w-44 truncate font-mono text-xs">
                  <Link
                    to="/runs/$runId"
                    params={{ runId: log.runId }}
                    search={{ node: log.nodeId }}
                    className="text-ink hover:text-active"
                  >
                    {nodeIdParts(log.nodeId).local}
                    {log.attempt > 1 && <span className="text-faint"> try {log.attempt}</span>}
                  </Link>
                </td>
                <td
                  className="max-w-0 truncate font-mono text-xs"
                  title={log.textPreview ?? log.message}
                >
                  <LogMessage log={log} />
                </td>
                <td className="text-right">
                  <button
                    type="button"
                    className="link-btn text-xs"
                    aria-expanded={open === log.id}
                    onClick={() => setOpen(open === log.id ? null : log.id)}
                  >
                    {log.hasData ? "Data" : "Open"}
                  </button>
                </td>
              </tr>
              {open === log.id && (
                <tr className="hover:bg-transparent">
                  <td colSpan={columns.length} className="bg-sunken">
                    <LogDetail log={log} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
