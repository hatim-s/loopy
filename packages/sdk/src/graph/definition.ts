import {
  authorMetaSchema,
  FIELD_TYPES,
  inputValidationIssue,
  inputValidationSchema,
  isRecord,
  type RecordSpec,
  type SecretDeclaration,
  validateEnvironmentName,
  validateSchedule,
  validateSecretName,
  validateSlug,
} from "@loopy/core";
import { Result, Schema, SchemaIssue } from "effect";
import type { AuthorSecrets, LoopyDefinition } from "./loopy";

const definitionFields = {
  ...authorMetaSchema.fields,
  // The builder reports reserved field names with its own label rule.
  input: Schema.Record(Schema.String, Schema.Literals(FIELD_TYPES)),
  inputValidation: Schema.optional(inputValidationSchema),
  run: Schema.Unknown,
} satisfies Record<keyof LoopyDefinition<RecordSpec>, Schema.Constraint>;

const definitionSchema = Schema.Struct(definitionFields);

const decodeDefinition = Schema.decodeUnknownResult(definitionSchema, {
  onExcessProperty: "error",
});

/** Same-name bindings stay plain names, so both author forms compile to one graph and revision. */
function secretDeclarations(secrets: AuthorSecrets): SecretDeclaration[] {
  if (!isRecord(secrets)) {
    secrets.forEach(validateSecretName);

    return [...secrets];
  }

  return Object.entries(secrets).map(([env, secret]) => {
    validateEnvironmentName(env);
    validateSecretName(secret);

    return env === secret ? secret : { env, secret };
  });
}

const formatIssue = SchemaIssue.makeFormatterDefault();

// BOUNDARY: JavaScript author definitions need validation before their metadata enters a graph.
export function parseDefinition(name: string, value: unknown) {
  validateSlug(name);
  const decoded = decodeDefinition(value);

  if (Result.isFailure(decoded)) {
    throw new Error(`Loopy definition '${name}' is invalid: ${formatIssue(decoded.failure.issue)}`);
  }

  const { input, inputValidation, description, schedule, secrets, mode, scope } = decoded.success;

  if (schedule !== null) {
    validateSchedule(schedule);
  }

  const issue = inputValidation && inputValidationIssue(inputValidation, input);

  if (issue) {
    throw new Error(issue);
  }

  return {
    input,
    inputValidation,
    meta: { description, schedule, secrets: secretDeclarations(secrets), mode, scope },
  };
}
