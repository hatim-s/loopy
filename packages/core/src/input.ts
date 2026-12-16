import type { Graph, InputValidation } from "./graph";
import { elementType, type FieldType, type RecordSpec } from "./graph/values";
import type { Json } from "./json";
import { matchesRecordSpec, type RecordField, recordField, recordFields } from "./record-spec";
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

function unknownInput(input: Record<string, Json>, known: readonly string[]) {
  const unknown = Object.keys(input).find((key) => !known.includes(key));

  return unknown === undefined
    ? null
    : `Unknown input '${unknown}'. Expected inputs: ${known.join(", ") || "none"}.`;
}

function fieldIssue(input: Record<string, Json>, { key, optional, kind }: RecordField) {
  const value = Object.hasOwn(input, key) ? input[key] : undefined;

  if (value === undefined) {
    return optional
      ? null
      : `Missing required input '${key}', which must be ${FIELD_EXPECTATIONS[kind]}.`;
  }

  return matchesRecordSpec({ value }, { value: kind })
    ? null
    : `Input '${key}' must be ${FIELD_EXPECTATIONS[kind]}.`;
}

function minimumIssue(input: Record<string, Json>, key: string, minimum: number) {
  const value = Object.hasOwn(input, key) ? input[key] : undefined;

  if (value === undefined || (Array.isArray(value) && value.length >= minimum)) {
    return null;
  }

  return `Input '${key}' needs at least ${minimum} ${minimum === 1 ? "item" : "items"}.`;
}

/** Names the first input field that fails, so a caller can fix it without reading the graph. */
function inputIssue(
  input: Record<string, Json>,
  spec: RecordSpec,
  validation: InputValidation | undefined,
): string | null {
  const fields = recordFields(spec);

  const unknown =
    (validation?.unknownKeys ?? "reject") === "reject"
      ? unknownInput(
          input,
          fields.map(({ key }) => key),
        )
      : null;

  return (
    unknown ??
    fields.map((field) => fieldIssue(input, field)).find((issue) => issue !== null) ??
    Object.entries(validation?.minItems ?? {})
      .map(([key, minimum]) => minimumIssue(input, key, minimum))
      .find((issue) => issue !== null) ??
    null
  );
}

export function validateGraphInput(graph: Pick<Graph, "input" | "inputValidation">, input: Json) {
  const spec = graph.input;

  if (graph.inputValidation?.root === "json") {
    return { ok: true as const, value: input };
  }

  if (spec === "schema" || !isRecord(input)) {
    return { ok: false as const, error: "Graph input requires a record schema and an object." };
  }

  const issue = inputIssue(input, spec, graph.inputValidation);

  if (issue !== null) {
    return { ok: false as const, error: issue };
  }

  const fields = recordFields(spec);

  return {
    ok: true as const,
    value:
      graph.inputValidation?.unknownKeys === "strip"
        ? Object.fromEntries(
            Object.entries(input).filter(([key]) => fields.some((field) => field.key === key)),
          )
        : input,
  };
}
