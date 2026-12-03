import type { Command } from "../command";
import { GLOBAL_OPTIONS } from "../context";
import { scanCompletion } from "../parse";
import {
  choiceCandidates,
  hasJsonInput,
  type InlineStyle,
  optionCandidates,
  runFlagCandidates,
  shellChoiceCandidates,
  subcommandCandidates,
  topLevelCandidates,
} from "./candidates";
import { normalizeLine } from "./normalize";
import type { CompletionCandidate, CompletionShell } from "./scripts";

type ContextOverrides = {
  readonly home: string | undefined;
  readonly cwd: string | undefined;
};

type RunFlags = {
  readonly command: Command;
  readonly prefix: string;
  readonly afterSeparator: boolean;
  readonly usedOptions: ReadonlySet<string>;
  readonly usedInputs: ReadonlySet<string>;
};

export type CompletionQuery =
  | { readonly kind: "static"; readonly candidates: readonly CompletionCandidate[] }
  | (ContextOverrides & { readonly kind: "slugs"; readonly prefix: string })
  | (ContextOverrides & RunFlags & { readonly kind: "run-flags"; readonly slug: string })
  | (ContextOverrides & {
      readonly kind: "input-value";
      readonly slug: string;
      readonly inputName: string;
      readonly prefix: string;
      readonly style: InlineStyle;
      readonly optionPrefix?: string;
    });

type Scan = NonNullable<ReturnType<typeof scanCompletion>>;

const staticQuery = (candidates: readonly CompletionCandidate[] = []): CompletionQuery => ({
  kind: "static",
  candidates,
});

function overrides(scan: Scan): ContextOverrides {
  return { home: scan.values.get("home"), cwd: scan.values.get("cwd") };
}

function queryForValue(
  scan: Scan,
  value: {
    readonly name: string;
    readonly prefix: string;
    readonly style: InlineStyle;
    readonly optionPrefix?: string;
  },
): CompletionQuery {
  const { name, prefix, style, optionPrefix } = value;

  if (!scan.afterSeparator && Object.hasOwn(scan.options, name)) {
    const spec = scan.options[name];

    return staticQuery(
      spec?.type === "choice" ? choiceCandidates(spec.choices, prefix, style, optionPrefix) : [],
    );
  }

  const [slug] = scan.positionals;

  if (scan.command?.namedInput && slug && !scan.inputs.has(name) && !hasJsonInput(scan.values)) {
    const query = {
      ...overrides(scan),
      kind: "input-value",
      slug,
      inputName: name,
      prefix,
      style,
    } satisfies CompletionQuery;

    return optionPrefix === undefined ? query : { ...query, optionPrefix };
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
      command,
      prefix,
      afterSeparator: scan.afterSeparator,
      usedOptions,
      usedInputs: new Set(scan.inputs.keys()),
    };

    return hasJsonInput(usedOptions)
      ? staticQuery(runFlagCandidates({ ...flags, inputSpec: undefined }))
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

  if (spec?.name === "slug" || spec?.name === "name|file") {
    return { ...overrides(scan), kind: "slugs", prefix };
  }

  return staticQuery(spec?.name === "shell" ? shellChoiceCandidates(prefix) : []);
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
  const scan = scanCompletion(visible, line.before, line.after);

  if (!scan) {
    return staticQuery();
  }

  const { current, inlineEquals } = line;

  if (scan.pending) {
    return queryForValue(scan, { name: scan.pending, prefix: current, style: "plain" });
  }

  if (inlineEquals) {
    return queryForValue(scan, {
      name: inlineEquals.option.slice(2),
      prefix: inlineEquals.valuePrefix,
      style: inlineEquals.style,
      optionPrefix: inlineEquals.option,
    });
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
