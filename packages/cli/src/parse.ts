import { type ParseArgsOptionDescriptor, parseArgs } from "node:util";
import { Effect } from "effect";
import {
  type Arguments,
  type Command,
  decodeOptions,
  type OptionSpec,
  type Options,
  type OptionValues,
} from "./command";
import { GLOBAL_OPTIONS } from "./context";
import { CliError } from "./errors";

type OptionToken = Extract<ReturnType<typeof tokenize>[number], { kind: "option" }>;

export type ParsedCommandLine =
  | { readonly kind: "usage"; readonly command: Command | undefined }
  | {
      readonly kind: "command";
      readonly command: Command;
      readonly globals: OptionValues<typeof GLOBAL_OPTIONS>;
      readonly arguments: Arguments;
    };

function parseArgsOption(spec: OptionSpec): ParseArgsOptionDescriptor {
  if (spec.type !== "boolean") {
    return { type: "string" };
  }

  return spec.short === undefined ? { type: "boolean" } : { type: "boolean", short: spec.short };
}

function tokenize(args: readonly string[], options: Options) {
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

/** Leading positionals name the command; every option any command declares may come before it. */
function locate(commands: readonly Command[], args: readonly string[]) {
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

function unknownCommand(commands: readonly Command[], words: readonly string[]) {
  const [group, action] = words;

  const actions = commands.flatMap((command) =>
    command.path[0] === group && command.path[1] ? [command.path[1]] : [],
  );

  if (actions.length === 0) {
    return new CliError({ message: `Unknown command '${group}'. Run loopy --help.` });
  }

  const choices = `${actions.slice(0, -1).join(", ")} or ${actions.at(-1)}`;

  const problem =
    action === undefined ? `Choose a ${group} action.` : `Unknown ${group} action '${action}'.`;

  return new CliError({ message: `${problem} Use loopy ${group} ${choices}.` });
}

const optionText = Effect.fn(function* (token: OptionToken) {
  if (token.value === undefined || (!token.inlineValue && token.value.startsWith("-"))) {
    return yield* new CliError({
      message: `Option ${token.rawName} requires a value. Use ${token.rawName}=value for a value starting with -.`,
    });
  }

  return token.value;
});

function recordInput(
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

type Walk = {
  readonly command: Command | undefined;
  readonly args: readonly string[];
  readonly known: Options;
  readonly cursor?: number;
  readonly flags: Set<string>;
  readonly values: Map<string, string>;
  readonly inputs: Map<string, string>;
  readonly consumed: Set<number>;
  pending?: string;
};

function followsCursor(walk: Walk, index: number): boolean {
  return walk.cursor !== undefined && index > walk.cursor;
}

function scanInput(
  walk: Walk,
  option: { name: string; value: string | undefined; inline: boolean; index: number },
) {
  if (!option.inline && option.index + 1 === walk.cursor) {
    walk.pending = option.name;

    return Effect.void;
  }

  return recordInput(walk.inputs, option);
}

/** After `--`, reserved option names are inputs too. */
const separatedInputs = Effect.fn(function* (walk: Walk, start: number) {
  for (let index = start; index < walk.args.length; index++) {
    if (index === walk.cursor) {
      continue;
    }

    const arg = walk.args[index] ?? "";

    if (!arg.startsWith("--")) {
      if (followsCursor(walk, index)) {
        continue;
      }

      return yield* new CliError({ message: `Expected a loopy input flag, received '${arg}'.` });
    }

    const equals = arg.indexOf("=");
    const inline = equals >= 0;
    const value = inline ? arg.slice(equals + 1) : walk.args[index + 1];

    const input = scanInput(walk, {
      name: arg.slice(2, inline ? equals : undefined),
      value,
      inline,
      index,
    });

    if (followsCursor(walk, index)) {
      if (!(yield* Effect.isSuccess(input))) {
        continue;
      }
    } else {
      yield* input;
    }

    if (!inline) {
      index++;
    }
  }
});

const optionToken = Effect.fn(function* (walk: Walk, token: OptionToken) {
  const spec = Object.hasOwn(walk.known, token.name) ? walk.known[token.name] : undefined;

  if (spec?.type === "boolean") {
    if (token.inlineValue) {
      return yield* new CliError({ message: `Option ${token.rawName} does not take a value.` });
    }

    walk.flags.add(token.name);

    return;
  }

  if (spec) {
    if (!token.inlineValue && token.index + 1 === walk.cursor) {
      walk.pending = token.name;
    } else {
      walk.values.set(token.name, yield* optionText(token));
    }

    return;
  }

  if (!walk.command?.namedInput || !token.rawName.startsWith("--")) {
    const path = walk.command?.path.join(" ") ?? "";

    return yield* new CliError({
      message: `Unknown option '${token.rawName}' for loopy ${path}. Run loopy ${path} --help for usage.`,
    });
  }

  const inline = token.inlineValue === true;

  yield* scanInput(walk, {
    name: token.name,
    value: inline ? token.value : walk.args[token.index + 1],
    inline,
    index: token.index,
  });

  if (!inline) {
    walk.consumed.add(token.index + 1);
  }
});

const scanArguments = Effect.fn(function* (
  located: ReturnType<typeof locate>,
  args: readonly string[],
  cursor?: number,
) {
  const { command, options: known, pathIndices } = located;

  const walk: Walk = {
    command,
    args: args.flatMap((arg, index) => (pathIndices.has(index) ? [] : [arg])),
    known,
    // The locator only saw words before the cursor, so every path index precedes it.
    cursor: cursor === undefined ? undefined : cursor - pathIndices.size,
    flags: new Set(),
    values: new Map(),
    inputs: new Map(),
    consumed: new Set(),
  };

  const end = walk.cursor ?? walk.args.length;
  const positionals: string[] = [];
  let afterSeparator = false;

  for (const token of tokenize(walk.args, known)) {
    if (walk.consumed.has(token.index) || token.index === walk.cursor) {
      continue;
    }

    if (token.kind === "positional") {
      if (token.index < end) {
        positionals.push(token.value);
      }
    } else if (token.kind === "option") {
      const option = optionToken(walk, token);
      // Incomplete suffix options must not hide a valid home or script input elsewhere on the line.
      yield* followsCursor(walk, token.index) ? Effect.ignore(option) : option;
    } else {
      afterSeparator = token.index < end;

      if (command?.namedInput) {
        yield* separatedInputs(walk, token.index + 1);
        break;
      }
    }
  }

  return {
    flags: walk.flags,
    values: walk.values,
    inputs: walk.inputs,
    positionals,
    afterSeparator,
    pending: walk.pending,
  };
});

export function scanCompletion(
  commands: readonly Command[],
  before: readonly string[],
  after: readonly string[],
) {
  const located = locate(commands, before);

  // Keep the cursor in argv so a space-separated option can consume it as its value.
  const parsed = Effect.runSync(
    scanArguments(located, [...before, "", ...after], before.length).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    ),
  );

  return parsed && { ...parsed, command: located.command, options: located.options };
}

export const parseCommandLine = Effect.fn(function* (
  commands: readonly Command[],
  args: readonly string[],
) {
  const located = locate(commands, args);
  const { command } = located;

  if (!command) {
    if (located.words.length === 0 || located.help) {
      return { kind: "usage", command: undefined } satisfies ParsedCommandLine;
    }

    return yield* unknownCommand(commands, located.words);
  }

  const { flags, values, positionals, inputs } = yield* scanArguments(located, args);

  const parsed: Arguments = {
    flags,
    values,
    positionals,
    namedInput: inputs.size > 0 ? Object.fromEntries(inputs) : undefined,
  };

  const globals = yield* decodeOptions(GLOBAL_OPTIONS, parsed);

  if (globals.help) {
    return { kind: "usage", command } satisfies ParsedCommandLine;
  }

  return { kind: "command", command, globals, arguments: parsed } satisfies ParsedCommandLine;
});
