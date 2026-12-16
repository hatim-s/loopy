import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { defaultHome } from "@loopy/runtime/local";
import { canonicalPath } from "@loopy/runtime/os";
import { Effect } from "effect";
import { cliIO, cliSync } from "./errors";

export const GLOBAL_OPTIONS = {
  home: {
    type: "string",
    value: "directory",
    description: `Registry, bundles and runs.sqlite. Default: ${defaultHome()}`,
  },
  cwd: {
    type: "string",
    value: "directory",
    description: "Workspace for a new run. Default: current directory",
  },
  "require-daemon": {
    type: "boolean",
    description: "Fail if the daemon is offline instead of starting it for a data command or ui.",
  },
  help: { type: "boolean", short: "h", description: "Show usage" },
} as const;

export type CwdPolicy = "allow-missing";

export type Context = {
  readonly home: string;
  readonly cwd: string;
  readonly requireDaemon?: boolean;
};

export type Invocation<Values, Args> = Context & {
  readonly values: Values;
  readonly args: Args;
  readonly namedInput: Readonly<Record<string, string>> | undefined;
};

export type CliContext = Pick<
  Invocation<{ readonly "input-json"?: string; readonly "input-file"?: string }, unknown>,
  "cwd" | "values" | "namedInput"
>;

export const resolveContext = Effect.fn(function* (
  globals: {
    readonly home: string | undefined;
    readonly cwd: string | undefined;
    readonly "require-daemon"?: boolean;
  },
  cwdPolicy?: CwdPolicy,
) {
  const home = resolve(globals.home ?? defaultHome());
  const candidate = resolve(globals.cwd ?? process.cwd());

  const cwd = yield* cwdPolicy === "allow-missing"
    ? cliSync(() => canonicalPath(candidate))
    : cliIO(() => realpath(candidate));

  return { home, cwd, requireDaemon: globals["require-daemon"] ?? false } satisfies Context;
});
