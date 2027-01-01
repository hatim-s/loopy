import { type ExecutionMode, ExecutorError, isCancelRequest } from "@loopy/core";
import { Effect } from "effect";
import { aborted, KILL_GRACE_MS, spawnPeer } from "../os";
import {
  decodeReply,
  type ForwardBatch,
  type WorkerMessage,
  type WorkerReply,
  type WorkerRequest,
} from "./worker-protocol";

export type WorkerLimits = { signal: AbortSignal; timeoutMs: number };

type Pending = {
  log?: ForwardBatch;
  finish: (failure?: ExecutorError) => void;
};

const failed = (cause: unknown) => new ExecutorError({ operation: "execute", cause });

// Limit how many author processes one supervisor can have in flight and how long it retains
// allocations from a burst. A paused or completed activation closes all its workers immediately.
const WIDTH = 16;

const MAX_REQUESTS = 64;

const IDLE_MS = 250;

export class WorkerClient {
  private readonly child: ReturnType<typeof spawnPeer>;
  private readonly pending = new Map<number, Pending>();
  private next = 0;
  private retiring = false;
  private disconnected = false;
  private idle?: ReturnType<typeof setTimeout>;
  private kill?: ReturnType<typeof setTimeout>;
  readonly closed: Promise<void>;

  constructor(
    entry: string,
    mode: ExecutionMode,
    readonly runId: string,
  ) {
    const channel = Promise.withResolvers<void>();
    this.child = spawnPeer(
      entry,
      mode === "full" ? process.env : { PATH: process.env.PATH },
      (message) => {
        try {
          this.receive(decodeReply(message));
        } catch {
          this.stop();
        }
      },
      () => {
        this.retiring = true;
        this.disconnected = true;
        channel.resolve();
      },
    );

    // Pipe closure and process death can arrive in either order. Wait for both before
    // reconciling a missing response so the last frame and the last receipt can win.
    this.closed = Promise.all([this.child.exited, channel.promise]).then(() => {
      clearTimeout(this.idle);
      clearTimeout(this.kill);

      for (const pending of this.pending.values()) {
        pending.finish(failed(new Error("Worker stopped before confirming its receipt.")));
      }

      this.pending.clear();
    });
  }

  get available() {
    return !this.retiring && this.next < MAX_REQUESTS && this.pending.size < WIDTH;
  }

  private send(message: WorkerMessage) {
    try {
      this.child.send(message);
    } catch {
      this.stop();
    }
  }

  private stop() {
    this.retiring = true;
    this.child.kill("SIGTERM");
    this.escalate();
  }

  private escalate() {
    // The worker first gets time to terminate the author's group and remove its scratch.
    this.kill ??= setTimeout(() => this.child.kill("SIGKILL"), KILL_GRACE_MS * 2);
  }

  close() {
    this.retiring = true;
    clearTimeout(this.idle);

    if (!this.disconnected) {
      this.disconnected = true;
      this.escalate();

      try {
        this.child.disconnect();
      } catch {
        // A concurrent exit can close the pipe before the disconnect notification.
        this.child.kill("SIGTERM");
      }
    }

    return this.closed;
  }

  private receive(reply: WorkerReply) {
    const attempt = this.pending.get(reply.id);

    if (!attempt) {
      return;
    }

    if (reply.kind === "logs") {
      attempt.log?.(reply.logs);

      return;
    }

    this.pending.delete(reply.id);

    const failure =
      reply.kind === "executor_error"
        ? new ExecutorError({ operation: reply.operation, cause: new Error(reply.message) })
        : undefined;

    // A transport failure can leave a started claim naming this PID. Retire it after its
    // other attempts drain so a later activation never waits on an idle process.
    if (failure || this.next >= MAX_REQUESTS) {
      this.retiring = true;
    }

    if (this.pending.size === 0) {
      if (this.retiring) {
        void this.close().then(() => attempt.finish(failure));

        return;
      }

      this.idle = setTimeout(() => void this.close(), IDLE_MS);
    }

    attempt.finish(failure);
  }

  request(
    request: WorkerRequest,
    { signal, timeoutMs }: WorkerLimits,
    log: ForwardBatch | undefined,
    done: (error?: ExecutorError) => void,
  ) {
    clearTimeout(this.idle);
    const id = ++this.next;
    const joined = Promise.withResolvers<void>();
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let interrupted: ExecutorError | undefined;

    const stop = (cause: unknown) => {
      if (interrupted || !this.pending.has(id)) {
        return;
      }

      interrupted = failed(cause);
      this.send({ kind: "abort", id, cancel: isCancelRequest(signal) });
      // The deadline includes the author's own termination grace. Only a stuck
      // supervisor escalates to a process-wide kill.
      escalation = setTimeout(() => this.child.kill("SIGKILL"), KILL_GRACE_MS * 2);
    };

    const abort = () => stop(aborted(signal));

    const timer = setTimeout(
      () => stop(new Error("Worker exceeded the attempt deadline.")),
      timeoutMs,
    );

    signal.addEventListener("abort", abort, { once: true });
    this.pending.set(id, {
      log,
      finish: (error) => {
        clearTimeout(timer);
        clearTimeout(escalation);
        signal.removeEventListener("abort", abort);
        joined.resolve();
        done(error ?? interrupted);
      },
    });
    this.send({ kind: "execute", id, request });

    return Effect.promise(() => {
      abort();

      return joined.promise;
    });
  }
}
