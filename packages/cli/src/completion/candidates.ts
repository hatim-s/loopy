import type { LoopyView } from "@loopy/contract";
import { type RecordSpec, recordField, recordFields } from "@loopy/core";
import type { Command, Options } from "../command";
import { GLOBAL_OPTIONS } from "../context";
import type { ValueWord } from "./normalize";
import { COMPLETION_SHELLS, type CompletionCandidate } from "./scripts";

function isShortOptionPrefix(prefix: string): boolean {
  return prefix.startsWith("-") && !prefix.startsWith("--");
}

function filterPrefix(candidates: CompletionCandidate[], prefix: string): CompletionCandidate[] {
  return prefix ? candidates.filter((candidate) => candidate.value.startsWith(prefix)) : candidates;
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

export function choiceCandidates(choices: readonly string[], { prefix, wordPrefix }: ValueWord) {
  return choices.flatMap((choice) =>
    choice.startsWith(prefix) ? [{ value: `${wordPrefix}${choice}` }] : [],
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

export function slugCandidates(
  loopies: readonly Pick<LoopyView, "slug" | "description">[],
  prefix: string,
): CompletionCandidate[] {
  const seen = new Map<string, string | undefined>();

  for (const entry of loopies) {
    if (entry.slug.startsWith(prefix) && !seen.has(entry.slug)) {
      seen.set(entry.slug, entry.description ?? undefined);
    }
  }

  return [...seen.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([value, description]) => ({ value, description }));
}

export function hasJsonInput(options: Pick<ReadonlySet<string>, "has">): boolean {
  return INPUT_SOURCE_OPTIONS.some((name) => options.has(name));
}

const INPUT_SOURCE_OPTIONS: readonly string[] = ["input-json", "input-file"];

export type RunFlags = {
  readonly options: Options;
  readonly prefix: string;
  readonly afterSeparator: boolean;
  readonly usedOptions: ReadonlySet<string>;
  readonly usedInputs: ReadonlySet<string>;
};

export function runFlagCandidates(flags: RunFlags, inputSpec?: RecordSpec | "schema") {
  const { options, prefix, afterSeparator, usedOptions, usedInputs } = flags;
  const jsonInputSelected = hasJsonInput(usedOptions);
  const candidates: CompletionCandidate[] = [];
  const colliding = new Set<string>();

  const fields =
    !jsonInputSelected && inputSpec && inputSpec !== "schema"
      ? recordFields(inputSpec).sort(
          (a, b) => Number(a.optional) - Number(b.optional) || a.key.localeCompare(b.key),
        )
      : [];

  for (const { key, optional, kind } of fields) {
    if (usedInputs.has(key)) {
      continue;
    }

    if (!afterSeparator && (Object.hasOwn(GLOBAL_OPTIONS, key) || Object.hasOwn(options, key))) {
      colliding.add(key);
    } else {
      candidates.push({
        value: `--${key}`,
        description: `${optional ? "optional" : "required"} ${kind}`,
      });
    }
  }

  if (!afterSeparator) {
    const unavailable =
      usedInputs.size || jsonInputSelected
        ? new Set([...usedOptions, ...INPUT_SOURCE_OPTIONS])
        : usedOptions;

    candidates.push(...optionCandidates(options, unavailable, "", colliding));

    if (colliding.size) {
      const names = [...colliding].map((name) => `--${name}`).join(", ");
      candidates.push({ value: "--", description: `Pass reserved input flags (${names})` });
    }

    candidates.push(...optionCandidates(GLOBAL_OPTIONS, usedOptions, prefix, colliding));
  }

  return filterPrefix(candidates, prefix);
}

export function inputValueCandidates(value: ValueWord, inputSpec?: RecordSpec | "schema") {
  if (!inputSpec || inputSpec === "schema" || recordField(inputSpec, value.name) !== "boolean") {
    return [];
  }

  return choiceCandidates(["true", "false"], value);
}
