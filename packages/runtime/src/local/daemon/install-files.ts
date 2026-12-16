import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { errnoCode } from "@loopy/core";
import { Data, Effect } from "effect";
import { spawnCaptured } from "../../os";

export class DaemonControlError extends Data.TaggedError("DaemonControlError")<{
  message: string;
  cause?: unknown;
}> {}

const installIO = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new DaemonControlError({ message: "Daemon service file operation failed.", cause }),
  });

const EXEC_TIMEOUT_MS = 30_000;

/** Longer than the service stop timeout, so a manager waiting on a draining daemon is not cut off. */
export const SERVICE_CONTROL_TIMEOUT_MS = 120_000;

export type DaemonExecResult = { code: number; stdout: string; stderr: string };

export type DaemonOperations = {
  writeFile: (path: string, content: string) => Effect.Effect<void, DaemonControlError>;
  removeFile: (path: string) => Effect.Effect<void, DaemonControlError>;
  /** The file's text, or null when it does not exist. */
  readFile: (path: string) => Effect.Effect<string | null, DaemonControlError>;
  /** Runs a service manager command. Stop and start may wait for the daemon's bounded drain. */
  exec: (argv: string[], timeoutMs?: number) => Effect.Effect<DaemonExecResult, DaemonControlError>;
};

export const daemonOperations: DaemonOperations = {
  writeFile: (path, content) =>
    Effect.gen(function* () {
      yield* installIO(() => mkdir(dirname(path), { recursive: true }));
      yield* installIO(() => writeFile(path, content));
    }),
  removeFile: (path) => installIO(() => rm(path, { force: true })),
  readFile: (path) =>
    installIO(() =>
      readFile(path, "utf8").catch((cause: unknown) => {
        if (errnoCode(cause) === "ENOENT") {
          return null;
        }

        throw cause;
      }),
    ),
  exec: (argv, timeoutMs = EXEC_TIMEOUT_MS) =>
    Effect.gen(function* () {
      const [program, ...args] = argv;

      if (!program) {
        return yield* Effect.fail(new DaemonControlError({ message: "Service command is empty." }));
      }

      const result = yield* spawnCaptured(
        { program, args, cwd: process.cwd(), env: process.env },
        { timeoutMs, maxOutputBytes: 1024 * 1024 },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new DaemonControlError({
              message:
                "Daemon service command failed. Inspect the service manager before retrying.",
              cause,
            }),
        ),
      );

      return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    }),
};

export function checkedExec(operations: DaemonOperations, argv: string[], timeoutMs?: number) {
  return Effect.gen(function* () {
    const result = yield* operations.exec(argv, timeoutMs);

    if (result.code !== 0) {
      return yield* Effect.fail(
        new DaemonControlError({
          message: `${argv.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || result.code}. Check your user service manager and retry.`,
        }),
      );
    }

    return result;
  });
}
