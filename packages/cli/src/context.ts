import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { errnoCode } from "@loopy/core";
import { defaultHome } from "@loopy/runtime/local";
import { Effect } from "effect";
import type { OptionSpec, OptionValues } from "./command";
import { cliIO } from "./errors";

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
  help: { type: "boolean", short: "h", description: "Show usage" },
} as const satisfies Record<string, OptionSpec>;

/** The global options resolved once for every command. */
export type Context = {
  readonly home: string;
  readonly cwd: string;
};

export type Invocation<Values, Args> = Context & {
  readonly values: Values;
  readonly args: Args;
  readonly namedInput: Readonly<Record<string, string>> | undefined;
};

/** The slice of a run or schedule invocation that input parsing reads. */
export type CliContext = Pick<
  Invocation<{ readonly "input-json"?: string; readonly "input-file"?: string }, unknown>,
  "cwd" | "values" | "namedInput"
>;

export const resolveContext = Effect.fn(function* (
  globals: Pick<OptionValues<typeof GLOBAL_OPTIONS>, "home" | "cwd">,
  cwdPolicy?: "allow-missing",
) {
  const home = resolve(globals.home ?? defaultHome());
  const candidate = resolve(globals.cwd ?? process.cwd());

  const cwd = yield* cliIO(() => realpath(candidate)).pipe(
    Effect.catch((error) =>
      cwdPolicy === "allow-missing" && errnoCode(error.cause) === "ENOENT"
        ? Effect.succeed(candidate)
        : Effect.fail(error),
    ),
  );

  return { home, cwd } satisfies Context;
});
