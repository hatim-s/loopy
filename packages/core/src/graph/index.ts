import { Effect, Schema } from "effect";
import { counter, struct } from "../codec";
import { nodeSchema } from "./nodes";
import { secretDeclarationSchema } from "./secrets";
import { graphRecord, nodeIdSchema, recordSpecSchema, refSchema } from "./values";

export { arms, bindingIds } from "./context";

export * from "./key";

export * from "./node-id";

export * from "./node-run";

export * from "./nodes";

export { type SecretBinding, type SecretDeclaration, secretBinding } from "./secrets";

export * from "./values";

// Control nodes name their arm entries in their own fields, so edges carry only sequence and joins.
export const edgeSchema = struct({
  from: nodeIdSchema,
  to: nodeIdSchema,
  kind: Schema.Literals(["next", "join"]),
});

export type Edge = Schema.Schema.Type<typeof edgeSchema>;

const DIAGNOSTIC_CODES = [
  "duplicate_label",
  "reserved_name",
  "inactive_builder",
  "duplicate_node",
  "duplicate_ref",
  "missing_endpoint",
  "missing_entry",
  "unresolved_ref",
  "out_of_scope_ref",
  "predicate_type",
  "format_type",
  "input_validation",
  "invalid_size",
  "missing_arm",
  "invalid_scope",
  "cycle",
] as const;

export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export const diagnosticSchema = struct({
  code: Schema.Literals(DIAGNOSTIC_CODES),
  message: Schema.String,
  node: Schema.NullOr(nodeIdSchema),
});

export type Diagnostic = Schema.Schema.Type<typeof diagnosticSchema>;

export const EXECUTION_MODES = ["sandbox", "full"] as const;

export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const LOOPY_SCOPES = ["project", "global"] as const;

export const DEFAULT_TIME_ZONE = "UTC";

export const graphMetaSchema = struct({
  description: Schema.NullOr(Schema.String),
  schedule: Schema.NullOr(struct({ cron: Schema.String, tz: Schema.String })),
  secrets: Schema.Array(secretDeclarationSchema).pipe(Schema.mutable),
  mode: Schema.Literals(EXECUTION_MODES),
  scope: Schema.Literals(LOOPY_SCOPES),
});

export type GraphMeta = Schema.Schema.Type<typeof graphMetaSchema>;

const withDefault = <S extends Schema.Constraint>(schema: S, value: S["Encoded"]) =>
  Schema.withDecodingDefault(Effect.succeed(value))(schema);

export const authorMetaSchema = Schema.Struct({
  description: withDefault(Schema.NullOr(Schema.String), null),
  schedule: withDefault(
    Schema.NullOr(
      Schema.Struct({ cron: Schema.String, tz: withDefault(Schema.String, DEFAULT_TIME_ZONE) }),
    ),
    null,
  ),
  secrets: withDefault(
    Schema.Union([Schema.Array(Schema.String), Schema.Record(Schema.String, Schema.String)]),
    [],
  ),
  mode: withDefault(Schema.Literals(EXECUTION_MODES), "sandbox"),
  scope: withDefault(Schema.Literals(LOOPY_SCOPES), "project"),
});

const UNKNOWN_KEY_MODES = ["strip", "reject", "passthrough"] as const;

export const inputValidationSchema = struct({
  minItems: graphRecord(counter),
  unknownKeys: Schema.Literals(UNKNOWN_KEY_MODES),
  root: Schema.optional(Schema.Literal("json")),
});

export type InputValidation = Schema.Schema.Type<typeof inputValidationSchema>;

export const graphSchema = struct({
  meta: graphMetaSchema,
  version: Schema.Literal(1),
  name: Schema.String,
  input: Schema.Union([recordSpecSchema, Schema.Literal("schema")]),
  inputValidation: Schema.optional(inputValidationSchema),
  nodes: Schema.Array(nodeSchema).pipe(Schema.mutable),
  edges: Schema.Array(edgeSchema).pipe(Schema.mutable),
  entry: nodeIdSchema,
  outputs: Schema.NullOr(refSchema),
});

export type Graph = Schema.Schema.Type<typeof graphSchema>;
