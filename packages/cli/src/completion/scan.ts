import { Effect } from "effect";
import type { Command, Options } from "../command";
import { CliError } from "../errors";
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
} from "../tokens";

type CursorWalk = {
  readonly command: Command | undefined;
  readonly args: readonly string[];
  readonly known: Options;
  readonly cursor: number;
  readonly flags: Set<string>;
  readonly values: Map<string, string>;
  readonly inputs: Map<string, string>;
  readonly consumed: Set<number>;
  pending?: string;
};

function scanInput(
  walk: CursorWalk,
  option: { name: string; value: string | undefined; inline: boolean; index: number },
) {
  if (!option.inline && option.index + 1 === walk.cursor) {
    walk.pending = option.name;

    return Effect.void;
  }

  return recordInput(walk.inputs, option);
}

const scanSeparatedInputs = Effect.fn(function* (walk: CursorWalk, start: number) {
  for (let index = start; index < walk.args.length; index++) {
    if (index === walk.cursor) {
      continue;
    }

    const arg = walk.args[index] ?? "";

    if (!arg.startsWith("--")) {
      if (index > walk.cursor) {
        continue;
      }

      return yield* new CliError({ message: `Expected a loopy input flag, received '${arg}'.` });
    }

    const flag = parseSeparatedFlag(walk.args, index);
    const input = scanInput(walk, { ...flag, index });

    if (index > walk.cursor) {
      if (!(yield* Effect.isSuccess(input))) {
        continue;
      }
    } else {
      yield* input;
    }

    if (!flag.inline) {
      index++;
    }
  }
});

const scanOptionToken = Effect.fn(function* (walk: CursorWalk, token: OptionToken) {
  const spec = lookupOption(walk.known, token.name);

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
    return yield* unknownOptionError(walk.command, token.rawName);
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
  located: ReturnType<typeof locateCommand>,
  args: readonly string[],
  cursor: number,
) {
  const { command, options: known, pathIndices } = located;

  const walk: CursorWalk = {
    command,
    args: stripPathArgs(args, pathIndices),
    known,
    // The locator only saw words before the cursor, so every path index precedes it.
    cursor: cursor - pathIndices.size,
    flags: new Set(),
    values: new Map(),
    inputs: new Map(),
    consumed: new Set(),
  };

  const positionals: string[] = [];
  let afterSeparator = false;

  for (const token of tokenize(walk.args, known)) {
    if (walk.consumed.has(token.index) || token.index === walk.cursor) {
      continue;
    }

    if (token.kind === "positional") {
      if (token.index < walk.cursor) {
        positionals.push(token.value);
      }
    } else if (token.kind === "option") {
      const option = scanOptionToken(walk, token);
      // Incomplete suffix options must not hide a valid home or script input elsewhere on the line.
      yield* token.index > walk.cursor ? Effect.ignore(option) : option;
    } else {
      afterSeparator = token.index < walk.cursor;

      if (command?.namedInput) {
        yield* scanSeparatedInputs(walk, token.index + 1);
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
  const located = locateCommand(commands, before);

  // Keep the cursor in argv so a space-separated option can consume it as its value.
  const parsed = Effect.runSync(
    scanArguments(located, [...before, "", ...after], before.length).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    ),
  );

  return parsed && { ...parsed, command: located.command, options: located.options };
}
