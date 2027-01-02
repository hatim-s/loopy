import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_MAX_OUTPUT_BYTES } from "@loopy/core";
import { Effect } from "effect";
import { bundleResult, runnerSource } from "../src/executor/protocol";
import { secretRedactor, spawnCaptured } from "../src/os";
import { qualityTestRoot } from "./fixtures/quality-test-root";

const decode = (stdout: string) =>
  bundleResult({ stdout, stderr: "", exitCode: 0 }, secretRedactor([]));

test("module stdout rejects a missing or malformed final JSON line", () => {
  const protocolError = {
    kind: "failed" as const,
    error: {
      code: "protocol" as const,
      message: "Bundle stdout must end with one JSON result line.",
    },
    exitCode: null,
    logs: [],
  };

  expect(decode("")).toEqual(protocolError);
  expect(decode('{"earlier":true}\nnoise\n')).toEqual({
    ...protocolError,
    logs: [{ message: "stdout", data: '{"earlier":true}\nnoise\n' }],
  });
  expect(decode('leading noise\n{"answer":42}\n')).toEqual({
    kind: "succeeded",
    output: { answer: 42 },
    logs: [{ message: "stdout", data: "leading noise\n" }],
  });
});

test("bundle results redact once, so a secret inside the marker leaves it intact", () => {
  const result = bundleResult(
    {
      stdout: `${JSON.stringify("a cat")}\n`,
      stderr: `${JSON.stringify({ message: "pet", data: "a cat" })}\n`,
      exitCode: 0,
    },
    secretRedactor(["a"]),
  );

  expect(result).toEqual({
    kind: "succeeded",
    output: "[redacted] c[redacted]t",
    logs: [{ message: "pet", data: "[redacted] c[redacted]t" }],
  });
});

for (const secret of ['quote"and\nnewline', "42"]) {
  test(`decoded result and log strings redact ${JSON.stringify(secret)} without changing numeric values`, () => {
    const escaped = JSON.stringify(secret).slice(1, -1);

    const result = bundleResult(
      {
        stdout: `${JSON.stringify({ secret, nested: [secret], number: 42 })}\n`,
        stderr: `${JSON.stringify({ message: secret, data: { nested: [secret, escaped] } })}\n`,
        exitCode: 0,
      },
      secretRedactor([secret]),
    );

    expect(result).toEqual({
      kind: "succeeded",
      output: { secret: "[redacted]", nested: ["[redacted]"], number: 42 },
      logs: [
        {
          message: "[redacted]",
          data: { nested: ["[redacted]", "[redacted]"] },
        },
      ],
    });
  });
}

test("escaped and doubly nested secrets are masked in complete records and at every capture boundary", () => {
  const secret = 'alpha"beta';
  const escaped = JSON.stringify(secret).slice(1, -1);
  const nested = JSON.stringify({ auth: JSON.stringify({ token: secret }) });

  for (const record of [
    JSON.stringify({ message: escaped, data: { nested: [escaped] } }),
    JSON.stringify({ message: "resp", data: nested }),
  ]) {
    for (let end = record.indexOf("alpha") + 5; end <= record.length; end++) {
      const result = bundleResult(
        { stdout: "", stderr: record.slice(0, end), exitCode: 1 },
        secretRedactor([secret]),
        { code: "output_limit", message: "Capture limit" },
      );

      expect(JSON.stringify(result)).not.toContain("alpha");
    }

    const complete = bundleResult(
      {
        stdout: `${JSON.stringify({ escaped })}\n`,
        stderr: `${record}\n`,
        exitCode: 0,
      },
      secretRedactor([secret]),
    );

    expect(JSON.stringify(complete)).not.toContain("alpha");
    expect(JSON.stringify(complete.logs)).toContain("[redacted]");
  }
});

test("complete log records keep keys and values that end in a secret prefix", () => {
  const record = {
    message: "status",
    data: { s: 1, su: 2, sup: 3, kept: "pass" },
  };

  for (const failure of [undefined, { code: "output_limit" as const, message: "Capture limit" }]) {
    const result = bundleResult(
      {
        stdout: JSON.stringify({ ok: true }),
        stderr: `${JSON.stringify(record)}\n`,
        exitCode: 0,
      },
      secretRedactor(["supersecret"]),
      failure,
    );

    expect(result.logs[0]).toEqual(record);
  }
});

async function runModule(source: string) {
  const root = qualityTestRoot("runner");
  const module = join(root, "step.ts");
  const runner = join(root, "runner.ts");
  await writeFile(module, source);
  await writeFile(runner, runnerSource(module, "default", "code"));

  const output = await Effect.runPromise(
    spawnCaptured(
      {
        program: process.execPath,
        args: ["--no-env-file", runner],
        cwd: root,
        env: { PATH: process.env.PATH },
        stdin: JSON.stringify({ value: 42 }),
      },
      { timeoutMs: 5000, maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES },
    ),
  );

  return { root, output };
}

test("the runner separates console logs, author stdout and the result", async () => {
  const { root, output } = await runModule(`
    console.log("module loaded");
    export default (input, context) => {
      context.log("ready", {value: input.value});
      console.log("captured");
      console.debug("debug");
      console.trace("trace");
      console.table("table");
      console.dir("dir");
      process.stdout.write("author noise\\npartial");
      return {value: input.value, workspace: context.workspace};
    };
  `);

  expect(output.exitCode).toBe(0);
  expect(bundleResult(output, secretRedactor([]))).toEqual({
    kind: "succeeded",
    output: { value: 42, workspace: root },
    logs: [
      { message: "module loaded", data: null },
      { message: "ready", data: { value: 42 } },
      ...["captured", "debug", "trace", "table", "dir"].map((message) => ({ message, data: null })),
      { message: "stdout", data: "author noise\npartial\n" },
    ],
  });
});

test("a thrown module error is available in the run diagnostic after redaction", async () => {
  const { output } = await runModule(
    'export default () => { throw new Error("Invalid summary for test-token"); };',
  );

  expect(output.exitCode).toBe(1);
  const result = bundleResult(output, secretRedactor(["test-token"]));
  expect(result).toMatchObject({
    kind: "failed",
    error: {
      message: "Step exited with code 1. Step failed: Invalid summary for [redacted]",
    },
    logs: [{ message: "Step failed", data: "Invalid summary for [redacted]" }],
  });
  expect(JSON.stringify(result)).not.toContain("test-token");
});
