import { Result } from "effect";
import type { Command } from "../command";
import { GLOBAL_OPTIONS } from "../context";
import { locateCommand, lookupOption, scanArguments } from "../tokens";
import {
  choiceCandidates,
  hasJsonInput,
  optionCandidates,
  type RunFlags,
  runFlagCandidates,
  shellChoiceCandidates,
  subcommandCandidates,
  topLevelCandidates,
} from "./candidates";
import { normalizeLine, type ValueWord } from "./normalize";
import type { CompletionCandidate, CompletionShell } from "./scripts";

type ContextOverrides = {
  readonly home: string | undefined;
  readonly cwd: string | undefined;
};

export type CompletionQuery =
  | { readonly kind: "static"; readonly candidates: readonly CompletionCandidate[] }
  | (ContextOverrides & { readonly kind: "slugs"; readonly prefix: string })
  | (ContextOverrides & RunFlags & { readonly kind: "run-flags"; readonly slug: string })
  | (ContextOverrides & ValueWord & { readonly kind: "input-value"; readonly slug: string });

type Scan = Result.Result.Success<ReturnType<typeof scanArguments>>;

const staticQuery = (candidates: readonly CompletionCandidate[] = []): CompletionQuery => ({
  kind: "static",
  candidates,
});

function overrides(scan: Scan): ContextOverrides {
  return { home: scan.values.get("home"), cwd: scan.values.get("cwd") };
}

function queryForValue(scan: Scan, value: ValueWord): CompletionQuery {
  const spec = scan.afterSeparator ? undefined : lookupOption(scan.options, value.name);

  if (spec) {
    return staticQuery(spec.type === "choice" ? choiceCandidates(spec.choices, value) : []);
  }

  const [slug] = scan.positionals;

  if (
    scan.command?.namedInput &&
    slug &&
    !scan.inputs.has(value.name) &&
    !hasJsonInput(scan.values)
  ) {
    return { ...overrides(scan), ...value, kind: "input-value", slug };
  }

  return staticQuery();
}

function queryForCommand(command: Command, scan: Scan, prefix: string): CompletionQuery {
  const [slug] = scan.positionals;
  const usedOptions = new Set([...scan.flags, ...scan.values.keys()]);

  if (
    command.namedInput &&
    slug &&
    (scan.afterSeparator || prefix === "" || prefix.startsWith("-"))
  ) {
    const flags = {
      options: command.options,
      prefix,
      afterSeparator: scan.afterSeparator,
      usedOptions,
      usedInputs: new Set(scan.inputs.keys()),
    };

    return hasJsonInput(usedOptions)
      ? staticQuery(runFlagCandidates(flags))
      : { ...overrides(scan), ...flags, kind: "run-flags", slug };
  }

  if (scan.afterSeparator) {
    return staticQuery();
  }

  if (prefix.startsWith("-")) {
    return staticQuery([
      ...optionCandidates(command.options, usedOptions, prefix),
      ...optionCandidates(GLOBAL_OPTIONS, usedOptions, prefix),
    ]);
  }

  const spec = command.positionals[scan.positionals.length];

  if (spec?.kind === "slug" || spec?.kind === "target") {
    return { ...overrides(scan), kind: "slugs", prefix };
  }

  return staticQuery(spec?.kind === "shell" ? shellChoiceCandidates(prefix) : []);
}

export function analyzeCompletion(
  commands: readonly Command[],
  shell: CompletionShell,
  cword: number,
  words: readonly string[],
): CompletionQuery {
  const line = normalizeLine(shell, words, cword);

  if (!line) {
    return staticQuery();
  }

  const visible = commands.filter((command) => !command.hidden);
  const located = locateCommand(visible, line.before);

  // Keep a placeholder so a space-separated option can consume the cursor as its value.
  const scan = Result.getOrUndefined(
    scanArguments(located, [...line.before, "", ...line.after], line.before.length),
  );

  if (!scan) {
    return staticQuery();
  }

  const { current, inline } = line;
  const value = scan.pending ? { name: scan.pending, prefix: current, wordPrefix: "" } : inline;

  if (value) {
    return queryForValue(scan, value);
  }

  if (scan.command) {
    return queryForCommand(scan.command, scan, current);
  }

  if (scan.afterSeparator) {
    return staticQuery();
  }

  if (current.startsWith("-")) {
    return staticQuery(
      optionCandidates(GLOBAL_OPTIONS, new Set([...scan.flags, ...scan.values.keys()]), current),
    );
  }

  const [group] = scan.positionals;

  if (scan.positionals.length === 1 && group) {
    return staticQuery(subcommandCandidates(visible, group, current));
  }

  return staticQuery(group === undefined ? topLevelCandidates(visible, current) : []);
}
