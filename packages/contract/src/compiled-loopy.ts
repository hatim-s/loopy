import { graphSchema, hashSchema, nodeIdSchema, struct } from "@loopy/core";
import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";
import { base64Bytes } from "./codec";
import { sourceArtifactSchema } from "./source-artifact";

const bundleReferenceSchema = struct({ nodeId: nodeIdSchema, bundleHash: hashSchema });

export const putLoopyBodySchema = struct({
  graph: graphSchema,
  revision: hashSchema,
  bundles: Schema.Array(struct({ ...bundleReferenceSchema.fields, bytes: base64Bytes })).pipe(
    Schema.mutable,
  ),
  source: struct({ path: Schema.String, workspace: Schema.String }),
  sourceArtifact: Schema.optional(sourceArtifactSchema),
  replace: Schema.Boolean,
});

export type PutLoopyBody = Schema.Schema.Type<typeof putLoopyBodySchema>;

// A later node may reference bytes already supplied in this upload. Every supplied
// byte array still has to match its hash, even when another node claims the same hash.
const sharedBundles = Schema.Array(
  struct({ ...bundleReferenceSchema.fields, bytes: Schema.optional(base64Bytes) }),
).pipe(
  Schema.decodeTo(Schema.toType(putLoopyBodySchema.fields.bundles), {
    decode: SchemaGetter.transformEffect((entries) => {
      const known = new Map<string, Uint8Array<ArrayBuffer>>();
      const bundles: PutLoopyBody["bundles"] = [];

      for (const { nodeId, bundleHash, bytes } of entries) {
        const content = bytes ?? known.get(bundleHash);

        if (!content) {
          return Effect.fail(
            new SchemaIssue.InvalidValue({
              message: "Supply bytes for the first use of each bundle.",
            }),
          );
        }

        known.set(bundleHash, content);
        bundles.push({ nodeId, bundleHash, bytes: content });
      }

      return Effect.succeed(bundles);
    }),
    encode: SchemaGetter.transform((bundles) => {
      const known = new Map<string, Uint8Array<ArrayBuffer>>();

      return bundles.map(({ nodeId, bundleHash, bytes }) => {
        const prior = known.get(bundleHash);

        if (
          prior === bytes ||
          (prior?.length === bytes.length && prior.every((byte, i) => byte === bytes[i]))
        ) {
          return { nodeId, bundleHash };
        }

        known.set(bundleHash, bytes);

        return { nodeId, bundleHash, bytes };
      });
    }),
  }),
);

export const saveRevisionBodySchema = struct({
  ...putLoopyBodySchema.fields,
  bundles: sharedBundles,
});

// Description, schedule, mode, secrets, scope and input live in graph.meta and graph.input.
export const savedLoopySchema = struct({
  version: Schema.Literal(3),
  slug: Schema.String,
  graph: graphSchema,
  revision: hashSchema,
  bundles: Schema.Array(bundleReferenceSchema).pipe(Schema.mutable),
  source: Schema.String,
  savedAt: Schema.String,
});

export type SavedLoopy = Schema.Schema.Type<typeof savedLoopySchema>;
