import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { routes } from "@loopy/contract";
import {
  decodeJsonText,
  errorMessage,
  type Json,
  parseFieldText,
  type RecordSpec,
  recordFields,
  setOwnProperty,
} from "@loopy/core";
import { Effect } from "effect";
import { request } from "./client";
import type { CliContext, Context } from "./context";
import { CliError, cliIO } from "./errors";

export const INPUT_JSON = {
  type: "string",
  value: "json",
  description: "Input as a JSON object.",
} as const;

export const INPUT_FILE = {
  type: "string",
  value: "file",
  description: "Read JSON input from a file.",
} as const;

export const INPUT_SOURCE_HINT =
  "Choose one input source: named flags, --input-json, or --input-file.";

export const parseJsonText = (text: string, label: string) =>
  Effect.try({
    try: () => decodeJsonText(text),
    catch: (cause) =>
      new CliError({ message: `${label} must be valid JSON: ${errorMessage(cause)}`, cause }),
  });

export const jsonInput = Effect.fn(function* (context: CliContext) {
  const text = context.values["input-json"];
  const file = context.values["input-file"];

  const raw =
    file === undefined
      ? (text ?? "{}")
      : yield* cliIO(() => Bun.file(resolve(context.cwd, file)).text());

  return yield* parseJsonText(raw, file === undefined ? "JSON input" : "Input file");
});

function coerce(text: string, kind: RecordSpec[string], key: string) {
  const parsed = parseFieldText(kind, text);

  if (parsed.ok) {
    return Effect.succeed(parsed.value);
  }

  return Effect.fail(
    new CliError({
      message:
        parsed.reason === "json"
          ? `Input --${key} must be valid JSON.`
          : `Input --${key} must be a ${kind}. Provide a valid value.`,
    }),
  );
}

const recordInput = Effect.fn(function* (spec: RecordSpec, context: CliContext) {
  const input = Object.fromEntries<Json>(Object.entries(context.namedInput ?? {}));

  const prompt = yield* Effect.acquireRelease(
    Effect.sync(() =>
      process.stdin.isTTY && process.stderr.isTTY
        ? createInterface({ input: process.stdin, output: process.stderr })
        : undefined,
    ),
    (prompt) => Effect.sync(() => prompt?.close()),
  );

  for (const { key, optional, kind } of recordFields(spec)) {
    const supplied = Object.hasOwn(input, key) ? context.namedInput?.[key] : undefined;

    const value =
      supplied ??
      (!optional && prompt
        ? yield* cliIO((signal) => prompt.question(`${key}: `, { signal }))
        : undefined);

    if (value !== undefined) {
      setOwnProperty(input, key, yield* coerce(value, kind, key));
    }
  }

  return input;
}, Effect.scoped);

export const graphInput = Effect.fn(function* (context: Context & CliContext, slug: string) {
  const { "input-json": text, "input-file": file } = context.values;

  if (text !== undefined || file !== undefined) {
    if (context.namedInput || (text !== undefined && file !== undefined)) {
      return yield* new CliError({ message: INPUT_SOURCE_HINT });
    }

    return yield* jsonInput(context);
  }

  const { input } = yield* request(context, routes.definition, {
    params: { slug },
    query: { workspace: context.cwd },
  });

  if (input === "schema") {
    return yield* new CliError({ message: "Graph input requires a record schema." });
  }

  return yield* recordInput(input, context);
});
