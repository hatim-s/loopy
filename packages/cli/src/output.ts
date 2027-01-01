import type { JsonInput } from "@loopy/core";

export function printJson(value: JsonInput): void {
  console.log(JSON.stringify(value, null, process.stdout.isTTY ? 2 : undefined));
}

export function printNdjson(value: JsonInput): void {
  console.log(JSON.stringify(value));
}

export function printLine(text: string): void {
  console.log(text);
}

/** Human-facing messages go to stderr so stdout stays parseable. */
export function report(message: string): void {
  console.error(message);
}
