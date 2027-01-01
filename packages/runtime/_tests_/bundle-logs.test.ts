import { expect, test } from "bun:test";
import { join } from "node:path";
import { type AttemptLog, limitLogs, MAX_LOG_BYTES } from "@loopy/core";
import { code, loopy, sh } from "@loopy/sdk";
import { Effect, Fiber } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { LocalExecutor } from "../src/executor";
import { bundleLogs, bundleResult, runnerSource } from "../src/executor/protocol";
import { activate } from "../src/host";
import { secretRedactor } from "../src/os";
import { withBundles } from "./fixtures/compiled";
import { fixture } from "./fixtures/executor";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { openTestStore } from "./fixtures/stores";
import { eventually } from "./fixtures/wait";

test("bundle logs buffer split records, ignore stdout and mask cut secrets", () => {
  const published: AttemptLog[] = [];
  const redact = secretRedactor(["private-token"]);
  const logs = bundleLogs(redact, (log) => published.push(log));
  const record = JSON.stringify({ message: "ready 😀", data: ["private-token"] });
  const stderr = `${record}\nprivate-tok`;

  logs.capture("stdout", Buffer.from(`${record}\n`));

  for (const byte of Buffer.from(record)) {
    logs.capture("stderr", Uint8Array.of(byte));
  }

  expect(published).toEqual([]);
  logs.capture("stderr", Buffer.from("\nprivate-tok"));
  expect(published).toEqual([{ message: "ready 😀", data: ["[redacted]"] }]);

  const result = bundleResult(
    { stdout: "", stderr, exitCode: -1 },
    redact,
    { code: "output_limit", message: "Capture limit" },
    logs,
  );

  expect(published.at(-1)).toEqual({ message: "stderr", data: "[redacted]" });
  expect(result.logs).toEqual(published);
});

test("live delivery stops before the first log the receipt would truncate or drop", () => {
  const first = { message: "stdout", data: "raw" };
  const last = { message: "done", data: null };

  for (const size of [MAX_LOG_BYTES - 100, MAX_LOG_BYTES]) {
    const large = { message: "progress", data: "x".repeat(size) };
    const published: AttemptLog[] = [];
    const logs = [first, large, last];

    const stream = bundleLogs(
      (text) => text,
      (log) => published.push(log),
    );

    const stderr = logs.map((log) => JSON.stringify(log)).join("\n");
    stream.capture("stderr", Buffer.from(stderr));

    const result = bundleResult(
      { stdout: "null", stderr, exitCode: 0 },
      (text) => text,
      undefined,
      stream,
    );

    expect(result.logs).toEqual(limitLogs(logs));
    expect(published).toEqual(size === MAX_LOG_BYTES ? [first] : [first, large]);
    expect(limitLogs(logs).slice(0, published.length)).toEqual(published);
  }
});

test("a full receipt keeps its prefix while the failure diagnostic reports the redacted tail", () => {
  const redact = secretRedactor(["private\ntoken"]);
  const first = { message: "progress", data: "x".repeat(MAX_LOG_BYTES) };
  const partial = `${JSON.stringify(first)}\nmore\nprivate`;
  const stderr = `${partial}\ntoken\nlast line`;
  const live: AttemptLog[] = [];
  const stream = bundleLogs(redact, (log) => live.push(log));

  stream.capture("stderr", Buffer.from(partial));
  stream.capture("stderr", Buffer.from(stderr.slice(partial.length)));
  const result = bundleResult({ stdout: "", stderr, exitCode: 1 }, redact, undefined, stream);

  expect(live).toEqual([]);
  expect(result.logs).toEqual(limitLogs([first]));
  expect(result).toMatchObject({
    kind: "failed",
    error: { message: expect.stringContaining("more\n[redacted]\nlast line") },
  });
});

for (const kind of ["code", "parser"] as const) {
  test(`${kind} logs reach the running node in receipt order and survive completion once`, async () => {
    const f = await fixture();
    const module = join(f.workspace, "work.js");
    await Bun.write(
      module,
      `
      export default async (input, context) => {
        const token = process.env.TOKEN;
        context?.log("progress " + token, { nested: [token, 42] });
        process.stderr.write(token + "\\n");
        console.log("waiting", token);
        while (!(await Bun.file("release").exists())) { await Bun.sleep(10); }
        console.log("x".repeat(${MAX_LOG_BYTES}));
        console.log("over budget");
        return context ? 42 : input;
      };
    `,
    );
    await Bun.write(f.bundle, runnerSource(module, "default", kind));
    const secretStore = fixtureSecretStore(f.home);
    await Effect.runPromise(secretStore.set("TOKEN", "private\nvalue"));

    const executor = new LocalExecutor({
      home: f.home,
      workspace: f.workspace,
      mode: "sandbox",
      secrets: ["TOKEN"],
      secretStore,
      bundlePath: () => f.bundle,
    });

    const graph = loopy("live-bundle", {
      input: {},
      run: () =>
        kind === "code"
          ? code("work", { in: {}, out: { kind: "value", type: "number" }, module })
          : sh(["printf", "raw"]),
    });

    const node = graph.nodes[0];

    if (node?.kind === "command") {
      node.parse = { module, bundleHash: null };
    }

    withBundles(graph);
    const store = openTestStore(":memory:");

    const expected = [
      kind === "code"
        ? { message: "progress [redacted]", data: { nested: ["[redacted]", 42] } }
        : { message: "stdout", data: "raw" },
      { message: "stderr", data: "[redacted]" },
      { message: "waiting [redacted]", data: null },
    ];

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* store.createRun(newRun());
        const running = yield* Effect.forkChild(activate({ store, executor, graph, runId: "run" }));
        yield* eventually(
          "redacted bundle logs before release",
          Effect.map(store.getLogs("run"), (logs) => logs.length >= expected.length),
        );
        const prefix = yield* store.getLogs("run");
        expect(prefix).toMatchObject(expected);
        const [active] = yield* store.getNodeRuns("run");

        if (active?.status !== "running") {
          throw new Error("Expected a blocked bundle.");
        }

        expect(yield* executor.lookup(active.key, 1)).toEqual({ kind: "started" });
        yield* Effect.promise(() => Bun.write(join(f.workspace, "release"), "continue"));
        expect((yield* Fiber.join(running)).status).toBe("succeeded");
        const logs = yield* store.getLogs("run");
        expect(logs.slice(0, prefix.length)).toEqual(prefix);

        const bounded = limitLogs([
          ...expected,
          { message: "x".repeat(MAX_LOG_BYTES), data: null },
        ]);

        expect(logs.map(({ message, data }) => ({ message, data }))).toEqual(bounded);
        expect(yield* executor.lookup(active.key, 1)).toMatchObject({
          kind: "finished",
          result: { logs: bounded },
        });
      }),
    );
  }, 20000);
}
