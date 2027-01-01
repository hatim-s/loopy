import {
  type Duration,
  type GraphRetry,
  type OutSchema,
  parseArgv,
  type RateLimit,
} from "@loopy/core";
import {
  type CommandDeclaration,
  type CommandDescriptor,
  type Prepare,
  validateCommandDeclaration,
} from "../../descriptor";
import { type GraphBuilder, retryPolicy } from "../builder";
import { type CommandArguments, commandArgv, type RenderedCommand } from "../command-argv";
import type { CommandInput, CommandRawInput } from "../command-input";
import { currentBuilder } from "../loopy";
import { type Ref, type RefValue, serialize, serializeValues } from "../ref";
import type { Infer, SchemaFields } from "../types";

type Options = {
  label?: string;
  cwd?: string | Ref<string>;
  env?: Record<string, string | Ref<string>>;
  stdin?: string | Ref<string>;
  timeout?: Duration;
  maxOutputBytes?: number;
  retry?: Partial<GraphRetry>;
  rateLimit?: RateLimit;
};

export const commandOutput = {
  kind: "record",
  fields: { stdout: "string", stderr: "string", exitCode: "number" },
} as const;

type CommandOutput = Ref<Infer<typeof commandOutput>, SchemaFields<typeof commandOutput>>;

type CallArguments<I> = I extends { args: readonly unknown[] }
  ? [input: I, options?: Options]
  : [input?: I, options?: Options];

export type CommandCall<
  D extends CommandDeclaration,
  S extends OutSchema,
  R extends CommandDeclaration = D,
> = {
  (...args: CallArguments<CommandInput<D>>): Ref<Infer<S>, SchemaFields<S>>;
  raw: (...args: CallArguments<CommandRawInput<R>>) => CommandOutput;
};

/** Parsed calls apply presets and exclusions. A null module selects the built-in parser. */
export type CallMode<S extends OutSchema = OutSchema> = {
  out: S;
  prepare?: Prepare;
  parser: { module: string | null } | null;
};

const rawMode = { out: commandOutput, parser: null };

function addCommand<S extends OutSchema>(
  builder: GraphBuilder,
  node: RenderedCommand,
  options: Options,
  { out, parser }: CallMode<S>,
) {
  return builder.add<Infer<S>, SchemaFields<S>>(
    {
      kind: "command",
      key: node.key,
      out,
      argv: node.argv.map((arg) => serialize(arg, builder)),
      flags: serializeValues(node.flags, builder),
      flagSpec: node.flagSpec,
      variants: node.variants,
      options: {
        cwd: serialize(options.cwd, builder),
        env: serializeValues(options.env ?? {}, builder),
        stdin: serialize(options.stdin, builder),
        timeout: options.timeout ?? null,
        maxOutputBytes: options.maxOutputBytes ?? null,
      },
      rateLimit: options.rateLimit ?? null,
      retry: retryPolicy(options.retry),
      okExitCodes: [...node.okExitCodes],
      parse: parser && { module: parser.module, bundleHash: null },
    },
    options.label ?? null,
  );
}

export function commandCall<
  D extends CommandDeclaration,
  S extends OutSchema,
  R extends CommandDeclaration,
>(key: string, descriptor: D, mode: CallMode<S>, rawDescriptor: R): CommandCall<D, S, R> {
  new Set([descriptor, rawDescriptor]).forEach(validateCommandDeclaration);

  function call(...args: CallArguments<CommandInput<D>>): Ref<Infer<S>, SchemaFields<S>>;
  function call(
    input: CommandArguments = {},
    options: Options = {},
  ): Ref<Infer<S>, SchemaFields<S>> {
    return addCommand(currentBuilder(), commandArgv(key, descriptor, input, mode), options, mode);
  }

  function raw(...args: CallArguments<CommandRawInput<R>>): CommandOutput;
  function raw(input: CommandArguments = {}, options: Options = {}): CommandOutput {
    return addCommand(
      currentBuilder(),
      commandArgv(key, rawDescriptor, input, null),
      options,
      rawMode,
    );
  }

  return Object.assign(call, { raw });
}

export function defineCommand<const D extends CommandDescriptor>(
  descriptor: D & { parse?: never },
): CommandCall<D, typeof commandOutput>;
export function defineCommand<const S extends OutSchema, const D extends CommandDescriptor>(
  descriptor: D & { parse: string },
  out: S,
): CommandCall<D, S>;
export function defineCommand<const S extends OutSchema, const D extends CommandDescriptor>(
  descriptor: D,
  out?: S,
) {
  if (!descriptor.key) {
    throw new Error(
      "defineCommand requires a nonempty key, such as 'gh.pr.create'. Add a key to the descriptor.",
    );
  }

  const parser = descriptor.parse === undefined ? null : { module: descriptor.parse };

  return commandCall(descriptor.key, descriptor, { out: out ?? commandOutput, parser }, descriptor);
}

function shell(key: string, argv: readonly (string | RefValue)[], options: Options) {
  return addCommand(
    currentBuilder(),
    { key, argv, flags: {}, flagSpec: null, variants: {}, okExitCodes: [0] },
    options,
    rawMode,
  );
}

function exec(argv: readonly (string | RefValue)[], options: Options = {}) {
  return shell("sh.exec", argv, options);
}

function run(line: string, options: Options = {}) {
  return shell("sh.run", parseArgv(line), options);
}

export const sh = Object.assign(exec, { exec, run });
