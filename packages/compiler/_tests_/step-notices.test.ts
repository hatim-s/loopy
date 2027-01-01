import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { code, loopy, sh } from "@loopy/sdk";
import { Effect } from "effect";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { stepNotices } from "../src/step-notices";

/** Notices for the steps `run` builds, beside a `step.ts` module and any helpers it imports. */
function notices(steps: () => void, modules: Record<string, string> = {}) {
  const root = qualityTestRoot("step-notices");

  for (const [name, source] of Object.entries(modules)) {
    writeFileSync(join(root, name), source);
  }

  const graph = loopy("steps", {
    input: {},
    run: () => {
      steps();

      return null;
    },
  });

  return Effect.runPromise(stepNotices(graph, join(root, "entry.ts")));
}

const step = (label: string, module = "./step.ts") =>
  code(label, { in: {}, out: { kind: "value", type: "json" }, module });

const codeNotices = (source: string, helpers: Record<string, string> = {}) =>
  notices(() => step("work"), { "step.ts": source, ...helpers });

test("a module with several actions reports each one where it happens", async () => {
  const found = await codeNotices(`import * as fs from "node:fs/promises";
import { spawn as start } from "node:child_process";
export default async () => {
  const page = await fetch("https://a.test");
  await fs.writeFile("page.html", await page.text());
  start("open", ["page.html"]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return 1;
};`);

  const effect = { file: "step.ts", loop: false };

  expect(found).toEqual([
    {
      kind: "bundled_effects",
      steps: ["work"],
      effects: [
        { ...effect, kind: "network", line: 4 },
        { ...effect, kind: "write", line: 5 },
        { ...effect, kind: "process", line: 6 },
        { ...effect, kind: "wait", line: 7 },
      ],
    },
  ]);
});

test.each([
  {
    when: "in the loop body",
    source: `export default async () => { for (const url of ["a", "b"]) { await fetch(url); } };`,
  },
  {
    when: "in a callback",
    source: `export default () => Promise.all(["a", "b"].map((url) => fetch(url)));`,
  },
  {
    when: "through a helper the loop calls",
    source: `import { load } from "./load";
export default async () => { for (const url of ["a", "b"]) { await load(url); } };`,
  },
])("one action repeated $when is reported as a loop", async ({ source }) => {
  expect(
    await codeNotices(source, { "load.ts": "export const load = (url: string) => fetch(url);" }),
  ).toMatchObject([{ effects: [{ kind: "network", loop: true }] }]);
});

test.each([
  { what: "one action", body: `await Bun.write("a", "b");` },
  {
    what: "one atomic write",
    body: `await mkdir("d", { recursive: true }); await writeFile("d/t", "b"); await rename("d/t", "d/a");`,
  },
  {
    what: "one request with an abort timer",
    body: `const abort = new AbortController(); setTimeout(() => abort.abort(), 10); await fetch("a", abort);`,
  },
  {
    what: "methods that share a name with an effect",
    body: `/a/.exec("a"); /b/.exec("b"); store.rm(); store.cp();`,
  },
])("a step with $what gets no notice", async ({ body }) => {
  expect(
    await codeNotices(`import { mkdir, rename, writeFile } from "node:fs/promises";
const store = { rm() {}, cp() {} };
export default async () => { ${body} };`),
  ).toEqual([]);
});

test("a step answers only for the helpers it uses", async () => {
  const found = await notices(
    () => {
      step("read", "./read.ts");
      step("publish", "./publish.ts");
    },
    {
      "read.ts": 'import {read} from "./tools"; export default () => read("a");',
      "publish.ts": 'import {publish} from "./tools"; export default () => publish("a");',
      "tools.ts": `import { writeFile } from "node:fs/promises";
export const read = (path: string) => Bun.file(path).text();
export async function publish(path: string) { await writeFile(path, ""); await fetch(path); }`,
    },
  );

  expect(found).toMatchObject([
    { steps: ["publish"], effects: [{ kind: "write", file: "tools.ts" }, { kind: "network" }] },
  ]);
});

test("steps that share a module share its notice", async () => {
  expect(
    await notices(
      () => {
        step("first");
        step("second");
      },
      {
        "step.ts": `export default async () => { await fetch("a"); await Bun.write("a", "b"); };`,
      },
    ),
  ).toMatchObject([{ kind: "bundled_effects", steps: ["first", "second"] }]);
});

test.each([
  {
    runner: "bun",
    argv: ["bun", "--no-env-file", "run", "tools/sync.ts", "--all"],
    script: "tools/sync.ts",
  },
  { runner: "a nested runner", argv: ["uv", "run", "python3", "sync.py"], script: "sync.py" },
  { runner: "the script itself", argv: ["./sync.sh"], script: "./sync.sh" },
])(
  "a loopy whose only step runs a script through $runner is reported",
  async ({ argv, script }) => {
    expect(await notices(() => sh(argv, { label: "sync" }))).toEqual([
      { kind: "script_step", step: "sync", script },
    ]);
  },
);

test("pure code steps around a script do not hide that it does all the work", async () => {
  expect(
    await notices(
      () => {
        step("double");
        sh(["bun", "sync.ts"], { label: "sync" });
      },
      { "step.ts": "export default () => 1;" },
    ),
  ).toEqual([{ kind: "script_step", step: "sync", script: "sync.ts" }]);
});

test.each([
  { what: "a plain command", commands: [["git", "status"]] },
  { what: "a test file", commands: [["bun", "test", "a.test.ts"]] },
  {
    what: "a script split across steps",
    commands: [
      ["bun", "garden.ts", "water"],
      ["bun", "garden.ts", "harvest"],
    ],
  },
])("$what is not reported as a script step", async ({ commands }) => {
  expect(
    await notices(() => {
      for (const argv of commands) {
        sh(argv);
      }
    }),
  ).toEqual([]);
});
