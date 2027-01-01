import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import type { ParserInput } from "@loopy/core";
import { errorMessage } from "@loopy/core";
import { Effect } from "effect";
import { CommandExecutionError } from "./command-error";

export const KILL_GRACE_MS = 5000;

const PIPE_DRAIN_MS = 250;

export type Launch = {
  program: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
};

export type CapturedStream = "stdout" | "stderr";

export type CaptureOutput = (stream: CapturedStream, text: string) => void;

export type SpawnOptions = {
  timeoutMs: number;
  maxOutputBytes: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  onOutput?: CaptureOutput;
};

function beforeSpawn(
  reason: "unstarted" | "aborted" | "rejected",
  cause: unknown,
  message = errorMessage(cause),
) {
  return new CommandExecutionError({
    reason,
    message,
    cause,
    output: { stdout: "", stderr: "", exitCode: -1 },
  });
}

/** Invalid author input has a durable failure. An unstarted or aborted command may retry. */
export const rejected = (cause: unknown) => beforeSpawn("rejected", cause);

export const unstarted = (cause: unknown) => beforeSpawn("unstarted", cause);

export const aborted = (signal: AbortSignal) =>
  beforeSpawn("aborted", signal.reason, "Command aborted.");

function killTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) {
    return;
  }

  try {
    process.kill(-child.pid, signal);
  } catch {
    if (!child.killed) {
      child.kill(signal);
    }
  }
}

function ignoreStdinError(): void {
  // A child that exits without reading stdin raises EPIPE here; its exit code already tells the story.
}

/** The live logs and the final output must see the same UTF-8, even across pipe writes. */
export function captureStream(name: CapturedStream, onOutput?: CaptureOutput) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let text = "";

  function append(part: string) {
    if (part) {
      text += part;
      onOutput?.(name, part);
    }
  }

  return {
    push(bytes: Uint8Array) {
      append(decoder.decode(bytes, { stream: true }));
    },
    finish(partial: boolean) {
      // A replacement character at a forced cut could obscure a secret prefix.
      if (!partial) {
        append(decoder.decode());
      }

      return text;
    },
  };
}

function trySpawn(launch: Launch): ChildProcessWithoutNullStreams {
  return spawn(launch.program, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function spawnCaptured(
  launch: Launch,
  limits: SpawnOptions,
): Effect.Effect<ParserInput, CommandExecutionError> {
  const { signal } = limits;

  return Effect.callback((resume) => {
    if (signal?.aborted) {
      resume(Effect.fail(aborted(signal)));

      return;
    }

    const closed = Promise.withResolvers<void>();

    let child: ChildProcessWithoutNullStreams;

    try {
      child = trySpawn(launch);
    } catch (error) {
      resume(Effect.fail(unstarted(error)));

      return;
    }

    const stdout = captureStream("stdout", limits.onOutput);
    const stderr = captureStream("stderr", limits.onOutput);
    let remaining = limits.maxOutputBytes;
    let failure: Error | undefined;
    let failureReason: CommandExecutionError["reason"] = "process";
    let settled = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const stop = (error: Error, reason: CommandExecutionError["reason"]) => {
      if (failure) {
        return;
      }

      failure = error;
      failureReason = reason;
      killTree(child, "SIGTERM");

      if (!exited) {
        killTimer = setTimeout(
          () => killTree(child, "SIGKILL"),
          limits.killGraceMs ?? KILL_GRACE_MS,
        );
        killTimer.unref();
      }
    };

    const onAbort = () => stop(new Error("Command aborted.", { cause: signal?.reason }), "aborted");
    signal?.addEventListener("abort", onAbort, { once: true });

    const timeout = setTimeout(
      () => stop(new Error(`Command timed out after ${limits.timeoutMs} ms.`), "timeout"),
      limits.timeoutMs,
    );

    timeout.unref();

    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null, error?: Error) => {
      if (settled) {
        return;
      }

      settled = true;
      closed.resolve();

      if (!exited) {
        killTree(child, "SIGKILL");
      }

      clearTimeout(timeout);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      const partial = Boolean(failure || error || exitSignal);

      const output: ParserInput = {
        stdout: stdout.finish(partial),
        stderr: stderr.finish(partial),
        exitCode: exitCode ?? -1,
      };

      const reason =
        failure ??
        error ??
        (exitSignal ? new Error(`Command terminated by ${exitSignal}.`) : undefined);

      if (reason) {
        const commandError = new CommandExecutionError({
          message: reason.message,
          output,
          cause: reason,
          reason: child.pid === undefined ? "unstarted" : failureReason,
        });

        resume(Effect.fail(commandError));

        return;
      }

      resume(Effect.succeed(output));
    };

    const collect = (stream: typeof stdout) => (chunk: Buffer) => {
      if (chunk.length <= remaining) {
        remaining -= chunk.length;
        stream.push(chunk);

        return;
      }

      if (remaining > 0) {
        stream.push(chunk.subarray(0, remaining));
        remaining = 0;
      }

      stop(new Error(`Command output exceeded ${limits.maxOutputBytes} bytes.`), "output_limit");
    };

    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.stdin.on("error", ignoreStdinError);
    child.once("exit", (code, exitSignal) => {
      exited = true;
      // Kill the rest of the group; a grandchild holding the pipes must not keep us waiting.
      killTree(child, "SIGKILL");
      clearTimeout(killTimer);
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, exitSignal);
      }, PIPE_DRAIN_MS);
      drainTimer.unref();
    });
    child.once("error", (error) => finish(null, null, error));
    child.once("close", (code, exitSignal) => finish(code, exitSignal));
    child.stdin.end(launch.stdin);

    if (signal?.aborted) {
      onAbort();
    }

    // Interrupting the fiber requests termination, then waits for group kill and pipe drain.
    // The caller may remove sandbox files only after this finalizer completes.
    return Effect.promise(() => {
      if (!settled) {
        stop(new Error("Command interrupted."), "aborted");
      }

      return closed.promise;
    });
  });
}
