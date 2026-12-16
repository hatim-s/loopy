import { resolve } from "node:path";
import { MAX_SECRET_VALUE_BYTES, secretValueSchema } from "@loopy/contract";
import { errorMessage, validateSecretName } from "@loopy/core";
import { readRegularFile } from "@loopy/runtime/os";
import { Schema } from "effect";
import { cliSync } from "./errors";

const MAX_ENV_FILE_BYTES = 1024 * 1024;

const assignment = /^(?:export[ \t]+)?(?<name>[A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?<raw>.*)$/;

const isSecretValue = Schema.is(secretValueSchema);

function parseValue(raw: string, line: number) {
  const quote = raw[0];

  if (quote === "'" || quote === '"') {
    const end = raw.indexOf(quote, 1);

    if (end === -1 || !/^[ \t]*(?:#.*)?$/.test(raw.slice(end + 1))) {
      throw new Error(`Expected one quoted value on line ${line}.`);
    }

    return raw.slice(1, end);
  }

  const comment = raw.indexOf("#");

  return (comment === -1 ? raw : raw.slice(0, comment)).trimEnd();
}

function parseEnvFile(contents: string) {
  const entries = [];
  const names = new Set<string>();

  for (const [index, source] of contents.split(/\r?\n/).entries()) {
    const line = index + 1;
    const text = source.trim();

    if (!text || text.startsWith("#")) {
      continue;
    }

    const { name, raw } = assignment.exec(text)?.groups ?? {};

    if (name === undefined || raw === undefined) {
      throw new Error(`Expected a NAME=value assignment on line ${line}.`);
    }

    try {
      validateSecretName(name);
    } catch (error) {
      throw new Error(`Invalid secret name on line ${line}. ${errorMessage(error)}`);
    }

    if (names.has(name)) {
      throw new Error(`Duplicate secret name on line ${line}.`);
    }

    const value = parseValue(raw, line);

    if (!isSecretValue(value)) {
      throw new Error(
        `The secret on line ${line} must be nonempty text with no NUL bytes within ${MAX_SECRET_VALUE_BYTES / 1024} KiB.`,
      );
    }

    names.add(name);
    entries.push({ name, value });
  }

  if (!entries.length) {
    throw new Error("The env file contains no secret assignments.");
  }

  return entries;
}

export const readSecretImport = (cwd: string, file: string) =>
  cliSync(() => {
    let contents: string;

    try {
      const bytes = readRegularFile(resolve(cwd, file), MAX_ENV_FILE_BYTES);

      if (!bytes || bytes.length > MAX_ENV_FILE_BYTES) {
        throw new Error("File missing or too large.");
      }

      contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("Supply a regular UTF-8 env file up to 1 MiB.");
    }

    return parseEnvFile(contents);
  });
