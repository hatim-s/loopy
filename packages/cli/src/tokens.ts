import { type ParseArgsOptionDescriptor, parseArgs } from "node:util";
import { Effect } from "effect";
import type { Command, OptionSpec, Options } from "./command";
import { GLOBAL_OPTIONS } from "./context";
import { CliError } from "./errors";

export type OptionToken = Extract<ReturnType<typeof tokenize>[number], { kind: "option" }>;

function parseArgsOption(spec: OptionSpec): ParseArgsOptionDescriptor {
  if (spec.type !== "boolean") {
    return { type: "string" };
  }

  return spec.short === undefined ? { type: "boolean" } : { type: "boolean", short: spec.short };
}

export function tokenize(args: readonly string[], options: Options) {
  const config = Object.fromEntries(
    Object.entries(options).map(([name, spec]) => [name, parseArgsOption(spec)]),
  );

  return parseArgs({
    args: [...args],
    options: config,
    strict: false,
    allowPositionals: true,
    tokens: true,
  }).tokens;
}

export function lookupOption(known: Options, name: string): OptionSpec | undefined {
  return Object.hasOwn(known, name) ? known[name] : undefined;
}

export function stripPathArgs(args: readonly string[], pathIndices: ReadonlySet<number>): string[] {
  return args.flatMap((arg, index) => (pathIndices.has(index) ? [] : [arg]));
}

export function parseSeparatedFlag(args: readonly string[], index: number) {
  const arg = args[index] ?? "";
  const equals = arg.indexOf("=");
  const inline = equals >= 0;

  return {
    name: arg.slice(2, inline ? equals : undefined),
    value: inline ? arg.slice(equals + 1) : args[index + 1],
    inline,
  };
}

/** Leading positionals name the command; every option any command declares may come before it. */
export function locateCommand(commands: readonly Command[], args: readonly string[]) {
  const every: Options = Object.fromEntries([
    ...Object.entries(GLOBAL_OPTIONS),
    ...commands.flatMap((command) => Object.entries(command.options)),
  ]);

  const tokens = tokenize(args, every);
  const terminator = tokens.findIndex((token) => token.kind === "option-terminator");

  const words = tokens
    .slice(0, terminator < 0 ? undefined : terminator)
    .flatMap((token) => (token.kind === "positional" ? [token] : []));

  let match: Command | undefined;

  for (const command of commands) {
    if (
      command.path.every((word, index) => words[index]?.value === word) &&
      command.path.length > (match?.path.length ?? 0)
    ) {
      match = command;
    }
  }

  const options: Options = match ? { ...GLOBAL_OPTIONS, ...match.options } : every;

  return {
    command: match,
    options,
    words: words.map((word) => word.value),
    pathIndices: new Set(words.slice(0, match?.path.length ?? 0).map((word) => word.index)),
    help: tokens.some((token) => token.kind === "option" && token.name === "help"),
  };
}

export function unknownOptionError(command: Command | undefined, rawName: string) {
  const path = command?.path.join(" ") ?? "";

  return new CliError({
    message: `Unknown option '${rawName}' for loopy ${path}. Run loopy ${path} --help for usage.`,
  });
}

export const optionText = Effect.fn(function* (token: OptionToken) {
  if (token.value === undefined || (!token.inlineValue && token.value.startsWith("-"))) {
    return yield* new CliError({
      message: `Option ${token.rawName} requires a value. Use ${token.rawName}=value for a value starting with -.`,
    });
  }

  return token.value;
});

export function recordInput(
  inputs: Map<string, string>,
  { name, value, inline }: { name: string; value: string | undefined; inline: boolean },
) {
  if (!name) {
    return Effect.fail(
      new CliError({ message: "Expected a loopy input flag such as --key value." }),
    );
  }

  if (inputs.has(name)) {
    return Effect.fail(
      new CliError({ message: `Loopy input --${name} was provided more than once.` }),
    );
  }

  if (value === undefined || (!inline && value.startsWith("--"))) {
    return Effect.fail(
      new CliError({
        message: `Loopy input --${name} requires a value. Use --${name}=value for a value starting with --.`,
      }),
    );
  }

  inputs.set(name, value);

  return Effect.void;
}
