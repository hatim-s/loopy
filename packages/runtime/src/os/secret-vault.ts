import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  isRecord,
  MAX_SECRET_VALUE_BYTES,
  secretValueSchema,
  setOwnProperty,
  validateSecretName,
} from "@loopy/core";
import { Schema } from "effect";

const VERSION = 1;

const NONCE_BYTES = 12;

const TAG_BYTES = 16;

const validSecretValue = Schema.is(secretValueSchema);

const envelopeSchema = Schema.Struct({
  $loopy: Schema.Literal(VERSION),
  nonce: Schema.String,
  tag: Schema.String,
  ciphertext: Schema.String,
});

const parseEnvelope = Schema.decodeUnknownExit(envelopeSchema);

function invalidSecretValue(name: string): Error {
  return new Error(
    `Secret '${name}' must be nonempty text with no NUL bytes within ${MAX_SECRET_VALUE_BYTES / 1024} KiB.`,
  );
}

export function checkSecretEntry(name: string, value: string) {
  validateSecretName(name);

  if (!validSecretValue(value)) {
    throw invalidSecretValue(name);
  }
}

function jsonObject(text: string) {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    // JSON parsers may quote the input when it is malformed.
    throw new Error("The secret store contains invalid JSON.");
  }

  if (!isRecord(value)) {
    throw new Error("The secret store must be an object.");
  }

  return value;
}

// Invalid entries fail the read so that a later write cannot drop them.
function secretValues(entries: ReturnType<typeof jsonObject>) {
  const values: Record<string, string> = {};

  for (const [name, value] of Object.entries(entries)) {
    validateSecretName(name);

    if (!validSecretValue(value)) {
      throw invalidSecretValue(name);
    }

    setOwnProperty(values, name, value);
  }

  return values;
}

type VaultFile =
  | { kind: "legacy"; values: Record<string, string> }
  | { kind: "encrypted"; envelope: typeof envelopeSchema.Type };

export function decodeVaultFile(text: string): VaultFile {
  const value = jsonObject(text);

  if (!Object.hasOwn(value, "$loopy")) {
    return { kind: "legacy", values: secretValues(value) };
  }

  const envelope = parseEnvelope(value, { onExcessProperty: "error" });

  if (envelope._tag === "Failure") {
    throw new Error("The encrypted secret store has an unsupported format.");
  }

  return { kind: "encrypted", envelope: envelope.value };
}

function associatedData(keyId: string) {
  return Buffer.from(`loopy-secret-vault:${VERSION}:${keyId}`, "utf8");
}

function field(value: string, bytes?: number) {
  const decoded = Buffer.from(value, "base64url");

  if (
    decoded.toString("base64url") !== value ||
    (bytes !== undefined && decoded.length !== bytes)
  ) {
    throw new Error("The encrypted secret store has an invalid format.");
  }

  return decoded;
}

export function openVault(vault: typeof envelopeSchema.Type, keyId: string, key: Buffer) {
  const nonce = field(vault.nonce, NONCE_BYTES);
  const tag = field(vault.tag, TAG_BYTES);
  const ciphertext = field(vault.ciphertext);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(associatedData(keyId));
  decipher.setAuthTag(tag);

  let plaintext: Buffer;

  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error(
      "The encrypted secret store failed authentication. Restore a backup and retry.",
    );
  }

  try {
    return secretValues(jsonObject(plaintext.toString("utf8")));
  } finally {
    plaintext.fill(0);
  }
}

export function sealVault(values: Record<string, string>, keyId: string, key: Buffer) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(keyId));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);

  return `${JSON.stringify({
    $loopy: VERSION,
    nonce: nonce.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  })}\n`;
}
