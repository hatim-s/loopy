import type { Json } from "@loopy/core";
import { decodeJsonText } from "@loopy/core/validation";

export function unexpected(command: string, line: string): never {
  // Some malformed responses have no delimiters. A prefix could expose part of a secret.
  const detail = line.length > 1024 ? `[omitted ${line.length} characters]` : line;
  throw new Error(
    `Unexpected ${command} output line: ${detail}. Report this with the ${command.split(" ")[0]} version.`,
  );
}

export function required(value: string | undefined, cmd: string, line: string): string {
  if (!value) {
    unexpected(cmd, line);
  }

  return value;
}

export function count(value: string | undefined, command: string, line: string, minimum = 0) {
  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < minimum) {
    unexpected(command, line);
  }

  return number;
}

export function lines(stdout: string): string[] {
  return stdout === "" ? [] : stdout.replace(/\n$/, "").split("\n");
}

export function nulFields(stdout: string, command: string): string[] {
  if (stdout === "") {
    return [];
  }

  if (!stdout.endsWith("\0")) {
    unexpected(command, stdout);
  }

  return stdout.slice(0, -1).split("\0");
}

export function jsonValue(line: string, command: string): Json {
  try {
    return decodeJsonText(line);
  } catch {
    unexpected(command, line);
  }
}
