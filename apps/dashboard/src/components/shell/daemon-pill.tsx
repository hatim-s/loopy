import type { DaemonView } from "@loopy/contract";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { BackendError } from "../../backend/backend";
import { useClock } from "../../lib/clock";
import { span, timestamp, until } from "../../lib/format";
import { useDaemon } from "../../lib/ui-data";
import { type ConnectionState, reconnectStream, useConnectionState } from "../../session/access";

const STREAM = {
  idle: { word: "Starting", dot: "bg-neutral", note: "The event stream has not opened yet." },
  connecting: { word: "Connecting", dot: "bg-neutral", note: "Opening the event stream." },
  live: { word: "Live", dot: "bg-success", note: "Changes appear as the daemon records them." },
  reconnecting: {
    word: "Reconnecting",
    dot: "bg-attention",
    note: "The event stream dropped. Retrying, then catching up from the last event.",
  },
  stale: {
    word: "Stale",
    dot: "bg-danger",
    note: "The event stream stopped. What you see may be out of date until it reconnects.",
  },
} as const satisfies Record<ConnectionState, { word: string; dot: string; note: string }>;

function isUnreachable(error: Error): boolean {
  return error instanceof BackendError && error.code === "unreachable";
}

function SlotBars({ running, concurrency }: { running: number; concurrency: number }) {
  if (concurrency > 8) {
    return null;
  }

  return (
    <span aria-hidden="true" className="flex gap-[2px]">
      {[...Array(concurrency).keys()].map((slot) => (
        <i
          key={slot}
          className={`h-2.5 w-1 rounded-[1px] ${slot < running ? "bg-lamp" : "bg-line-strong"}`}
        />
      ))}
    </span>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 tabular-nums">{children}</dd>
    </>
  );
}

function DaemonFacts({ daemon, now }: { daemon: DaemonView; now: number }) {
  return (
    <>
      <section className="border-b border-line px-4 py-3">
        <p className="flex justify-between text-xs text-muted">
          Worker slots
          <b className="font-medium text-ink tabular-nums">
            {daemon.running} of {daemon.concurrency} busy
          </b>
        </p>
      </section>
      <dl className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-b border-line px-4 py-3 text-xs">
        <Row label="Process">
          {daemon.pid === null ? (
            <span className="text-muted">Not a local process</span>
          ) : (
            <span className="font-mono">pid {daemon.pid}</span>
          )}
        </Row>
        <Row label="Version">
          <span className="font-mono">{daemon.version}</span>
        </Row>
        <Row label="Up for">
          <span title={timestamp(daemon.startedAt)}>
            {span(now - Date.parse(daemon.startedAt))}
          </span>
        </Row>
        <Row label="Next wake">
          {daemon.nextWakeAt === null ? (
            <span className="text-muted">No run waits on a timer</span>
          ) : (
            <span title={timestamp(daemon.nextWakeAt)}>{until(daemon.nextWakeAt, now)}</span>
          )}
        </Row>
      </dl>
    </>
  );
}

export function DaemonPill() {
  const daemon = useDaemon();
  const connection = useConnectionState();
  const stream = STREAM[connection];
  const now = useClock();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) {
      return;
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        button.current?.focus();
      }
    };

    const onPointer = (event: PointerEvent) => {
      const target = event.target;

      if (
        target instanceof Node &&
        !panel.current?.contains(target) &&
        !button.current?.contains(target)
      ) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);

    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const offline = daemon.state === "error" && isUnreachable(daemon.error);

  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="inline-flex h-7 cursor-pointer items-center gap-[7px] rounded-full border border-line-strong bg-panel pr-2.5 pl-[9px] text-xs font-medium whitespace-nowrap hover:bg-raised aria-expanded:bg-raised"
      >
        <span
          aria-hidden="true"
          className={`size-[7px] rounded-full ${offline ? "bg-danger" : stream.dot}`}
        />
        {offline ? "Daemon offline" : stream.word}
        {daemon.state === "ready" && (
          <>
            <span aria-hidden="true" className="h-3 w-px bg-line-strong" />
            <SlotBars running={daemon.data.running} concurrency={daemon.data.concurrency} />
            <span className="font-normal text-muted tabular-nums">
              {daemon.data.running}/{daemon.data.concurrency}
              <span className="sr-only"> worker slots busy</span>
            </span>
          </>
        )}
      </button>
      {open && (
        <div
          ref={panel}
          id={id}
          role="dialog"
          aria-label="Daemon"
          className="popover top-[calc(100%+8px)] right-0 w-[360px] max-w-[calc(100vw-24px)]"
        >
          <header className="flex items-center gap-2.5 border-b border-line px-4 pt-3.5 pb-3">
            <span
              aria-hidden="true"
              className={`size-[7px] rounded-full ${offline ? "bg-danger" : stream.dot}`}
            />
            <h2>{offline ? "Daemon not reachable" : `Daemon ${stream.word.toLowerCase()}`}</h2>
          </header>
          {daemon.state === "ready" && <DaemonFacts daemon={daemon.data} now={now} />}
          {daemon.state === "loading" && (
            <p className="px-4 py-3 text-xs text-muted">Asking the daemon.</p>
          )}
          {daemon.state === "error" && (
            <p className="border-b border-line px-4 py-3 text-xs text-danger">
              {offline ? (
                <>
                  Run <code className="text-ink">loopy ui</code> in a terminal and open the address
                  it prints. A restarted daemon has a new token and may use a new port.
                </>
              ) : (
                daemon.error.message
              )}
            </p>
          )}
          <p className="flex items-center gap-3 border-b border-line px-4 py-3 text-xs text-muted">
            <span className="flex-1">{stream.note}</span>
            {connection === "stale" && (
              <button type="button" className="btn btn-sm" onClick={reconnectStream}>
                Reconnect
              </button>
            )}
          </p>
          <footer className="flex gap-2 px-4 py-3">
            <Link
              to="/runs"
              search={{ status: "running" }}
              className="btn btn-sm"
              onClick={() => setOpen(false)}
            >
              Running runs
            </Link>
            <Link to="/observability" className="btn btn-sm" onClick={() => setOpen(false)}>
              Logs and events
            </Link>
          </footer>
        </div>
      )}
    </div>
  );
}
