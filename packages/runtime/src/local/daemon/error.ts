import { errorMessage } from "@loopy/core";
import { Data } from "effect";

export class LocalDaemonError extends Data.TaggedError("LocalDaemonError")<{
  operation: "start" | "stop";
  cause: unknown;
  reason: "failed" | "timeout";
}> {
  override get message() {
    return this.operation === "start"
      ? `Cannot start daemon: ${errorMessage(this.cause)}`
      : this.reason === "timeout"
        ? "Daemon shutdown timed out. Check the process before restarting."
        : `Daemon shutdown failed: ${errorMessage(this.cause)} Check the process before restarting.`;
  }
}

export const startFailed = (cause: unknown) =>
  new LocalDaemonError({ operation: "start", reason: "failed", cause });

export const stopFailed = (cause: unknown) =>
  new LocalDaemonError({ operation: "stop", reason: "failed", cause });
