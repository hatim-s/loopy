import type { Graph, InputValidation } from "./graph";
import { elementType, type FieldType, type RecordSpec } from "./graph/values";
import type { Json } from "./json";
import { isFieldValue, type RecordField, recordField, recordFields } from "./record-spec";
import { isRecord } from "./validation";

// A decoded validation must also agree with the record fields it constrains.
export function inputValidationIssue(validation: InputValidation, fields: RecordSpec) {
  for (const key of Object.keys(validation.minItems)) {
    if (elementType(recordField(fields, key) ?? null) === null) {
      return `Input minimum '${key}' requires an array field.`;
    }
  }

  if (
    validation.root === "json" &&
    (validation.unknownKeys !== "passthrough" ||
      Object.keys(validation.minItems).length > 0 ||
      recordFields(fields).some(({ optional, kind }) => !optional || kind !== "json"))
  ) {
    return "JSON input roots require passthrough, optional JSON field hints and no array constraints.";
  }

  return null;
}

const FIELD_EXPECTATIONS = {
  string: "a string",
  number: "a finite number",
  boolean: "true or false",
  json: "a JSON value",
  "string[]": "an array of strings",
  "number[]": "an array of finite numbers",
  "boolean[]": "an array of booleans",
  "json[]": "an array",
} satisfies Record<FieldType, string>;

function fieldIssue(input: Record<string, Json>, { key, optional, kind }: RecordField) {
  const value = Object.hasOwn(input, key) ? input[key] : undefined;

  if (value === undefined) {
    return optional
      ? null
      : `Missing required input '${key}', which must be ${FIELD_EXPECTATIONS[kind]}.`;
  }

  return isFieldValue(kind, value) ? null : `Input '${key}' must be ${FIELD_EXPECTATIONS[kind]}.`;
}

function minimumIssue(input: Record<string, Json>, key: string, minimum: number) {
  const value = Object.hasOwn(input, key) ? input[key] : undefined;

  if (value === undefined || (Array.isArray(value) && value.length >= minimum)) {
    return null;
  }

  return `Input '${key}' needs at least ${minimum} ${minimum === 1 ? "item" : "items"}.`;
}

export function validateGraphInput(graph: Pick<Graph, "input" | "inputValidation">, input: Json) {
  const spec = graph.input;

  if (graph.inputValidation?.root === "json") {
    return { ok: true as const, value: input };
  }

  if (spec === "schema" || !isRecord(input)) {
    return { ok: false as const, error: "Graph input requires a record schema and an object." };
  }

  const policy = graph.inputValidation?.unknownKeys ?? "reject";
  const fields = recordFields(spec);
  const keys = fields.map(({ key }) => key);
  const known = new Set(keys);

  if (policy === "reject") {
    const unknown = Object.keys(input).find((key) => !known.has(key));

    if (unknown !== undefined) {
      return {
        ok: false as const,
        error: `Unknown input '${unknown}'. Expected inputs: ${keys.join(", ") || "none"}.`,
      };
    }
  }

  for (const field of fields) {
    const error = fieldIssue(input, field);

    if (error !== null) {
      return { ok: false as const, error };
    }
  }

  for (const [key, minimum] of Object.entries(graph.inputValidation?.minItems ?? {})) {
    const error = minimumIssue(input, key, minimum);

    if (error !== null) {
      return { ok: false as const, error };
    }
  }

  return {
    ok: true as const,
    value:
      policy === "strip"
        ? Object.fromEntries(Object.entries(input).filter(([key]) => known.has(key)))
        : input,
  };
}
