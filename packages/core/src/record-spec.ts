import type { FieldType, OutSchema, RecordSpec } from "./graph/values";
import { type Json, MAX_OUTPUT_BYTES, utf8ByteLength } from "./json";
import { decodeJsonText, isBoolean, isNumber, isRecord, isString } from "./validation";

export function fieldKey(field: string): string {
  return field.endsWith("?") ? field.slice(0, -1) : field;
}

export type RecordField = { key: string; optional: boolean; kind: FieldType };

export function recordFields(spec: RecordSpec): RecordField[] {
  return Object.entries(spec).map(([field, kind]) => ({
    key: fieldKey(field),
    optional: field.endsWith("?"),
    kind,
  }));
}

export function recordField(spec: RecordSpec, key: string): FieldType | undefined {
  const optional = `${key}?`;

  if (!key.endsWith("?") && Object.hasOwn(spec, key)) {
    // Both spellings can occur in a stored schema. Keep its declaration order.
    return Object.hasOwn(spec, optional)
      ? recordFields(spec).find((field) => field.key === key)?.kind
      : spec[key];
  }

  return Object.hasOwn(spec, optional) ? spec[optional] : undefined;
}

const isFiniteNumber = (value: Json) => isNumber(value) && Number.isFinite(value);

export function isFieldValue(kind: FieldType, value: Json | undefined): boolean {
  switch (kind) {
    case "string":
      return isString(value);
    case "number":
      return value !== undefined && isFiniteNumber(value);
    case "boolean":
      return isBoolean(value);
    case "json":
      return value !== undefined;
    case "string[]":
      return Array.isArray(value) && value.every(isString);
    case "number[]":
      return Array.isArray(value) && value.every(isFiniteNumber);
    case "boolean[]":
      return Array.isArray(value) && value.every(isBoolean);
    case "json[]":
      return Array.isArray(value);
  }
}

function matchesRecordSpec(value: Json, spec: RecordSpec): boolean {
  return (
    isRecord(value) &&
    recordFields(spec).every(({ key, optional, kind }) => {
      const field = Object.hasOwn(value, key) ? value[key] : undefined;

      return (optional && field === undefined) || isFieldValue(kind, field);
    })
  );
}

/** The store writes the same JSON that passed this size check. */
export function encodeInlineOutput(value: Json): string | undefined {
  const text = JSON.stringify(value);

  // A UTF-16 code unit accounts for one to three UTF-8 bytes. Only the
  // ambiguous range needs a second pass over the encoded output.
  if (text.length * 3 <= MAX_OUTPUT_BYTES) {
    return text;
  }

  return text.length <= MAX_OUTPUT_BYTES && utf8ByteLength(text) <= MAX_OUTPUT_BYTES
    ? text
    : undefined;
}

export type OutSchemaIssue = "output_limit" | "mismatch";

export function checkOutSchema(value: Json, schema: OutSchema): OutSchemaIssue | null {
  if (encodeInlineOutput(value) === undefined) {
    return "output_limit";
  }

  const valid =
    schema.kind === "value"
      ? isFieldValue(schema.type, value)
      : matchesRecordSpec(value, schema.fields);

  return valid ? null : "mismatch";
}

const OUT_SCHEMA_MESSAGES = {
  output_limit: `exceeds the ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB inline limit.`,
  mismatch: "does not match its declared schema.",
} satisfies Record<OutSchemaIssue, string>;

export function outSchemaMessage(subject: string, issue: OutSchemaIssue): string {
  return `${subject} ${OUT_SCHEMA_MESSAGES[issue]}`;
}

type FieldText = { ok: true; value: Json } | { ok: false; reason: "json" | "kind" };

/** Turns one CLI argument or form control into a field value. Callers word the failure. */
export function parseFieldText(kind: FieldType, text: string): FieldText {
  switch (kind) {
    case "string":
      return { ok: true, value: text };
    case "number":
      return text.trim() !== "" && Number.isFinite(Number(text))
        ? { ok: true, value: Number(text) }
        : { ok: false, reason: "kind" };
    case "boolean":
      return text === "true" || text === "false"
        ? { ok: true, value: text === "true" }
        : { ok: false, reason: "kind" };
    default: {
      let value: Json;

      try {
        value = decodeJsonText(text);
      } catch {
        return { ok: false, reason: "json" };
      }

      return isFieldValue(kind, value) ? { ok: true, value } : { ok: false, reason: "kind" };
    }
  }
}
