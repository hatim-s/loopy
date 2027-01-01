import { expect, spyOn, test } from "bun:test";
import { type Executor, isRecord } from "@loopy/core";
import { initialState, nextDeadline, step } from "@loopy/core/engine";
import { code, loopy, parallel, sh } from "@loopy/sdk";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { withBundles } from "./fixtures/compiled";
import { policyRetry, policySuccess, policyWork, whenNode } from "./fixtures/host-policy";
import { runWithClock } from "./fixtures/service-runtime";
import { MemorySqlStore } from "./fixtures/stores";
import { onCleanup } from "./fixtures/test-scope";

const graph = withBundles(loopy("test", { input: {}, run: policyWork }));

test("one lease reuses committed history without sharing mutable data with adapters", async () => {
  const store = new MemorySqlStore();
  const nodes = spyOn(store, "getNodeRuns");
  onCleanup(() => nodes.mockRestore());

  const apply = store.apply.bind(store);
  const claim = store.claim.bind(store);
  const input = { value: 42 };

  store.claim = (id, token) => Effect.map(claim(id, token), (run) => ({ ...run, input }));

  store.apply = (batch) =>
    Effect.map(apply(batch), (applied) => {
      for (const effect of batch.effects) {
        if (
          effect.kind === "write_node_run" &&
          effect.nodeRun.status === "succeeded" &&
          isRecord(effect.nodeRun.output)
        ) {
          effect.nodeRun.output.stdout = "changed by store";
        }
      }

      return applied;
    });

  const plan = withBundles(
    loopy("isolation", {
      input: { value: "number" },
      run: ({ input }) => {
        const pair = parallel({ left: () => input, right: () => input });
        const first = sh(["true"]);
        code("second", {
          in: { first, pair },
          out: { kind: "value", type: "number" },
          module: "./second.ts",
        });

        return { first, input };
      },
    }),
  );

  const original = { stdout: "ok", stderr: "", exitCode: 0 };
  const result = { ...original };

  const executor: Executor = {
    lookup: () => Effect.succeed({ kind: "none" }),
    execute: (...[, , spec]) =>
      Effect.sync(() => {
        if (spec.kind === "command") {
          return { kind: "succeeded" as const, output: result, logs: [] };
        }

        expect(spec.input.first).toEqual(original);
        const { pair } = spec.input;

        if (isRecord(pair) && isRecord(pair.left)) {
          pair.left.value = 0;
        }

        expect(pair).toEqual({ left: { value: 0 }, right: { value: 42 } });

        if (isRecord(spec.input.first)) {
          spec.input.first.stdout = "changed by recipient";
        }

        result.stdout = "changed by producer";
        input.value = 0;

        return { kind: "succeeded" as const, output: 1, logs: [] };
      }),
  };

  await Effect.runPromise(store.createRun(newRun()));
  expect(await Effect.runPromise(activate({ store, graph: plan, executor, runId: "run" }))).toEqual(
    {
      status: "succeeded",
      output: { first: original, input: { value: 42 } },
    },
  );
  // Three turns commit. The collector may reclaim a snapshot between two of them.
  expect(nodes.mock.calls.length).toBeLessThan(3);
});

test.each(["none", "finished"] as const)(
  "resumes persisted attempt from %s receipt",
  async (kind) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = new MemorySqlStore();
        yield* store.createRun(newRun());
        yield* store.claim("run", "old");

        const node = step(graph, initialState("run", {}), {
          kind: "run_started",
          at: newRun().createdAt,
        }).state.nodeRuns[0];

        if (!node) {
          throw new Error("Expected running node.");
        }

        yield* store.apply({
          runId: "run",
          token: "old",
          effects: [{ kind: "write_node_run", nodeRun: { ...node, attempt: 2 } }],
        });
        yield* store.release("run", "old");
        let executions = 0;

        const executor: Executor = {
          lookup: (key, attempt) =>
            Effect.sync(() => {
              expect(key).toEqual(node.key);
              expect(attempt).toBe(2);

              return kind === "finished" ? { kind, result: policySuccess } : { kind };
            }),
          execute: (key, attempt) =>
            Effect.sync(() => {
              expect(key).toEqual(node.key);
              expect(attempt).toBe(2);
              executions++;

              return policySuccess;
            }),
        };

        expect(yield* activate({ runId: "run", store, graph, executor })).toEqual({
          status: "succeeded",
          output: 42,
        });
        expect(executions).toBe(kind === "none" ? 1 : 0);
        expect(yield* store.getNodeRuns("run")).toMatchObject([
          { attempt: 2, status: "succeeded", receipt: "finished" },
          { status: "succeeded" },
        ]);
        expect(yield* store.getLogs("run")).toHaveLength(1);
      }),
    );
  },
);

for (const mode of ["retry", "rate"] as const) {
  test(`${mode} retains ownership and attempt while sleeping`, async () => {
    await runWithClock(
      Effect.gen(function* () {
        const base = Date.parse(newRun().createdAt);
        yield* TestClock.setTime(base);
        const store = new MemorySqlStore();
        const waiting = whenNode(store, mode === "retry" ? "retrying" : "rate_limited");
        const attempts: number[] = [];

        const plan =
          mode === "retry"
            ? graph
            : loopy("limited", {
                input: {},
                run: () => {
                  const rateLimit = { key: "shared", limit: 2, window: "1m" } as const;
                  sh(["printf", "first"], { rateLimit });
                  sh(["printf", "second"], { rateLimit });

                  return sh(["printf", "third"], { rateLimit });
                },
              });

        const executor: Executor = {
          lookup: () => Effect.succeed({ kind: "none" }),
          execute: (...[, attempt]) =>
            Effect.sync(() => {
              attempts.push(attempt);

              if (mode === "retry") {
                return attempt === 1 ? policyRetry : policySuccess;
              }

              return {
                kind: "succeeded" as const,
                output: { stdout: "ok", stderr: "", exitCode: 0 },
                logs: [],
              };
            }),
        };

        yield* store.createRun(newRun());

        const running = yield* Effect.forkChild(
          activate({ runId: "run", store, graph: plan, executor }),
        );

        yield* waiting;
        yield* Effect.yieldNow;
        expect(yield* store.getRun("run")).toMatchObject({
          status: "running",
          owner: { token: expect.any(String) },
        });
        expect(nextDeadline(yield* store.getNodeRuns("run"))).toBe(
          new Date(base + (mode === "retry" ? 1000 : 60_000)).toISOString(),
        );
        expect(attempts).toEqual(mode === "retry" ? [1] : [1, 1]);
        yield* TestClock.adjust(mode === "retry" ? 1000 : 60_000);
        expect(yield* Fiber.join(running)).toMatchObject({ status: "succeeded" });
        expect(attempts).toEqual(mode === "retry" ? [1, 2] : [1, 1, 1]);
        expect(nextDeadline(yield* store.getNodeRuns("run"))).toBeNull();
      }),
    );
  });
}
