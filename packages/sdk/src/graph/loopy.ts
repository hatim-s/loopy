import {
  type Graph,
  type GraphMeta,
  INPUT_REF,
  type InputValidation,
  type RecordSpec,
} from "@loopy/core";
import { GraphBuilder } from "./builder";
import { parseDefinition } from "./definition";
import type { AuthorValue, Ref } from "./ref";
import type { InferRecord } from "./types";
import { refuse } from "./validate";

/**
 * Stored secrets that every step reads from its environment. A list keeps the stored names. A map
 * binds each environment variable to a stored name: `{ OPENAI_API_KEY: "openai-personal" }`.
 */
export type AuthorSecrets = readonly string[] | Readonly<Record<string, string>>;

export type LoopyDefinition<S extends RecordSpec> = {
  [K in Exclude<keyof GraphMeta, "schedule" | "secrets">]?: NonNullable<GraphMeta[K]>;
} & {
  schedule?: { cron: string; tz?: string };
  secrets?: AuthorSecrets;
  input: S;
  inputValidation?: InputValidation;
  run(context: { input: Ref<InferRecord<S>, InferRecord<S>> }): AuthorValue;
};

/** The compiled graph `loopy()` returns; a definition file default-exports it. */
export type LoopyGraph = Graph;

let activeBuilder: GraphBuilder | null = null;

export function currentBuilder(): GraphBuilder {
  return (
    activeBuilder ?? refuse("inactive_builder", "Create nodes inside a synchronous loopy run.")
  );
}

export function loopy<const S extends RecordSpec>(
  name: string,
  definition: LoopyDefinition<S>,
): LoopyGraph {
  const { input, inputValidation, meta } = parseDefinition(name, definition);
  const builder = new GraphBuilder(name, input, meta, inputValidation);

  if (activeBuilder) {
    refuse("inactive_builder", "Finish the active builder before starting another loopy.");
  }

  activeBuilder = builder;

  try {
    const ref = builder.ref<InferRecord<S>, InferRecord<S>>(INPUT_REF, {
      kind: "record",
      fields: input,
    });

    return builder.finish(definition.run({ input: ref }));
  } finally {
    activeBuilder = null;
  }
}
