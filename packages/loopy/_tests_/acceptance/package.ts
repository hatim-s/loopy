import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Schema } from "effect";

const repository = resolve(import.meta.dir, "../../../..");

// The consumer typechecks with the same effect-tsgo and TypeScript 7 builds the repository pins.
const { devDependencies: pinned } = Schema.decodeUnknownSync(
  Schema.Struct({
    devDependencies: Schema.Struct({
      "@effect/tsgo": Schema.String,
      "@typescript/native": Schema.String,
      "bun-types": Schema.String,
    }),
  }),
)(await Bun.file(join(repository, "package.json")).json());

async function assertPrivateImportsAbsent(directory: string) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);

    if (entry.isDirectory()) {
      await assertPrivateImportsAbsent(file);
    } else if (file.endsWith(".js") || file.endsWith(".d.ts")) {
      const source = await Bun.file(file).text();

      if (
        /(?:from\s*|import\s*(?:\(\s*)?|Bun\.resolveSync\(\s*|import\.meta\.resolve\(\s*)["']@loopy\//.test(
          source,
        )
      ) {
        throw new Error(`Packed file still references a private package: ${file}`);
      }
    }
  }
}

async function verifyPackedDistribution() {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "loopy-package-")));
  const home = join(fixture, "home");

  const environment = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: fixture,
    TMPDIR: fixture,
    LOOPY_HOME: home,
  };

  async function run(args: string[], cwd = fixture) {
    const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
      cwd,
      env: environment,
      stdout: "pipe",
      stderr: "pipe",
    });

    const timer = setTimeout(() => child.kill(), 120_000);

    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      if (code !== 0) {
        throw new Error(`${args.join(" ")} exited ${code}\n${stdout}\n${stderr}`);
      }

      return stdout;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const archive = join(fixture, "loopy.tgz");
    await run(
      ["pm", "pack", "--ignore-scripts", "--filename", archive],
      join(repository, "packages/loopy"),
    );
    await Bun.write(
      join(fixture, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: { "@hatimcodes/loopy": `file:${archive}` },
        devDependencies: pinned,
      }),
    );
    await run(["install", "--ignore-scripts"]);
    const author = join(fixture, "author");
    await mkdir(join(author, ".loopy/loopies"), { recursive: true });
    await mkdir(join(fixture, "caller/listing"), { recursive: true });
    await assertPrivateImportsAbsent(join(fixture, "node_modules/@hatimcodes/loopy/dist"));
    await Bun.write(
      join(fixture, "consumer.ts"),
      `
import {loopy, type Duration, type LoopyDefinition, type LoopyGraph, type OutSchema, type Ref} from "@hatimcodes/loopy";
import * as contract from "@hatimcodes/loopy/contract";
import * as engine from "@hatimcodes/loopy/engine";
import * as local from "@hatimcodes/loopy/local";
const spec = {input: {}, run: () => 42} satisfies LoopyDefinition<{}>;
const definition: LoopyGraph = loopy("typed-package", spec);
const value: Ref<number> | undefined = undefined;
const timeout: Duration = "5m";
const out: OutSchema = {kind: "value", type: "number"};
void [definition, value, timeout, out, contract, engine, local];
`,
    );
    await run([
      "node_modules/.bin/effect-tsgo",
      "tsc",
      "--noEmit",
      "--strict",
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      "--target",
      "ES2022",
      "--types",
      "bun-types",
      "consumer.ts",
    ]);
    await Bun.write(
      join(author, "entry.ts"),
      `
import {loopy, fs, code} from "@hatimcodes/loopy";
export default loopy("packed", {input: { value: "number" }, run: ({input}) => {
  fs.ls({args: ["./listing"]});
  return code("answer", {in: { value: input.get("value") }, out: {kind: "value", type: "number"}, module: "./answer.ts"});
}});
`,
    );
    await Bun.write(
      join(author, "answer.ts"),
      "export default ({ value }: { value: number }) => 2 * value;",
    );
    await run([
      "node_modules/@hatimcodes/loopy/dist/cli/src/index.js",
      "--home",
      home,
      "--cwd",
      author,
      "graph",
      "entry.ts",
    ]);
    await Bun.write(
      join(fixture, "execute.ts"),
      Bun.file(join(import.meta.dir, "packed-consumer.ts")),
    );
    console.log(await run(["execute.ts", home, fixture]));
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

await verifyPackedDistribution();
