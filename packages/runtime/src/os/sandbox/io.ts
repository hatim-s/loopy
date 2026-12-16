import { rm, stat } from "node:fs/promises";
import type { ExecutionMode, ParserInput } from "@loopy/core";
import { errnoCode, errorMessage } from "@loopy/core";
import { Data, Effect, Exit } from "effect";
import type { CommandExecutionError } from "../command-error";

export type SandboxOptions = {
  program: string;
  workspace: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  scratch: string;
  helper?: string;
  protectedHome: string;
  mode: ExecutionMode;
};

/** `home` is a directory to hide even when the workspace contains it, or null for none. */
export type BundleOptions = {
  bundle: string;
  workspace: string;
  network: boolean;
  home: string | null;
};

export type BundleSandboxOptions = BundleOptions & { bun: string };

// A workspace .env can contain values the workflow did not declare.
export const bundleCommand = (bun: string, bundle: string): string[] => [
  bun,
  "--no-env-file",
  "--smol",
  bundle,
];

export class ProcessFilesystemError extends Data.TaggedError("ProcessFilesystemError")<{
  cause: unknown;
  message: string;
}> {}

/** Foreign filesystem calls cannot be cancelled. Await them before releasing their paths. */
export const filesystem = <A>(body: () => PromiseLike<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: body,
      catch: (cause) => new ProcessFilesystemError({ cause, message: errorMessage(cause) }),
    }),
  );

export const absentPath = (error: ProcessFilesystemError) =>
  ["ENOENT", "ENOTDIR", "EACCES"].includes(errnoCode(error.cause) ?? "");

export function isDirectory(path: string) {
  return filesystem(() => stat(path)).pipe(
    Effect.map((value) => value.isDirectory()),
    Effect.catchIf(absentPath, () => Effect.succeed(false)),
  );
}

type ScratchOutcome = Exit.Exit<ParserInput, CommandExecutionError | ProcessFilesystemError>;

export class ScratchCleanupError extends Data.TaggedError("ScratchCleanupError")<{
  cause: ProcessFilesystemError;
  primary: ScratchOutcome;
}> {}

export function removeScratch(directory: string, outcome: Exit.Exit<ScratchOutcome>) {
  return filesystem(() => rm(directory, { recursive: true, force: true })).pipe(
    Effect.mapError(
      (cause) =>
        new ScratchCleanupError({
          cause,
          primary: Exit.isSuccess(outcome) ? outcome.value : Exit.failCause(outcome.cause),
        }),
    ),
  );
}
