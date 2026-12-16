import { Effect } from "effect";
import {
  type Arguments,
  type Command,
  decodeOptions,
  type Options,
  type OptionValues,
} from "./command";
import { GLOBAL_OPTIONS } from "./context";
import { CliError } from "./errors";
import {
  locateCommand,
  lookupOption,
  type OptionToken,
  optionText,
  parseSeparatedFlag,
  recordInput,
  stripPathArgs,
  tokenize,
  unknownOptionError,
} from "./tokens";

/** Options that only make sense with no command, such as `loopy --version`. */
export const TOP_LEVEL_OPTIONS = {
  version: { type: "boolean", short: "v", description: "Print the loopy version" },
} as const satisfies Options;

type ParsedCommandLine =
  | { readonly kind: "usage"; readonly command: Command | undefined }
  | { readonly kind: "version" }
  | {
      readonly kind: "command";
      readonly command: Command;
      readonly globals: OptionValues<typeof GLOBAL_OPTIONS>;
      readonly arguments: Arguments;
    };

function unknownCommand(commands: readonly Command[], words: readonly string[]) {
  const [group, action] = words;

  const actions = commands.flatMap((command) =>
    !command.hidden && command.path[0] === group && command.path[1] ? [command.path[1]] : [],
  );

  if (actions.length === 0) {
    return new CliError({ message: `Unknown command '${group}'. Run loopy --help.` });
  }

  const choices = `${actions.slice(0, -1).join(", ")} or ${actions.at(-1)}`;

  const problem =
    action === undefined ? `Choose a ${group} action.` : `Unknown ${group} action '${action}'.`;

  return new CliError({ message: `${problem} Use loopy ${group} ${choices}.` });
}

/** After `--`, reserved option names are inputs too. */
const parseSeparatedInputs = Effect.fn(function* (
  args: readonly string[],
  start: number,
  inputs: Map<string, string>,
) {
  for (let index = start; index < args.length; index++) {
    const arg = args[index] ?? "";

    if (!arg.startsWith("--")) {
      return yield* new CliError({ message: `Expected a loopy input flag, received '${arg}'.` });
    }

    const flag = parseSeparatedFlag(args, index);
    yield* recordInput(inputs, flag);

    if (!flag.inline) {
      index++;
    }
  }
});

type StrictWalk = {
  readonly command: Command;
  readonly args: readonly string[];
  readonly known: Options;
  readonly flags: Set<string>;
  readonly values: Map<string, string>;
  readonly inputs: Map<string, string>;
  readonly consumed: Set<number>;
};

const parseOptionToken = Effect.fn(function* (walk: StrictWalk, token: OptionToken) {
  const spec = lookupOption(walk.known, token.name);

  if (spec?.type === "boolean") {
    if (token.inlineValue) {
      return yield* new CliError({ message: `Option ${token.rawName} does not take a value.` });
    }

    walk.flags.add(token.name);

    return;
  }

  if (spec) {
    walk.values.set(token.name, yield* optionText(token));

    return;
  }

  if (!walk.command.namedInput || !token.rawName.startsWith("--")) {
    return yield* unknownOptionError(walk.command, token.rawName);
  }

  const inline = token.inlineValue === true;

  yield* recordInput(walk.inputs, {
    name: token.name,
    value: inline ? token.value : walk.args[token.index + 1],
    inline,
  });

  if (!inline) {
    walk.consumed.add(token.index + 1);
  }
});

const parseArguments = Effect.fn(function* (
  command: Command,
  known: Options,
  args: readonly string[],
) {
  const walk: StrictWalk = {
    command,
    args,
    known,
    flags: new Set(),
    values: new Map(),
    inputs: new Map(),
    consumed: new Set(),
  };

  const positionals: string[] = [];

  for (const token of tokenize(args, known)) {
    if (walk.consumed.has(token.index)) {
      continue;
    }

    if (token.kind === "positional") {
      positionals.push(token.value);
    } else if (token.kind === "option") {
      yield* parseOptionToken(walk, token);
    } else if (command.namedInput) {
      yield* parseSeparatedInputs(args, token.index + 1, walk.inputs);
      break;
    }
  }

  return { flags: walk.flags, values: walk.values, positionals, inputs: walk.inputs };
});

/** With no command, only global and top-level options are meaningful. */
const parseTopLevel = Effect.fn(function* (args: readonly string[]) {
  const known: Options = { ...GLOBAL_OPTIONS, ...TOP_LEVEL_OPTIONS };

  const options = tokenize(args, known).flatMap((token) =>
    token.kind === "option" ? [token] : [],
  );

  const unknown = options.find((token) => lookupOption(known, token.name) === undefined);

  if (unknown) {
    return yield* new CliError({
      message: `Unknown option '${unknown.rawName}'. Run loopy --help for usage.`,
    });
  }

  const names = new Set(options.map((token) => token.name));

  if (names.has("version") && !names.has("help")) {
    return { kind: "version" } satisfies ParsedCommandLine;
  }

  return { kind: "usage", command: undefined } satisfies ParsedCommandLine;
});

/** `loopy help [command...]` reads the same as `loopy [command...] --help`. */
function helpTarget(commands: readonly Command[], words: readonly string[]) {
  if (words.length === 0) {
    return Effect.succeed({ kind: "usage", command: undefined } satisfies ParsedCommandLine);
  }

  const command = commands.find(
    (candidate) =>
      !candidate.hidden &&
      candidate.path.length === words.length &&
      candidate.path.every((word, index) => words[index] === word),
  );

  return command
    ? Effect.succeed({ kind: "usage", command } satisfies ParsedCommandLine)
    : Effect.fail(unknownCommand(commands, words));
}

export const parseCommandLine = Effect.fn(function* (
  commands: readonly Command[],
  args: readonly string[],
) {
  const located = locateCommand(commands, args);
  const { command } = located;

  if (!command) {
    if (located.words[0] === "help") {
      return yield* helpTarget(commands, located.words.slice(1));
    }

    if (located.words.length === 0) {
      return yield* parseTopLevel(args);
    }

    if (located.help) {
      return { kind: "usage", command: undefined } satisfies ParsedCommandLine;
    }

    return yield* unknownCommand(commands, located.words);
  }

  const remaining = stripPathArgs(args, located.pathIndices);

  const { flags, values, positionals, inputs } = yield* parseArguments(
    command,
    located.options,
    remaining,
  );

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
