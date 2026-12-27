import type { GraphRevisionView, LoopyView } from "@loopy/contract";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useClock } from "../../lib/clock";
import { formatRecordSpec, formatSecret } from "../../lib/format";
import { CronReading, NextSchedule } from "../schedules/text";
import { StartRunForm } from "../start-run-form";

export function LoopyHead({ loopy, graph }: { loopy: LoopyView; graph: GraphRevisionView | null }) {
  const [starting, setStarting] = useState(false);
  const now = useClock();

  const input =
    loopy.input === "schema" ? "JSON schema" : formatRecordSpec(loopy.input, false) || "None";

  return (
    <header className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2">
            {loopy.slug}
            <span className="pill pill-sm pill-outline">{loopy.scope}</span>
            <span className="pill pill-sm pill-outline">{loopy.mode}</span>
          </h1>
          {loopy.description && <p className="lede">{loopy.description}</p>}
          <p className="facts">
            <span>
              <span>Input</span>
              <code>{input}</code>
            </span>
            <span className="min-w-0">
              <span>Workspace</span>
              {loopy.scope === "global" ? (
                <span title="A global loopy runs in whichever workspace each run names">
                  Any, chosen per run
                </span>
              ) : (
                <code className="break-all">{loopy.workspace}</code>
              )}
            </span>
            <span>
              <span>Schedule</span>
              {loopy.schedule ? (
                <span className="inline-flex items-baseline gap-2">
                  <CronReading cron={loopy.schedule.cron} tz={loopy.schedule.tz} />
                  <NextSchedule schedule={loopy.schedule} now={now} variant="inline" />
                </span>
              ) : (
                "Manual"
              )}
            </span>
            {graph && (
              <>
                <span>
                  <span>Revision</span>
                  <code>{graph.revision.slice(0, 8)}</code>
                </span>
                <span>
                  <span>Nodes</span>
                  {graph.graph.nodes.length}
                </span>
                {graph.graph.meta.secrets.length > 0 && (
                  <span>
                    <span>Secrets</span>
                    <code>{graph.graph.meta.secrets.map(formatSecret).join(", ")}</code>
                  </span>
                )}
              </>
            )}
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            to="/schedules"
            search={{ workspace: loopy.workspace, slug: loopy.slug }}
            className="btn"
          >
            {loopy.schedule?.state === "saved" ? "Edit schedule" : "Add schedule"}
          </Link>
          <button
            type="button"
            className="btn btn-primary"
            aria-expanded={starting}
            onClick={() => setStarting(!starting)}
          >
            Start run
          </button>
        </div>
      </div>
      {starting && (
        <div className="panel max-w-xl p-4">
          <StartRunForm key={loopy.slug} loopy={loopy} />
        </div>
      )}
    </header>
  );
}
