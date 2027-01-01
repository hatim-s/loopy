import { Effect, Result, Schema, SchemaGetter, SchemaIssue } from "effect";
import { Base64 } from "effect/encoding";
import { PAGE_LIMIT } from "./limits";

export const boundaryOptions = { onExcessProperty: "error" } as const;

export const decodeBoundary = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema, boundaryOptions);

export const encodeBoundary = <S extends Schema.ConstraintEncoder<unknown>>(schema: S) =>
  Schema.encodeUnknownSync(schema, boundaryOptions);

export const decodeJson = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema), boundaryOptions);

// URL search values arrive as text; typed callers pass numbers.
export const queryNumber = Schema.Union([Schema.String, Schema.Finite]).pipe(
  Schema.decodeTo(Schema.Finite, {
    decode: SchemaGetter.transform(Number),
    encode: SchemaGetter.transform((value) => value),
  }),
);

export const queryCounter = queryNumber
  .check(Schema.isInt())
  .check(Schema.isGreaterThanOrEqualTo(0));

export const queryPositiveInt = queryNumber.check(Schema.isInt()).check(Schema.isGreaterThan(0));

export const pageLimit = (fallback: number) =>
  queryPositiveInt
    .check(Schema.isLessThanOrEqualTo(PAGE_LIMIT))
    .pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));

export function isIsoDateTime(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) {
    return false;
  }

  const date = new Date(value);

  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export const isoDateTime = Schema.String.check(
  Schema.makeFilter(isIsoDateTime, {
    message: "Supply an ISO UTC timestamp with millisecond precision.",
  }),
);

export function base64Encode(bytes: Uint8Array): string {
  return Base64.encode(bytes);
}

// Web Crypto requires bytes backed by a plain ArrayBuffer.
const isBufferBytes = (value: unknown): value is Uint8Array<ArrayBuffer> =>
  value instanceof Uint8Array && value.buffer instanceof ArrayBuffer;

export const base64Bytes = Schema.String.pipe(
  Schema.decodeTo(Schema.declare(isBufferBytes), {
    decode: SchemaGetter.transformEffect((text) => {
      const decoded = Base64.decode(text);

      // The decoder also accepts line breaks and nonzero padding bits.
      if (
        Result.isFailure(decoded) ||
        !isBufferBytes(decoded.success) ||
        Base64.encode(decoded.success) !== text
      ) {
        return Effect.fail(new SchemaIssue.InvalidValue({ message: "Supply canonical base64." }));
      }

      return Effect.succeed(decoded.success);
    }),
    encode: SchemaGetter.transform(base64Encode),
  }),
);
