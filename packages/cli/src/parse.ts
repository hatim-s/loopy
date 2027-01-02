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
import { locateCommand, lookupOption, scanArguments, tokenize } from "./tokens";

/** Options accepted without a command. */
export const TOP_LEVEL_OPTIONS = {
  ...GLOBAL_OPTIONS,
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

const parseTopLevel = Effect.fn(function* (args: readonly string[]) {
  const options = tokenize(args, TOP_LEVEL_OPTIONS).flatMap((token) =>
    token.kind === "option" ? [token] : [],
  );

  const unknown = options.find(
    (token) => lookupOption(TOP_LEVEL_OPTIONS, token.name) === undefined,
  );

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

  const { flags, values, positionals, inputs } = yield* Effect.fromResult(
    scanArguments(located, args),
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
