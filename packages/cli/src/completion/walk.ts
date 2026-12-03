import type { Command, OptionSpec, Options } from "../command";
import { GLOBAL_OPTIONS } from "../context";

export type PendingToken =
  | { readonly kind: "option"; readonly name: string; readonly spec: OptionSpec }
  | { readonly kind: "input"; readonly name: string };

export type WalkState = {
  home: string | undefined;
  cwd: string | undefined;
  commandWords: string[];
  command: Command | undefined;
  commandGroup: string | undefined;
  positionals: string[];
  usedOptions: Set<string>;
  usedInputs: Set<string>;
  afterSeparator: boolean;
  pending: PendingToken | undefined;
};

function findOption(
  options: Options,
  raw: string,
): { readonly name: string; readonly spec: OptionSpec; readonly inlineValue?: string } | undefined {
  if (raw.startsWith("--")) {
    const equals = raw.indexOf("=");
    const name = raw.slice(2, equals >= 0 ? equals : undefined);
    const spec = Object.hasOwn(options, name) ? options[name] : undefined;

    if (!spec) {
      return undefined;
    }

    return equals >= 0 ? { name, spec, inlineValue: raw.slice(equals + 1) } : { name, spec };
  }

  if (raw.startsWith("-") && raw.length === 2) {
    const short = raw.slice(1);

    for (const [name, spec] of Object.entries(options)) {
      if (spec.type === "boolean" && spec.short === short) {
        return { name, spec };
      }
    }
  }

  return undefined;
}

function recordContextOption(state: WalkState, name: string, value: string): void {
  if (name === "home") {
    state.home = value;
  } else if (name === "cwd") {
    state.cwd = value;
  }
}

function consumePending(state: WalkState, token: string): boolean {
  const { pending } = state;

  if (!pending) {
    return false;
  }

  if (pending.kind === "option") {
    recordContextOption(state, pending.name, token);
    state.pending = undefined;

    return true;
  }

  state.pending = undefined;

  if (!token.startsWith("--")) {
    state.usedInputs.add(pending.name);

    return true;
  }

  return false;
}

function consumeInputFlag(state: WalkState, token: string): void {
  const equals = token.indexOf("=");
  const name = token.slice(2, equals >= 0 ? equals : undefined);

  if (!name) {
    return;
  }

  state.usedInputs.add(name);

  if (equals < 0) {
    state.pending = { kind: "input", name };
  }
}

function consumePositional(
  state: WalkState,
  visibleCommands: readonly Command[],
  token: string,
): void {
  if (state.command) {
    state.positionals.push(token);

    return;
  }

  const next = [...state.commandWords, token];

  const exact = visibleCommands.find(
    (command) =>
      command.path.length === next.length &&
      command.path.every((segment, index) => segment === next[index]),
  );

  if (exact) {
    state.command = exact;
    state.commandWords = next;
    state.commandGroup = undefined;

    return;
  }

  const isPrefix = visibleCommands.some(
    (command) =>
      command.path.length > next.length &&
      next.every((segment, index) => command.path[index] === segment),
  );

  if (isPrefix) {
    state.commandWords = next;
    state.commandGroup = next[0];

    return;
  }

  state.positionals.push(token);
}

function consumeOption(state: WalkState, allOptions: Options, token: string): void {
  const known = state.command ? { ...GLOBAL_OPTIONS, ...state.command.options } : allOptions;
  const option = findOption(known, token);

  if (option) {
    state.usedOptions.add(option.name);

    if (option.spec.type !== "boolean") {
      if (option.inlineValue === undefined) {
        state.pending = { kind: "option", name: option.name, spec: option.spec };
      } else {
        recordContextOption(state, option.name, option.inlineValue);
      }
    }

    return;
  }

  if (token.startsWith("--") && state.command?.namedInput) {
    consumeInputFlag(state, token);
  }
}

function stepToken(
  state: WalkState,
  visibleCommands: readonly Command[],
  allOptions: Options,
  token: string,
): void {
  if (consumePending(state, token)) {
    return;
  }

  if (state.afterSeparator) {
    if (state.command?.namedInput && token.startsWith("--")) {
      consumeInputFlag(state, token);
    } else if (state.command) {
      state.positionals.push(token);
    }

    return;
  }

  if (token === "--") {
    state.afterSeparator = true;

    return;
  }

  if (token.startsWith("-") && token.length > 1) {
    consumeOption(state, allOptions, token);

    return;
  }

  consumePositional(state, visibleCommands, token);
}

/** Walks tokens before the cursor and scans trailing tokens for context overrides and used flags. */
export function walkCommandLine(
  visibleCommands: readonly Command[],
  before: readonly string[],
  after: readonly string[],
): WalkState {
  const allOptions: Options = Object.fromEntries([
    ...Object.entries(GLOBAL_OPTIONS),
    ...visibleCommands.flatMap((command) => Object.entries(command.options)),
  ]);

  const state: WalkState = {
    home: undefined,
    cwd: undefined,
    commandWords: [],
    command: undefined,
    commandGroup: undefined,
    positionals: [],
    usedOptions: new Set(),
    usedInputs: new Set(),
    afterSeparator: false,
    pending: undefined,
  };

  for (const token of before) {
    stepToken(state, visibleCommands, allOptions, token);
  }

  if (after.length === 0) {
    return state;
  }

  const shadow: WalkState = {
    home: state.home,
    cwd: state.cwd,
    commandWords: [...state.commandWords],
    command: state.command,
    commandGroup: state.commandGroup,
    positionals: [...state.positionals],
    usedOptions: new Set(state.usedOptions),
    usedInputs: new Set(state.usedInputs),
    afterSeparator: state.afterSeparator,
    pending: undefined,
  };

  for (const token of after) {
    stepToken(shadow, visibleCommands, allOptions, token);
  }

  state.home = state.home ?? shadow.home;
  state.cwd = state.cwd ?? shadow.cwd;

  for (const name of shadow.usedOptions) {
    state.usedOptions.add(name);
  }

  for (const name of shadow.usedInputs) {
    state.usedInputs.add(name);
  }

  return state;
}
