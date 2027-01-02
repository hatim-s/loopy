import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLocalService } from "@loopy/runtime/local";
import { Effect } from "effect";
import { fixture } from "../../runtime/_tests_/fixtures/executor";
import { startTestDaemon } from "../../runtime/_tests_/fixtures/server";
import { runScoped } from "../../runtime/_tests_/fixtures/test-scope";
import { eventually } from "../../runtime/_tests_/fixtures/wait";
import { compileOrThrow } from "./fixtures/compile";

test("compiled command parser gets only the command result, then code runs through service and daemon", async () => {
  const f = await fixture();
  const source = join(f.workspace, "sequence.ts");
  await writeFile(
    join(f.workspace, "parse.ts"),
    'export default (...args) => {const [result] = args; if (args.length !== 1 || Object.keys(result).sort().join() !== "exitCode,stderr,stdout") {throw new Error("Unexpected parser arguments.");} return {word: result.stdout.trim()};};',
  );
  await writeFile(
    join(f.workspace, "code.ts"),
    'export default (input, context) => {context.log("code", {word:input.word,workspace:context.workspace}); return {message: input.word + "!"};};',
  );
  await writeFile(
    source,
    `import {loopy, defineCommand, code, sh} from "@hatimcodes/loopy";
const echo = defineCommand({key: "fixture.echo", program: "printf", parse: "./parse.ts", positionals: [{name: "word"}]}, {kind: "record", fields: {word: "string"}});
export default loopy("sequence", {input: {}, run: () => {sh.exec(["printf", "raw"], {label: "raw"}); const raw = echo({args: ["hello"]}); return code("greet", {in: {word: raw.get("word")}, out: {kind: "record", fields: {message: "string"}}, module: "./code.ts"});}});`,
  );

  const home = join(f.root, "home");
  const { store, daemon } = await startTestDaemon({ home, cwd: f.workspace, concurrency: 1 });
  const service = makeLocalService({ home, store });

  async function publish() {
    const { graph, revision, bundles } = await compileOrThrow(source);
    await Effect.runPromise(
      service.putLoopy("sequence", {
        graph,
        revision,
        bundles,
        replace: false,
        source: { path: source, workspace: f.workspace },
      }),
    );

    return revision;
  }

  const original = await publish();
  const run = await Effect.runPromise(service.startRun("sequence", {}, f.workspace));
  await writeFile(join(f.workspace, "code.ts"), 'export default () => ({message: "replacement"});');
  expect(await publish()).not.toBe(original);
  expect((await Effect.runPromise(store.getRun(run.id)))?.revision).toBe(original);
  await runScoped(Effect.forkScoped(daemon.run));
  await Effect.runPromise(
    eventually(
      "the run to succeed",
      Effect.map(store.getRun(run.id), (stored) => stored?.status === "succeeded"),
    ),
  );
  const snapshot = await Effect.runPromise(service.runSnapshot(run.id));
  expect(snapshot.run).toMatchObject({ status: "succeeded", output: { message: "hello!" } });
  expect(snapshot.nodeRuns).toHaveLength(4);

  for (const node of snapshot.nodeRuns) {
    expect(node).toMatchObject({ status: "succeeded", attempt: 1, key: { scope: [] } });
  }

  expect(await Effect.runPromise(store.getLogs(run.id, 0, 200))).toContainEqual(
    expect.objectContaining({ message: "code", data: { word: "hello", workspace: f.workspace } }),
  );
});
