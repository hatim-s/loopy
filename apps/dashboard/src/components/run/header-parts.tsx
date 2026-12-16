import {
  canCancelRun,
  canPauseRun,
  canResumeRun,
  cleanupRefusal,
  type GraphView,
  type RunSnapshotView,
  type RunView,
  runningRefusal,
} from "@loopy/contract";
import { useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { bytes, elapsed } from "../../lib/format";
import { useRunMutation } from "../../lib/mutations";
import { useRunPayload } from "../../lib/ui-data";
import type { WaitingRun } from "../../lib/waiting";
import { Button } from "../button";
import { Countdown } from "../countdown";
import { ErrorBanner } from "../error-banner";
import { JsonBlock } from "../json-preview";
import { RespondRow } from "../respond";
import { Load } from "../ui/load";

type ControlAction = "pause" | "resume" | "cancel";

const CONTROL_ROUTE = {
  pause: "pauseRun",
  resume: "resumeRun",
  cancel: "cancelRun",
} as const;

// Cancelling is final, so the first click only arms the button, like removing a schedule.
function CancelButton(props: {
  pending: boolean;
  disabled: boolean;
  title: string;
  onConfirm: () => void;
}) {
  const { pending, disabled, title, onConfirm } = props;
  const [armed, setArmed] = useState(false);

  return (
    <Button
      variant="danger"
      disabled={disabled}
      title={title}
      onBlur={() => setArmed(false)}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
    >
      {pending ? "Cancelling" : armed ? "Confirm cancel" : "Cancel run"}
    </Button>
  );
}

export function RunActions({
  snapshot,
  graph,
}: {
  snapshot: RunSnapshotView;
  graph: GraphView | null;
}) {
  const { run } = snapshot;
  const navigate = useNavigate();

  const control = useRunMutation((backend, action: ControlAction) =>
    backend.call(CONTROL_ROUTE[action], { params: { id: run.id } }),
  );

  const again = useRunMutation((backend) =>
    backend.call("startRun", {
      params: { slug: run.slug },
      body: { input: run.input, workspace: run.workspace },
    }),
  );

  const busy = control.isPending || again.isPending;
  const pending = control.isPending ? control.variables : again.isPending ? "again" : null;
  const error = control.error ?? again.error;
  const truncated = run.truncatedFields?.input !== undefined;

  // An unstarted run has nothing to clean up, and a loading graph cannot refuse yet.
  const refusal =
    runningRefusal(snapshot.nodeRuns) ??
    (snapshot.nodeRuns.length === 0 || graph === null ? null : cleanupRefusal(graph));

  const runControl = (action: ControlAction) => {
    again.reset();
    control.mutate(action);
  };

  const startAgain = () => {
    control.reset();
    again.mutate(undefined, {
      onSuccess: (next) => {
        void navigate({ to: "/runs/$runId", params: { runId: next.id } });
      },
    });
  };

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        {canPauseRun(run) && (
          <Button
            disabled={busy}
            title="Pause after admitted work finishes"
            onClick={() => runControl("pause")}
          >
            {pending === "pause" ? "Requesting pause" : "Pause run"}
          </Button>
        )}
        {canCancelRun(run) && (
          <CancelButton
            pending={pending === "cancel"}
            disabled={busy || refusal !== null}
            title={refusal ?? "Cancel this run. It cannot be resumed afterwards."}
            onConfirm={() => runControl("cancel")}
          />
        )}
        {canResumeRun(run) && (
          <Button
            disabled={busy}
            title={
              run.ownerStale
                ? "Recover the run from its stale owner and queue it"
                : "Continue this run"
            }
            onClick={() => runControl("resume")}
          >
            {pending === "resume" ? "Resuming" : "Resume"}
          </Button>
        )}
        <Button
          disabled={busy || truncated}
          title={
            truncated
              ? "The input is too large to resend from here. Start the run from the CLI."
              : "Start a new run with this run's input"
          }
          onClick={startAgain}
        >
          {pending === "again" ? "Starting" : "Run again"}
        </Button>
      </div>
      {error && <ErrorBanner error={error} />}
    </div>
  );
}

export function Waiting({ run, now }: { run: WaitingRun; now: number }) {
  return (
    <div className="rounded-panel border border-attention/40 bg-attention-soft px-4 py-3">
      <RespondRow run={run} rowClassName="gap-x-3" formClassName="max-w-2xl">
        <p className="font-medium">
          Waiting on <code className="text-[13px]">{run.waitingOn.hook}</code>
        </p>
        <span className="text-xs text-muted">
          since {elapsed(now - Date.parse(run.waitingOn.since))}
          {run.waitingOn.expiresAt && (
            <>
              , expires <Countdown at={run.waitingOn.expiresAt} now={now} />
            </>
          )}
        </span>
      </RespondRow>
    </div>
  );
}

/** Input and output. Previews come with the run; the full payload loads when opened. */
export function RunPayload({ run }: { run: RunView }) {
  const [open, setOpen] = useState(false);
  const payload = useRunPayload(open ? run.id : null);
  const id = useId();
  const truncated = run.truncatedFields;

  return (
    <div>
      <button
        type="button"
        className="link-btn text-xs"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide input and output" : "Show input and output"}
      </button>
      {truncated && (truncated.input !== undefined || truncated.output !== undefined) && (
        <span className="ml-2 text-xs text-muted">
          {truncated.input !== undefined && `Input ${bytes(truncated.input)}. `}
          {truncated.output !== undefined && `Output ${bytes(truncated.output)}.`}
        </span>
      )}
      {open && (
        <div id={id} className="mt-2 grid gap-3 lg:grid-cols-2">
          <Load
            value={payload}
            pending={<p className="text-xs text-muted">Loading the full input and output.</p>}
          >
            {(data) => (
              <>
                <div>
                  <h3 className="text-xs font-semibold text-muted">Input</h3>
                  <JsonBlock value={data.input} />
                </div>
                <div>
                  <h3 className="text-xs font-semibold text-muted">Output</h3>
                  {data.output === undefined ? (
                    <p className="mt-1.5 text-xs text-muted">
                      {run.status === "succeeded"
                        ? "No output."
                        : "Only a succeeded run has an output."}
                    </p>
                  ) : (
                    <JsonBlock value={data.output} />
                  )}
                </div>
              </>
            )}
          </Load>
        </div>
      )}
    </div>
  );
}
