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

export type LoopyDefinition<S extends RecordSpec> = {
  [K in Exclude<keyof GraphMeta, "schedule">]?: NonNullable<GraphMeta[K]>;
} & {
  schedule?: { cron: string; tz?: string };
  input: S;
  inputValidation?: InputValidation;
  run(context: { input: Ref<InferRecord<S>, InferRecord<S>> }): AuthorValue;
};

/** The compiled graph `loopy()` returns; a definition file default-exports it. */
export type LoopyGraph = Graph;

export function loopy<const S extends RecordSpec>(
  name: string,
  definition: LoopyDefinition<S>,
): LoopyGraph {
  const { input, inputValidation, meta } = parseDefinition(name, definition);
  const builder = new GraphBuilder(name, input, meta, inputValidation);

  return builder.run(() =>
    builder.finish(
      definition.run({
        input: builder.ref<InferRecord<S>, InferRecord<S>>(INPUT_REF, {
          kind: "record",
          fields: input,
        }),
      }),
    ),
  );
}
