import { type CommandFlagSpec, type CommandVariants, checkCommandFlags } from "@loopy/core";
import {
  type CommandDeclaration,
  type CommandDefinition,
  type CommandOperands,
  type PositionalDefinition,
  type Prepare,
  parsedPreset,
  platformVariants,
} from "../descriptor";
import { type AuthorValue, RefValue } from "./ref";

export type CommandArguments = CommandOperands<string | RefValue, AuthorValue>;

type Parsed = { prepare?: Prepare } | null;

export type RenderedCommand = {
  key: string;
  argv: readonly (string | RefValue)[];
  flags: Readonly<Record<string, AuthorValue>>;
  flagSpec: CommandFlagSpec | null;
  variants: CommandVariants;
  okExitCodes: readonly number[];
};

function flagSpec(descriptor: CommandDefinition): CommandFlagSpec {
  return {
    path: [...(descriptor.path ?? [])],
    flags: { ...descriptor.flags },
    style: descriptor.style ?? "space",
    positionalSeparator: Boolean(descriptor.positionalSeparator && !descriptor.revisionPaths),
    flagsAfterPositionals: descriptor.flagsAfterPositionals ?? false,
  };
}

function checkArity(
  positionals: readonly PositionalDefinition[] | undefined,
  args: readonly unknown[],
  key: string,
) {
  if (!positionals) {
    return;
  }

  const minimum = positionals.filter((part) => !part.optional).length;
  const maximum = positionals.some((part) => part.variadic) ? Infinity : positionals.length;

  if (args.length < minimum || args.length > maximum) {
    const count = maximum === Infinity ? `at least ${minimum}` : `${minimum} to ${maximum}`;
    throw new Error(
      `Command '${key}' expected ${count} positional arguments. Supply args with the expected count.`,
    );
  }
}

function argv(descriptor: CommandDefinition, input: CommandArguments) {
  const args = input.args ?? [];

  if (!descriptor.revisionPaths) {
    return [descriptor.program, ...args];
  }

  return [
    descriptor.program,
    ...args,
    ...(input.revisions ?? []),
    ...(input.paths?.length ? ["--", ...input.paths] : []),
  ];
}

const deferred = (value: AuthorValue) => value instanceof RefValue;

/** Each declared variant must accept the same author flags, since the executing host picks one. */
function variants(
  descriptor: CommandDeclaration,
  input: CommandArguments,
  flags: Readonly<Record<string, AuthorValue>>,
  parsed: Parsed,
): CommandVariants {
  const result: CommandVariants = {};

  for (const definition of platformVariants(descriptor)) {
    const spec = flagSpec(definition);
    const preset = parsed ? { ...parsedPreset(definition, input) } : {};
    checkCommandFlags(spec, { ...flags, ...preset }, deferred);
    result[definition.platform] = { program: definition.program, flagSpec: spec, preset };
  }

  return result;
}

export function commandArgv(
  key: string,
  descriptor: CommandDeclaration,
  input: CommandArguments,
  parsed: Parsed,
): RenderedCommand {
  const unprepared = {
    ...input,
    flags: parsed ? { ...input.flags, ...parsedPreset(descriptor, input) } : input.flags,
  };

  const prepared = parsed?.prepare ? parsed.prepare(unprepared) : unprepared;
  const flags = prepared.flags ?? {};
  const spec = flagSpec(descriptor);

  checkArity(
    parsed ? (descriptor.parsedPositionals ?? descriptor.positionals) : descriptor.positionals,
    prepared.args ?? [],
    key,
  );
  checkCommandFlags(spec, flags, deferred);

  return {
    key,
    argv: argv(descriptor, prepared),
    flags,
    flagSpec: spec,
    variants: variants(descriptor, input, flags, parsed),
    okExitCodes: descriptor.okExitCodes ?? [0],
  };
}
