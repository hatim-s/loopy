import { Schema } from "effect";
import { utf8ByteLength } from "./json";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

const SECRET_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

const ENVIRONMENT_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function validateSlug(slug: string): void {
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(
      `Slug '${slug}' is invalid. A slug must contain 1-80 lowercase letters, numbers, or hyphens, starting with a letter or number.`,
    );
  }
}

const SECRET_NAME_MESSAGE =
  "Secret names must contain 1-80 letters, numbers, dots, underscores, or hyphens, starting with a letter or number.";

export function validateSecretName(name: string): void {
  if (!SECRET_NAME_PATTERN.test(name)) {
    throw new Error(SECRET_NAME_MESSAGE);
  }
}

export const environmentNameSchema = Schema.String.check(
  Schema.isPattern(ENVIRONMENT_NAME_PATTERN),
);

/** A shell can expand every accepted name, so any step can read a bound secret as $NAME. */
export function validateEnvironmentName(name: string): void {
  if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
    throw new Error(
      `Environment variable '${name}' is invalid. Use letters, numbers, or underscores, starting with a letter or underscore.`,
    );
  }
}

export const MAX_SECRET_VALUE_BYTES = 64 * 1024;

export const secretValueSchema = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value !== "" && !value.includes("\0") && utf8ByteLength(value) <= MAX_SECRET_VALUE_BYTES,
    {
      message: `A secret must be nonempty, contain no NUL bytes, and fit within ${MAX_SECRET_VALUE_BYTES / 1024} KiB.`,
    },
  ),
);
