import { Schema } from "effect";
import { isBoolean, isNumber, isString } from "./validation";

export const jsonSchema = Schema.MutableJson;

export type Json = Schema.Schema.Type<typeof jsonSchema>;

// JSON.parse turns 1e400 into Infinity, which serializes as null; the schema rejects it.
export const jsonTextSchema = Schema.fromJsonString(jsonSchema);

/** Decodes JSON text from argv, files and command output with the rule HTTP bodies use. */
export const decodeJsonText = Schema.decodeUnknownSync(jsonTextSchema);

export function isScalar(value: Json | undefined): value is string | number | boolean {
  return isString(value) || isNumber(value) || isBoolean(value);
}

export const MAX_OUTPUT_BYTES = 1024 * 1024;

export const MAX_LOG_BYTES = 64 * 1024;

export const MAX_PREVIEW_BYTES = 16 * 1024;

const UTF8 = new TextEncoder();

export function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  return UTF8.encode(text);
}

export function utf8ByteLength(text: string): number {
  return UTF8.encode(text).byteLength;
}

export function outputBytes(output: Json): number {
  return utf8ByteLength(JSON.stringify(output));
}
