import type { Command, Options } from "../command";
import { GLOBAL_OPTIONS } from "../context";
import {
  choiceCandidates,
  type InlineStyle,
  optionCandidates,
  shellChoiceCandidates,
  subcommandCandidates,
  topLevelCandidates,
} from "./candidates";
import { type InlineEquals, normalizeLine } from "./normalize";
import type { CompletionCandidate, CompletionShell } from "./scripts";
import { type WalkState, walkCommandLine } from "./walk";

type ContextOverrides = {
  readonly home: string | undefined;
  readonly cwd: string | undefined;
};

export type CompletionQuery =
  | { readonly kind: "static"; readonly candidates: readonly CompletionCandidate[] }
  | (ContextOverrides & {
      readonly kind: "slugs";
      readonly prefix: string;
    })
  | (ContextOverrides & {
      readonly kind: "run-flags";
      readonly command: Command;
      readonly slug: string;
      readonly prefix: string;
      readonly afterSeparator: boolean;
      readonly usedOptions: ReadonlySet<string>;
      readonly usedInputs: ReadonlySet<string>;
    })
  | (ContextOverrides & {
      readonly kind: "input-value";
      readonly slug: string;
      readonly inputName: string;
      readonly prefix: string;
      readonly style: InlineStyle;
      readonly optionPrefix?: string;
    });

function queryForPending(state: WalkState, current: string): CompletionQuery | undefined {
  const { pending } = state;

  if (!pending) {
    return undefined;
  }

  if (pending.kind === "option") {
    const candidates =
      pending.spec.type === "choice"
        ? choiceCandidates(pending.spec.choices, current, "plain")
        : [];

    return { kind: "static", candidates };
  }

  const slug = state.positionals[0];

  if (state.command?.namedInput && slug) {
    return {
      kind: "input-value",
      slug,
      inputName: pending.name,
      prefix: current,
      style: "plain",
      home: state.home,
      cwd: state.cwd,
    };
  }

  return { kind: "static", candidates: [] };
}

function queryForInlineEquals(state: WalkState, inlineEquals: InlineEquals): CompletionQuery {
  const name = inlineEquals.option.slice(2);

  const known: Options = state.command
    ? { ...GLOBAL_OPTIONS, ...state.command.options }
    : GLOBAL_OPTIONS;

  if (!state.afterSeparator && Object.hasOwn(known, name)) {
    const spec = known[name];

    const candidates =
      spec?.type === "choice"
        ? choiceCandidates(
            spec.choices,
            inlineEquals.valuePrefix,
            inlineEquals.style,
            inlineEquals.option,
          )
        : [];

    return { kind: "static", candidates };
  }

  const slug = state.positionals[0];

  if (state.command?.namedInput && slug) {
    return {
      kind: "input-value",
      slug,
      inputName: name,
      prefix: inlineEquals.valuePrefix,
      style: inlineEquals.style,
      optionPrefix: inlineEquals.option,
      home: state.home,
      cwd: state.cwd,
    };
  }

  return { kind: "static", candidates: [] };
}

function queryForCommand(state: WalkState, current: string): CompletionQuery {
  const command = state.command;

  if (!command) {
    return { kind: "static", candidates: [] };
  }

  const slug = state.positionals[0];

  if (state.afterSeparator) {
    return command.namedInput && slug
      ? {
          kind: "run-flags",
          command,
          slug,
          prefix: current,
          afterSeparator: true,
          usedOptions: state.usedOptions,
          usedInputs: state.usedInputs,
          home: state.home,
          cwd: state.cwd,
        }
      : { kind: "static", candidates: [] };
  }

  if (current.startsWith("-")) {
    if (command.namedInput && slug) {
      return {
        kind: "run-flags",
        command,
        slug,
        prefix: current,
        afterSeparator: false,
        usedOptions: state.usedOptions,
        usedInputs: state.usedInputs,
        home: state.home,
        cwd: state.cwd,
      };
    }

    return {
      kind: "static",
      candidates: [
        ...optionCandidates(command.options, state.usedOptions, current),
        ...optionCandidates(GLOBAL_OPTIONS, state.usedOptions, current),
      ],
    };
  }

  const spec = command.positionals[state.positionals.length];

  if (spec && (spec.name === "slug" || spec.name === "name|file")) {
    return { kind: "slugs", prefix: current, home: state.home, cwd: state.cwd };
  }

  if (
    command.path.length === 1 &&
    command.path[0] === "completion" &&
    state.positionals.length === 0
  ) {
    return { kind: "static", candidates: shellChoiceCandidates(current) };
  }

  if (command.namedInput && slug && current === "") {
    return {
      kind: "run-flags",
      command,
      slug,
      prefix: "",
      afterSeparator: false,
      usedOptions: state.usedOptions,
      usedInputs: state.usedInputs,
      home: state.home,
      cwd: state.cwd,
    };
  }

  return { kind: "static", candidates: [] };
}

export function analyzeCompletion(
  commands: readonly Command[],
  shell: CompletionShell,
  cword: number,
  words: readonly string[],
): CompletionQuery {
  const normalized = normalizeLine(shell, words, cword);

  if (!normalized) {
    return { kind: "static", candidates: [] };
  }

  const visible = commands.filter((command) => !command.hidden);
  const state = walkCommandLine(visible, normalized.before, normalized.after);
  const pendingQuery = queryForPending(state, normalized.current);

  if (pendingQuery) {
    return pendingQuery;
  }

  if (normalized.inlineEquals) {
    return queryForInlineEquals(state, normalized.inlineEquals);
  }

  if (state.command) {
    return queryForCommand(state, normalized.current);
  }

  if (normalized.current.startsWith("-")) {
    return {
      kind: "static",
      candidates: optionCandidates(GLOBAL_OPTIONS, state.usedOptions, normalized.current),
    };
  }

  if (state.commandGroup) {
    return {
      kind: "static",
      candidates: subcommandCandidates(visible, state.commandGroup, normalized.current),
    };
  }

  if (state.positionals.length === 0) {
    return {
      kind: "static",
      candidates: topLevelCandidates(visible, normalized.current),
    };
  }

  return { kind: "static", candidates: [] };
}
