import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { graphBundles } from "@loopy/core";
import type { Bundle } from "../src/types";
import { compileOrThrow, diagnosticsFor, project } from "./fixtures/compile";

async function savedBundle(root: string, bundle: Bundle | undefined) {
  if (!bundle) {
    throw new Error("Expected an executable bundle.");
  }

  const path = join(root, "pinned.js");
  await writeFile(path, bundle.bytes);

  return path;
}

test("the same loopy compiled from two checkout locations has one revision", async () => {
  const compileCopy = async () => {
    const { root, file } = await project(
      'import {loopy,defineCommand,code,uuid,now} from "@hatimcodes/loopy"; const echo=defineCommand({key:"custom.echo",program:"echo",parse:"./parse.ts"},{kind:"value",type:"string"}); export default loopy("moved", {input:{},run:()=>code("value",{in:{word:echo({args:["hi"]}),id:uuid(),time:now()},out:{kind:"value",type:"string"},module:"./lib/value.ts"})});',
    );

    await writeFile(join(root, "parse.ts"), "export default (result)=>result.stdout.trim();");
    await Bun.write(join(root, "lib/value.ts"), "export default (input)=>input.word;");

    return compileOrThrow(file);
  };

  const [first, second] = [await compileCopy(), await compileCopy()];
  expect(first.revision).toBe(second.revision);
  expect(
    first.graph.nodes.flatMap((node) => (node.kind === "code" ? [node.module.path] : [])),
  ).toEqual(["lib/value.ts"]);
});

test("bundle hashes are stable, code changes alter revisions and whitespace does not", async () => {
  const { root, file } = await project(
    'import {loopy,code,fs} from "@hatimcodes/loopy"; export default loopy("hashes", {input:{},run:()=>{fs.ls();return code("value",{in:{},out:{kind:"value",type:"number"},module:"./value.ts"});}});',
  );

  const module = join(root, "value.ts");
  await writeFile(module, "export default () => 1;");
  const first = await compileOrThrow(file);
  const second = await compileOrThrow(file);

  expect(first.bundles.map((value) => value.bundleHash)).toEqual(
    second.bundles.map((value) => value.bundleHash),
  );
  expect(first.revision).toBe(second.revision);
  await writeFile(module, "\n// whitespace\nexport default  ( ) => 1 ;\n");
  await writeFile(file, `\n${await Bun.file(file).text()}\n`);
  const whitespace = await compileOrThrow(file);

  expect(whitespace.revision).toBe(first.revision);
  await writeFile(module, "export default () => 2;");
  const changed = await compileOrThrow(file);

  expect(changed.revision).not.toBe(first.revision);
  expect(first.bundles).toHaveLength(2);
});

for (const name of ["hello", "review"]) {
  test(`the public ${name} example compiles with its executable bundles`, async () => {
    const { graph, bundles } = await compileOrThrow(
      resolve(import.meta.dir, `../../../examples/${name}.loopy.ts`),
    );

    expect(graph.name).toBe(name);
    expect(bundles.map(({ nodeId, bundleHash }) => ({ nodeId, bundleHash }))).toEqual(
      graphBundles(graph),
    );
    expect(bundles.length).toBeGreaterThan(0);
  });
}

test("shared modules keep one bundle per runner kind and a reference for each step", async () => {
  const { root, file } = await project(`import {loopy,code,defineCommand} from "@hatimcodes/loopy";
const cmd=defineCommand({key:"custom",program:"echo",parse:"./step.ts"},{kind:"value",type:"number"});
export default loopy("shared",{input:{},run:()=>{
  cmd({}, {label:"parse1"});
  code("first",{in:{},out:{kind:"value",type:"number"},module:"./step.ts"});
  cmd({}, {label:"parse2"});
  return code("second",{in:{},out:{kind:"value",type:"number"},module:"./step.ts"});
}});`);

  await writeFile(
    join(root, "step.ts"),
    "const offset = 1; export default (input: {stdout:string}) => Number(input.stdout) + offset;",
  );
  const { graph, bundles } = await compileOrThrow(file);
  expect(bundles.map(({ nodeId, bundleHash }) => ({ nodeId, bundleHash }))).toEqual(
    graphBundles(graph),
  );
  const [parser, code, nextParser, nextCode] = bundles;
  expect(parser?.bytes).not.toEqual(code?.bytes);
  expect(nextParser?.bytes).toBe(parser?.bytes);
  expect(nextCode?.bytes).toBe(code?.bytes);
  const path = await savedBundle(root, parser);
  const { default: parse }: { default: (input: { stdout: string }) => number } = await import(path);
  expect(parse({ stdout: "41" })).toBe(42);
});

test("code bundle import.meta names each source module instead of the saved bundle", async () => {
  const { root, file } = await project(
    'import {loopy,code} from "@hatimcodes/loopy"; export default loopy("paths", {input:{},run:()=>code("paths",{in:{},out:{kind:"record",fields:{entry:"string",helper:"string"}},module:"./code.ts"})});',
  );

  await writeFile(
    join(root, "code.ts"),
    'import {helper} from "./lib/helper.ts"; export default () => ({entry:import.meta.path,helper});',
  );
  await Bun.write(join(root, "lib/helper.ts"), "export const helper = import.meta.path;");
  const result = await compileOrThrow(file);

  const saved = await savedBundle(root, result.bundles[0]);

  const { default: run }: { default: () => { entry: string; helper: string } } = await import(
    saved
  );

  expect(run()).toEqual({ entry: join(root, "code.ts"), helper: join(root, "lib/helper.ts") });
});

