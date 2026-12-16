import { expect, test } from "bun:test";
import { type AttemptLog, limitLogs, MAX_LOG_BYTES, outputBytes } from "@loopy/core";
import { commandLogs } from "../src/executor/command-logs";
import { secretRedactor } from "../src/os/secret-redactor";

const encoder = new TextEncoder();

test("streamed logs redact nested escapes and preserve UTF-8 across each possible byte split", () => {
  const secret = 'private-token"😀\\and\nnewline';
  const redact = secretRedactor([secret]);
  const text = `starting ✅ ${JSON.stringify(JSON.stringify(secret))} finished 😀`;
  const bytes = encoder.encode(text);

  for (let split = 0; split < bytes.length; split += 1) {
    const streamed: AttemptLog[] = [];
    const logs = commandLogs(redact, (log) => streamed.push(log));

    logs.capture("stdout", bytes.subarray(0, split));
    expect(streamed.map((log) => log.data).join("")).not.toContain("private-token");
    logs.capture("stdout", bytes.subarray(split));
    expect(logs.finish(false)).toEqual(streamed);
    expect(streamed.map((log) => log.data).join("")).toBe(redact(text));
  }
});

test("cut-off streams mask incomplete and overlapping secrets", () => {
  const logs = commandLogs(secretRedactor(["supersecret😀", "aba"]));
  const bytes = encoder.encode("start supersecret😀");

  logs.capture("stdout", bytes.subarray(0, -2));
  logs.capture("stderr", encoder.encode("start aba"));

  const result = logs.finish(true);

  for (const message of ["stdout", "stderr"]) {
    expect(
      result
        .filter((log) => log.message === message)
        .map((log) => log.data)
        .join(""),
    ).toBe("start [redacted]");
  }
});

test("long overlapping credential prefixes survive chunk boundaries and interrupted output", () => {
  const prefix = "ab".repeat(4096);
  const redact = secretRedactor([`${prefix}X`]);
  const stream = redact.stream(MAX_LOG_BYTES);

  expect(stream.push(`header ${prefix}`)).toBe("header ");
  expect(stream.push("ab")).toBe("ab");
  expect(stream.push("X trailer")).toBe("[redacted] trailer");
  expect(stream.finish(false)).toBe("");
  expect(redact(`failure ${prefix.slice(0, -1)}`, true)).toBe("failure [redacted]");
});

test("streamed logs stay within the durable attempt budget when output floods the pipe", () => {
  const streamed: AttemptLog[] = [];
  const logs = commandLogs(secretRedactor([]), (log) => streamed.push(log));

  logs.capture("stdout", encoder.encode(`x${"😀".repeat(MAX_LOG_BYTES)}`));
  logs.capture("stderr", encoder.encode("over budget"));

  expect(logs.finish(false)).toEqual(streamed);
  expect(limitLogs(streamed)).toEqual(streamed);
  expect(streamed.reduce((bytes, log) => bytes + outputBytes(log), 0)).toBeLessThan(MAX_LOG_BYTES);
  expect(streamed.at(-1)).toEqual({ message: "stdout", data: " [truncated]" });
});
