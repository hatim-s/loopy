import { type ParseArgsOptionDescriptor, parseArgs } from "node:util";
import { Result } from "effect";
import type { Command, OptionSpec, Options } from "./command";
import { GLOBAL_OPTIONS } from "./context";
import { CliError } from "./errors";

type OptionToken = Extract<ReturnType<typeof tokenize>[number], { kind: "option" }>;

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

type Walk = {
  readonly args: readonly string[];
  readonly cursor: number;
  readonly flags: Set<string>;
  readonly values: Map<string, string>;
  readonly inputs: Map<string, string>;
  consumed?: number;
  pending?: string;
};

function scanInput(walk: Walk, index: number, token?: OptionToken) {
  const arg = walk.args[index] ?? "";

  if (!arg.startsWith("--")) {
    return new CliError({ message: `Expected a loopy input flag, received '${arg}'.` });
  }

  const equals = arg.indexOf("=");
  const inline = token ? token.inlineValue === true : equals >= 0;
  const name = token?.name ?? arg.slice(2, inline ? equals : undefined);

  if (!inline && index + 1 === walk.cursor) {
    walk.pending = name;

    return;
  }

  if (!name) {
    return new CliError({ message: "Expected a loopy input flag such as --key value." });
  }

  if (walk.inputs.has(name)) {
    return new CliError({ message: `Loopy input --${name} was provided more than once.` });
  }

  const value = inline ? (token?.value ?? arg.slice(equals + 1)) : walk.args[index + 1];

  if (value === undefined || (!inline && value.startsWith("--"))) {
    return new CliError({
      message: `Loopy input --${name} requires a value. Use --${name}=value for a value starting with --.`,
    });
  }

  walk.inputs.set(name, value);

  if (!inline) {
    walk.consumed = index + 1;
  }

  return undefined;
}

type Located = ReturnType<typeof locateCommand>;

function scanOption(walk: Walk, { command, options }: Located, token: OptionToken) {
  const { name, rawName, inlineValue, value, index } = token;
  const spec = lookupOption(options, name);

  if (!spec) {
    if (command?.namedInput && rawName.startsWith("--")) {
      return scanInput(walk, index, token);
    }

    const path = command?.path.join(" ") ?? "";

    return new CliError({
      message: `Unknown option '${rawName}' for loopy ${path}. Run loopy ${path} --help for usage.`,
    });
  }

  if (spec.type === "boolean") {
    if (inlineValue) {
      return new CliError({ message: `Option ${rawName} does not take a value.` });
    }

    walk.flags.add(name);
  } else if (!inlineValue && index + 1 === walk.cursor) {
    walk.pending = name;
  } else if (value === undefined || (!inlineValue && value.startsWith("-"))) {
    return new CliError({
      message: `Option ${rawName} requires a value. Use ${rawName}=value for a value starting with -.`,
    });
  } else {
    walk.values.set(name, value);
  }

  return undefined;
}

/** A completion cursor can consume a value. Its suffix supplies options but may be incomplete. */
export function scanArguments(located: Located, args: readonly string[], cursor = Infinity) {
  const { pathIndices, options, command } = located;

  const walk: Walk = {
    args: args.flatMap((arg, index) => (pathIndices.has(index) ? [] : [arg])),
    cursor: cursor - pathIndices.size,
    flags: new Set(),
    values: new Map(),
    inputs: new Map(),
  };

  const positionals: string[] = [];
  let separator = Infinity;

  for (const token of tokenize(walk.args, options)) {
    if (token.index === walk.consumed || token.index === walk.cursor) {
      continue;
    }

    let error: CliError | undefined;

    if (token.kind === "option-terminator") {
      separator = token.index;
    } else if (token.kind === "option") {
      error = scanOption(walk, located, token);
    } else if (command?.namedInput && token.index > separator) {
      error = scanInput(walk, token.index);
    } else if (token.index < walk.cursor) {
      positionals.push(token.value);
    }

    if (error && token.index < walk.cursor) {
      return Result.fail(error);
    }
  }

  const { flags, values, inputs, pending } = walk;

  return Result.succeed({
    command,
    options,
    flags,
    values,
    inputs,
    positionals,
    pending,
    afterSeparator: separator < walk.cursor,
  });
}
