import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { decodeBoundary, isTerminalRun, routes } from "@loopy/contract";
import { Cause, Effect, Exit } from "effect";
import { type AcceptanceCase, cases } from "./cases";
import { type AcceptanceError, io, Runtime, verify } from "./runtime";

const repo = resolve(import.meta.dir, "../../../..");

const git = (...args: string[]) =>
  io("git identity", async () => {
    const child = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);

    try {
      const text = await new Response(child.stdout).text();

      if ((await child.exited) !== 0) {
        throw new Error("Source identity command failed.");
      }

      return text.trim();
    } finally {
      clearTimeout(timer);
    }
  });

type CaseRecord = {
  name: string;
  result: "pending" | "pass" | "fail";
  runId?: string;
  revision?: string;
  status?: string;
};

type Entry = { acceptance: AcceptanceCase; record: CaseRecord };

const runCase = Effect.fn(function* (
  runtime: Runtime,
  { acceptance, record }: Entry,
  saved: Set<string>,
) {
  const { name, fixture, input, prepare } = acceptance;

  if (!saved.has(fixture)) {
    yield* runtime.cli("save", `${fixture}.loopy.ts`);
    saved.add(fixture);
  }

  const stdout = yield* runtime.cli(
    "run",
    `acceptance-${fixture}`,
    "--input-json",
    JSON.stringify(input ?? {}),
  );

  const admitted = decodeBoundary(routes.startRun.response)(JSON.parse(stdout));
  record.runId = admitted.id;
  record.revision = admitted.revision;

  if (prepare) {
    yield* prepare(admitted.id, runtime);
  }

  const summary = yield* runtime.summary(admitted.id, (run) => isTerminalRun(run.status));
  const snapshot = yield* runtime.snapshot(admitted.id);
  record.status = snapshot.run.status;
  yield* runtime.writeSnapshot(name, snapshot);
  yield* verify(() => {
    assert.equal(summary.run.id, admitted.id);
    assert.equal(snapshot.run.id, admitted.id);
    assert.equal(snapshot.run.revision, admitted.revision);
    assert.equal(snapshot.run.status, summary.run.status);
  });
  yield* acceptance.verify(snapshot, runtime);
});

const runCases = Effect.fn(function* (runtime: Runtime, entries: Entry[]) {
  yield* runtime.start();
  const saved = new Set<string>();

  for (const entry of entries) {
    const { record } = entry;
    const result = yield* Effect.exit(runCase(runtime, entry, saved));
    record.result = Exit.isSuccess(result) ? "pass" : "fail";
    console.log(`${record.result.toUpperCase()} ${record.name} ${record.runId ?? "not admitted"}`);

    if (Exit.isFailure(result)) {
      return yield* Effect.failCause(result.cause);
    }
  }
});

const program = Effect.gen(function* () {
  const root = yield* io("prepare fixture", async () => {
    const parent = join(repo, ".loopy", "acceptance");
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(join(parent, "run-"));
    await cp(join(import.meta.dir, "fixtures"), join(root, "project"), { recursive: true });
    await mkdir(join(root, "project", ".loopy", "loopies"), { recursive: true });

    return root;
  });

  const runtime = new Runtime(root, join(root, "project"));

  const runs: Entry[] = cases.map((acceptance) => ({
    acceptance,
    record: { name: acceptance.name, result: "pending" },
  }));

  const records = runs.map(({ record }) => record);

  const startedAt = new Date().toISOString();

  const source = {
    head: yield* git("rev-parse", "HEAD"),
    status: yield* git("status", "--porcelain"),
    diffSha256: new Bun.CryptoHasher("sha256").update(yield* git("diff", "HEAD")).digest("hex"),
    acceptanceSha256: yield* io("hash suite", async () => {
      const hash = new Bun.CryptoHasher("sha256");

      const paths = await Array.fromAsync(
        new Bun.Glob("**/*").scan({ cwd: import.meta.dir, onlyFiles: true }),
      );

      for (const path of paths.sort()) {
        hash.update(path);
        hash.update(await Bun.file(join(import.meta.dir, path)).arrayBuffer());
      }

      return hash.digest("hex");
    }),
  };

  const report = Effect.fn(function* (exit: Exit.Exit<void, AcceptanceError>) {
    const cleanup = yield* Effect.exit(runtime.stop());
    const failure = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : null;
    yield* io("write report", () =>
      Bun.write(
        join(root, "report.json"),
        JSON.stringify(
          {
            startedAt,
            endedAt: new Date().toISOString(),
            source,
            failure,
            records,
            daemonPids: runtime.starts,
            cleanup: Exit.isSuccess(cleanup) ? "stopped" : Cause.pretty(cleanup.cause),
            retained: true,
          },
          null,
          2,
        ),
      ),
    );
    console.log(
      `${failure === null && Exit.isSuccess(cleanup) ? "PASS" : "FAIL"} ${records.filter((record) => record.result === "pass").length}/${cases.length} cases; report: ${join(root, "report.json")}`,
    );

    if (Exit.isFailure(cleanup)) {
      return yield* Effect.failCause(cleanup.cause);
    }
  });

  console.log(`Local acceptance evidence: ${root}`);
  yield* runCases(runtime, runs).pipe(Effect.onExit(report));
});

const shutdown = new AbortController();

const interrupt = () => shutdown.abort();

process.once("SIGINT", interrupt);

process.once("SIGTERM", interrupt);

try {
  const exit = await Effect.runPromiseExit(program, { signal: shutdown.signal });

  if (Exit.isFailure(exit)) {
    console.error(Cause.pretty(exit.cause));
    process.exitCode = 1;
  }
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
