import type { LoopyView } from "@loopy/contract";
import { type RecordField, type RecordSpec, recordFields } from "@loopy/core";
import type { Command, Options } from "../command";
import { GLOBAL_OPTIONS } from "../context";
import type { InlineStyle } from "./normalize";
import { COMPLETION_SHELLS, type CompletionCandidate } from "./scripts";

function isShortOptionPrefix(prefix: string): boolean {
  return prefix.startsWith("-") && !prefix.startsWith("--");
}

function filterPrefix(
  candidates: readonly CompletionCandidate[],
  prefix: string,
): CompletionCandidate[] {
  return prefix
    ? candidates.filter((candidate) => candidate.value.startsWith(prefix))
    : [...candidates];
}

function formatInlineValue(value: string, style: InlineStyle, optionPrefix?: string): string {
  switch (style) {
    case "full": {
      return `${optionPrefix ?? ""}=${value}`;
    }

    case "on-equals": {
      return `=${value}`;
    }

    case "after-equals":
    case "plain": {
      return value;
    }
  }
}

export function topLevelCandidates(
  commands: readonly Command[],
  prefix: string,
): CompletionCandidate[] {
  const seen = new Map<string, string>();

  for (const command of commands) {
    const head = command.path[0];

    if (seen.has(head)) {
      continue;
    }

    seen.set(head, command.path.length === 1 ? command.summary : `Manage ${head}`);
  }

  const candidates = [...seen.entries()].map(([value, description]) => ({ value, description }));

  return filterPrefix(candidates, prefix);
}

export function subcommandCandidates(
  commands: readonly Command[],
  group: string,
  prefix: string,
): CompletionCandidate[] {
  const candidates = commands.flatMap((command) =>
    command.path[0] === group && command.path[1]
      ? [{ value: command.path[1], description: command.summary }]
      : [],
  );

  return filterPrefix(candidates, prefix);
}

export function shellChoiceCandidates(prefix: string): CompletionCandidate[] {
  const candidates: CompletionCandidate[] = COMPLETION_SHELLS.map((shell) => ({
    value: shell,
    description: `Print ${shell} completion setup script`,
  }));

  return filterPrefix(candidates, prefix);
}

export function choiceCandidates(
  choices: readonly string[],
  prefix: string,
  style: InlineStyle,
  optionPrefix?: string,
): CompletionCandidate[] {
  return choices.flatMap((choice) =>
    choice.startsWith(prefix) ? [{ value: formatInlineValue(choice, style, optionPrefix) }] : [],
  );
}

export function optionCandidates(
  options: Options,
  usedOptions: ReadonlySet<string>,
  prefix: string,
  collidingInputs?: ReadonlySet<string>,
): CompletionCandidate[] {
  const candidates: CompletionCandidate[] = [];
  const includeShort = isShortOptionPrefix(prefix);

  for (const [name, spec] of Object.entries(options)) {
    if (usedOptions.has(name)) {
      continue;
    }

    const collisionNote = collidingInputs?.has(name)
      ? ` (CLI option; use -- --${name} for workflow input)`
      : "";

    candidates.push({ value: `--${name}`, description: `${spec.description}${collisionNote}` });

    if (spec.type === "boolean" && spec.short && includeShort) {
      candidates.push({ value: `-${spec.short}`, description: spec.description });
    }
  }

  return filterPrefix(candidates, prefix);
}

function fieldDescription(field: RecordField): string {
  return `${field.optional ? "optional" : "required"} ${field.kind}`;
}

function sortFields(fields: readonly RecordField[]): RecordField[] {
  return [...fields].sort((left, right) => {
    if (left.optional !== right.optional) {
      return left.optional ? 1 : -1;
    }

    return left.key.localeCompare(right.key);
  });
}

export function slugCandidates(
  loopies: readonly Pick<LoopyView, "slug" | "description">[],
  prefix: string,
): CompletionCandidate[] {
  const seen = new Map<string, string | undefined>();

  for (const entry of loopies) {
    if (!seen.has(entry.slug)) {
      seen.set(entry.slug, entry.description ?? undefined);
    }
  }

  const candidates = [...seen.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([value, description]) => ({ value, description }));

  return filterPrefix(candidates, prefix);
}

export function hasJsonInput(options: Pick<ReadonlySet<string>, "has">): boolean {
  return INPUT_SOURCE_OPTIONS.some((name) => options.has(name));
}

const INPUT_SOURCE_OPTIONS: readonly string[] = ["input-json", "input-file"];

export function runFlagCandidates(options: {
  readonly command: Command;
  readonly inputSpec: RecordSpec | "schema" | undefined;
  readonly prefix: string;
  readonly afterSeparator: boolean;
  readonly usedOptions: ReadonlySet<string>;
  readonly usedInputs: ReadonlySet<string>;
}): CompletionCandidate[] {
  const { command, inputSpec, prefix, afterSeparator, usedOptions, usedInputs } = options;
  const reserved = new Set([...Object.keys(GLOBAL_OPTIONS), ...Object.keys(command.options)]);
  const jsonInputSelected = hasJsonInput(usedOptions);
  const fields = inputSpec && inputSpec !== "schema" ? sortFields(recordFields(inputSpec)) : [];

  if (afterSeparator) {
    if (jsonInputSelected) {
      return [];
    }

    const candidates = fields.flatMap((field) =>
      usedInputs.has(field.key)
        ? []
        : [{ value: `--${field.key}`, description: fieldDescription(field) }],
    );

    return filterPrefix(candidates, prefix);
  }

  const candidates: CompletionCandidate[] = [];
  const unusedColliding: string[] = [];

  if (!jsonInputSelected) {
    for (const field of fields) {
      if (usedInputs.has(field.key)) {
        continue;
      }

      if (reserved.has(field.key)) {
        unusedColliding.push(field.key);
        continue;
      }

      candidates.push({ value: `--${field.key}`, description: fieldDescription(field) });
    }
  }

  const canSelectInputSource = usedInputs.size === 0 && !jsonInputSelected;

  const commandOptions = Object.fromEntries(
    Object.entries(command.options).filter(
      ([name]) => canSelectInputSource || !INPUT_SOURCE_OPTIONS.includes(name),
    ),
  );

  const collidingSet = new Set(unusedColliding);
  candidates.push(...optionCandidates(commandOptions, usedOptions, "", collidingSet));

  if (!jsonInputSelected && unusedColliding.length > 0) {
    const names = unusedColliding.map((name) => `--${name}`).join(", ");
    candidates.push({ value: "--", description: `Pass reserved input flags (${names})` });
  }

  const shortPrefix = isShortOptionPrefix(prefix) ? prefix : "";
  candidates.push(...optionCandidates(GLOBAL_OPTIONS, usedOptions, shortPrefix, collidingSet));

  return filterPrefix(candidates, prefix);
}

export function inputValueCandidates(options: {
  readonly inputSpec: RecordSpec | "schema" | undefined;
  readonly inputName: string;
  readonly prefix: string;
  readonly style: InlineStyle;
  readonly optionPrefix?: string;
}): CompletionCandidate[] {
  const { inputSpec, inputName, prefix, style, optionPrefix } = options;

  if (!inputSpec || inputSpec === "schema") {
    return [];
  }

  const field = recordFields(inputSpec).find((entry) => entry.key === inputName);

  if (field?.kind !== "boolean") {
    return [];
  }

  return choiceCandidates(["true", "false"], prefix, style, optionPrefix);
}
