import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileOrThrow, diagnosticsFor, project } from "./fixtures/compile";

import { rejected } from "./fixtures/rejected";

for (const [name, [code, source, advice]] of Object.entries(rejected)) {
  test(`restrict rejects ${name} with a located stable diagnostic`, async () => {
    const { file } = await project(source);
    const diagnostics = await diagnosticsFor(file);
    expect(diagnostics).toContainEqual({
      code,
      message: advice ? expect.stringContaining(advice) : expect.any(String),
      file,
      line: expect.any(Number),
      column: expect.any(Number),
    });
    expect(diagnostics.every((value) => value.line > 0 && value.column > 0)).toBe(true);
  });
}

test("restrictions traverse imported author modules before any author evaluation", async () => {
  const { root, file } = await project(
    'import {loopy} from "@hatimcodes/loopy"; import {value} from "./effect.ts"; export default loopy("safe", {input:{},run:()=>value});',
  );

  const marker = join(root, "ran");
  await writeFile(
    join(root, "effect.ts"),
    `Bun.write(${JSON.stringify(marker)}, "effect"); export const value=1;`,
  );
  expect(await diagnosticsFor(file)).toContainEqual(
    expect.objectContaining({ code: "module_effect", file: join(root, "effect.ts") }),
  );
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("builder macro imports are refused before Bun can expand them for evaluation", async () => {
  const { root, file } = await project("");
  const marker = join(root, "macro-ran.txt");

  await writeFile(
    join(root, "touch.ts"),
    `import {writeFileSync} from "node:fs"; export function touch() { writeFileSync(${JSON.stringify(marker)}, "ran"); return 1; }`,
  );

  const macroHelper =
    'import {touch} from "./touch.ts" with {type:"macro"}; function unused() { return touch(); }';

  const builders = [
    [
      file,
      `import {loopy} from "@hatimcodes/loopy"; ${macroHelper} export default loopy("macro", {input:{},run:()=>1});`,
    ],
    [join(root, "shared.ts"), `${macroHelper} export const value = 1;`],
  ] as const;

  for (const [importer, source] of builders) {
    await writeFile(
      file,
      'import {loopy} from "@hatimcodes/loopy"; import {value} from "./shared.ts"; export default loopy("macro", {input:{},run:()=>value});',
    );
    await writeFile(join(root, "shared.ts"), "export const value = 1;");
    await writeFile(importer, source);
    expect(await diagnosticsFor(file)).toContainEqual(
      expect.objectContaining({ code: "module_import", file: importer }),
    );
    expect(await Bun.file(marker).exists()).toBe(false);
  }
});

for (const [name, code, reportedFile] of [
  [
    "import-meta",
    'export default async () => (await import(import.meta.dir + "/helper.ts")).value;',
    "code.ts",
  ],
  ["require", 'export default () => require(import.meta.dir + "/helper.ts").value;', "code.ts"],
  ["transitive", 'import {value} from "./helper.ts"; export default () => value();', "helper.ts"],
  ["absolute", 'import {value} from "__HELPER__"; export default () => value();', "helper.ts"],
] as const) {
  test(`code modules reject ${name} with a located dynamic_code diagnostic`, async () => {
    const { root, file } = await project(
      'import {loopy,code} from "@hatimcodes/loopy";export default loopy("dynamic",{input:{},run:()=>code("x",{in:{},out:{kind:"value",type:"number"},module:"./code.ts"})});',
    );

    await writeFile(join(root, "code.ts"), code.replace("__HELPER__", join(root, "helper.ts")));
    await writeFile(
      join(root, "helper.ts"),
      'export const value=()=>import(import.meta.dir + "/escaped.ts");',
    );
    expect(await diagnosticsFor(file)).toMatchObject([
      {
        code: "dynamic_code",
        file: join(root, reportedFile),
        line: 1,
        column: expect.any(Number),
      },
    ]);
  });
}

test("parser modules reject dynamic imports in their local dependencies", async () => {
  const { root, file } = await project(
    'import {loopy,defineCommand} from "@hatimcodes/loopy";const cmd=defineCommand({key:"custom",program:"echo",parse:"./parse.ts"},{kind:"value",type:"number"});export default loopy("parser",{input:{},run:()=>cmd()});',
  );

  await writeFile(
    join(root, "parse.ts"),
    'import {value} from "./helper.ts";export default ()=>value();',
  );
  await writeFile(
    join(root, "helper.ts"),
    'export const value=()=>import(import.meta.dir+"/escaped.ts");',
  );
  expect(await diagnosticsFor(file)).toMatchObject([
    { code: "dynamic_code", file: join(root, "helper.ts") },
  ]);
});

for (const wrapper of [
  "{options}",
  "({options} as const)",
  "({options} satisfies object)",
  "({options})!",
  "((({options})))",
]) {
  test(`options retain module validation through ${wrapper}`, async () => {
    const options = wrapper.replace(
      "{options}",
      '{in:{},out:{kind:"value",type:"number"},module:"./not-function.ts"}',
    );

    const { root, file } = await project(
      `import {loopy,code} from "@hatimcodes/loopy";export default loopy("wrapped",{input:{},run:()=>code("x",${options})});`,
    );

    await writeFile(join(root, "not-function.ts"), "export default 1;");
    expect(await diagnosticsFor(file)).toMatchObject([
      { code: "module_default", file: join(root, "not-function.ts"), line: 1, column: 1 },
    ]);
  });
}

for (const specifier of ["@loopy/sdk", "loopy/graph", "lodash"]) {
  test(`author builders reject ${specifier}`, async () => {
    const { file } = await project(
      `import {loopy} from ${JSON.stringify(specifier)}; export default loopy("private-sdk", {input: {}, run: () => 1});`,
    );

    expect(await diagnosticsFor(file)).toContainEqual(
      expect.objectContaining({
        code: "module_import",
        message: expect.stringContaining("inside a code() module"),
      }),
    );
  });
}

for (const specifier of ["./missing", "not-a-real-loopy-fixture-package"]) {
  test(`unresolved author import ${specifier} remains diagnostic data`, async () => {
    const { root, file } = await project(
      'import {loopy,code} from "@hatimcodes/loopy";export default loopy("broken",{input:{},run:()=>code("x",{in:{},out:{kind:"value",type:"number"},module:"./code.ts"})});',
    );

    await writeFile(
      join(root, "code.ts"),
      `import {value} from ${JSON.stringify(specifier)};export default ()=>value;`,
    );
    expect(await diagnosticsFor(file)).toMatchObject([
      {
        code: specifier.startsWith(".") ? "source_error" : "bundle_failed",
        message: expect.stringContaining(specifier.replace("./", "")),
      },
    ]);
  });
}

test("a missing builder dependency remains a source diagnostic", async () => {
  const { file } = await project('import {missing} from "./missing";export default missing;');
  expect(await diagnosticsFor(file)).toMatchObject([
    { code: "source_error", message: expect.stringContaining("missing") },
  ]);
});

test("a label key is ordinary data outside command options, and label flags compile", async () => {
  const { root, file } = await project(
    'import {loopy,code,defineCommand} from "@hatimcodes/loopy"; const gh=defineCommand({key:"gh.issue",program:"gh",flags:{label:{cli:"--label",kind:"string",repeatable:true}}}); export default loopy("labels", {input:{name:"string"},run:({input})=>{gh({flags:{label:[input.get("name")]}},{label:"tag"});return code("step",{in:{label:input.get("name")},out:{kind:"value",type:"string"},module:"./step.ts"});}});',
  );

  await writeFile(join(root, "step.ts"), "export default (input) => input.label;");
  const result = await compileOrThrow(file);

  expect(result.graph.nodes.slice(0, 2).map((node) => node.label)).toEqual(["tag", "step"]);
});