for (const specifier of ["./lib/helper.ts", "@local/helper"]) {
  test(`changes to ${specifier} affect revisions while the saved code stays pinned`, async () => {
    const { root, file } = await project(
      'import {loopy,code} from "@hatimcodes/loopy";export default loopy("pinned",{input:{},run:()=>code("x",{in:{},out:{kind:"value",type:"number"},module:"./code.ts"})});',
    );

    const alias = specifier === "@local/helper";

    if (alias) {
      await configureAlias(root);
    }

    await writeFile(
      join(root, "code.ts"),
      alias
        ? 'import {value} from "@local/helper";export default ()=>value;'
        : 'export default async () => (await import("./lib/helper.ts")).value;',
    );
    const helper = join(root, "lib/helper.ts");
    await Bun.write(helper, "export const value=1;");
    const first = await compileOrThrow(file);
    await writeFile(helper, "export const value=2;");
    const second = await compileOrThrow(file);

    expect(first.bundles[0]?.bundleHash).not.toBe(second.bundles[0]?.bundleHash);
    expect(first.revision).not.toBe(second.revision);
    const saved = await savedBundle(root, first.bundles[0]);
    await rm(helper);
    const { default: run }: { default: () => number | Promise<number> } = await import(saved);
    expect(await run()).toBe(1);
  });
}

function configureAlias(root: string) {
  return writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@local/*": ["./lib/*"] } } }),
  );
}

for (const expression of [
  "import(path)",
  "require(path)",
  "new Function(path)()",
  "eval(path)",
  "import.meta.require(path)",
  "(0, eval)(path)",
  "globalThis.Function(path)()",
  "globalThis.require?.(path)",
  "new globalThis.AsyncFunction(path)()",
  "globalThis.GeneratorFunction(path)()",
  "globalThis.createRequire(path)",
  "globalThis.importSync(path)",
  "globalThis.import(path)",
  "import.meta.resolve(path)",
  "Bun.plugin({setup() {}})",
  "new Bun.Transpiler()",
]) {
  test(`emitted bundle rejects ${expression} in a tsconfig alias dependency`, async () => {
    const { root, file } = await project(
      'import {loopy,code} from "@hatimcodes/loopy";export default loopy("alias",{input:{},run:()=>code("x",{in:{path:"./escaped.ts"},out:{kind:"value",type:"number"},module:"./code.ts"})});',
    );

    await configureAlias(root);
    await writeFile(
      join(root, "code.ts"),
      'import {value} from "@local/helper";export default ({path})=>value(path);',
    );
    await Bun.write(join(root, "lib/helper.ts"), `export const value=(path)=>${expression};`);

    expect(await diagnosticsFor(file)).toMatchObject([
      {
        code: "dynamic_code",
        file: join(root, "code.ts"),
        line: expect.any(Number),
        column: expect.any(Number),
      },
    ]);
  });
}

test("node_modules dependencies with literal dynamic imports bundle their helpers", async () => {
  const { root, file } = await project(
    'import {loopy,code} from "@hatimcodes/loopy";export default loopy("dependency",{input:{},run:()=>code("x",{in:{},out:{kind:"value",type:"number"},module:"./code.ts"})});',
  );

  await writeFile(
    join(root, "code.ts"),
    'import {value} from "literal-dependency";export default ()=>value();',
  );
  const dependency = join(root, "node_modules/literal-dependency");
  await Bun.write(
    join(dependency, "package.json"),
    JSON.stringify({ name: "literal-dependency", type: "module", exports: "./index.js" }),
  );
  await writeFile(
    join(dependency, "index.js"),
    'export const value=async ()=>(await import("./helper.js")).value;',
  );
  await writeFile(join(dependency, "helper.js"), "export const value=42;");
  const result = await compileOrThrow(file);

  const saved = await savedBundle(root, result.bundles[0]);
  await rm(join(root, "node_modules"), { recursive: true });
  const { default: run }: { default: () => Promise<number> } = await import(saved);
  expect(await run()).toBe(42);
});

test("macro imports in code and parser modules are refused before Bun can run them", async () => {
  const { root, file } = await project(
    'import {loopy,code,defineCommand} from "@hatimcodes/loopy"; const echo=defineCommand({key:"custom.echo",program:"echo",parse:"./parse.ts"},{kind:"value",type:"string"}); export default loopy("macro", {input:{},run:()=>code("value",{in:{word:echo({args:["hi"]})},out:{kind:"value",type:"number"},module:"./value.ts"})});',
  );

  const marker = join(root, "macro-ran.txt");
  await writeFile(
    join(root, "touch.ts"),
    `import {writeFileSync} from "node:fs"; export function touch() { writeFileSync(${JSON.stringify(marker)}, "ran"); return 1; }`,
  );

  const importers = [
    [
      "value.ts",
      'import {touch} from "./touch.ts" with {type:"macro"}; export default () => touch();',
    ],
    [
      "value.ts",
      "import {touch} from './touch.ts' with {'type':'ma\\u0063ro'}; export default () => touch();",
    ],
    [
      "parse.ts",
      'import {touch} from "./touch.ts" with {type:"macro"}; export default () => touch();',
    ],
  ] as const;

  for (const [module, source] of importers) {
    await writeFile(join(root, "value.ts"), "export default () => 1;");
    await writeFile(join(root, "parse.ts"), "export default (result)=>result.stdout.trim();");
    await writeFile(join(root, module), source);
    expect(await diagnosticsFor(file)).toContainEqual(
      expect.objectContaining({
        code: "bundle_failed",
        message: expect.stringContaining('{ type: "macro" }'),
      }),
    );
    expect(await Bun.file(marker).exists()).toBe(false);
  }
});
