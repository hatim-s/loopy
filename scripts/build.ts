import { chmod, cp, rm } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import * as ts from "typescript";
import manifest from "../packages/loopy/package.json" with { type: "json" };
import { root, runBun } from "./bun";

const packages = resolve(root, "packages");

const packageDist = resolve(packages, "loopy/dist");

function moduleSpecifier(node: ts.StringLiteralLike) {
  const parent = node.parent;

  return (
    ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
      parent.moduleSpecifier === node) ||
    (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) ||
    (ts.isCallExpression(parent) &&
      parent.arguments[0] === node &&
      parent.expression.kind === ts.SyntaxKind.ImportKeyword)
  );
}

function vendoredPath(original: string, file: string) {
  // The compiler sometimes names a core type through a downstream re-export.
  // Keep the builder and engine independent of the dashboard schemas.
  const specifier = relative(packageDist, file).startsWith("types/core/")
    ? "@loopy/core"
    : original;

  const target = relative(packages, Bun.resolveSync(specifier, root));

  if (!target.startsWith(`${specifier.split("/")[1]}/src/`)) {
    throw new Error(`Unknown private package export '${specifier}' in ${file}`);
  }

  const tree = file.endsWith(".d.ts") ? resolve(packageDist, "types") : packageDist;
  const emitted = resolve(tree, target.replace(/\.tsx?$/, ".js"));
  const path = relative(dirname(file), emitted);

  return JSON.stringify(path.startsWith(".") ? path : `./${path}`);
}

async function rewriteModules(file: string) {
  const source = await Bun.file(file).text();

  // A string literal can spell the package name with escapes.
  if (!source.includes("@loopy/") && !source.includes("\\")) {
    return source;
  }

  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const paths = new Map<string, string>();
  let start = 0;
  let text = "";

  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && node.text.startsWith("@loopy/") && moduleSpecifier(node)) {
      const path = paths.get(node.text) ?? vendoredPath(node.text, file);
      paths.set(node.text, path);

      // TypeScript visits children in source order, even in generated declaration files.
      text += source.slice(start, node.getStart(parsed)) + path;
      start = node.end;
    }

    ts.forEachChild(node, visit);
  }

  visit(parsed);

  if (start === 0) {
    return source;
  }

  text += source.slice(start);
  await Bun.write(file, text);

  return text;
}

async function bundle(
  directory: string,
  entries: string[],
  { splitting = false, external = [] }: { splitting?: boolean; external?: string[] } = {},
) {
  const root = resolve(packageDist, directory);

  const { outputs } = await Bun.build({
    root,
    entrypoints: entries.map((entry) => resolve(root, entry)),
    target: "bun",
    minify: true,
    splitting,
    external,
    naming: { entry: "[dir]/[name].js", chunk: "chunk-[hash].js" },
  });

  if (outputs.length < entries.length || (!splitting && outputs.length !== entries.length)) {
    throw new Error(`Unexpected bundle count in ${directory}.`);
  }

  for (const output of outputs) {
    await Bun.write(resolve(root, output.path), output);
  }
}

// The daemon and compiler locate these by path, so no import leads to them.
const LOCATED = [
  "runtime/src/executor/worker.js",
  "sdk/src/graph/index.js",
  "sdk/src/shell/parse/index.js",
];

function importedPaths(file: string, source: string) {
  return file.endsWith(".d.ts")
    ? ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) => fileName)
    : new Bun.Transpiler({ loader: "js" })
        .scanImports(source.replace(/^#!.*/, ""))
        .map(({ path }) => path);
}

function emittedFiles(pattern: string) {
  return new Set(new Bun.Glob(pattern).scanSync({ cwd: packageDist, absolute: true, dot: true }));
}

async function removeUnreached() {
  const files = emittedFiles("**/*.{js,d.ts}");

  const entries = [
    manifest.bin.loopy,
    ...Object.values(manifest.exports).flatMap((entry) => [entry.types, entry.default]),
  ].map((entry) => resolve(packages, "loopy", entry));

  const shipped = new Set([...entries, ...LOCATED.map((entry) => resolve(packageDist, entry))]);

  // Iterating the set also visits files added while following imports.
  for (const file of shipped) {
    if (!files.has(file)) {
      throw new Error(`Missing ${file}. Check the package exports and their imports.`);
    }

    const declaration = file.endsWith(".d.ts");
    const source = declaration ? await rewriteModules(file) : await Bun.file(file).text();

    for (const path of importedPaths(file, source)) {
      if (path.startsWith(".")) {
        const extension = declaration ? ".d.ts" : ".js";
        const target = resolve(dirname(file), path.replace(/\.js$/, ""));
        const direct = `${target}${extension}`;
        shipped.add(files.has(direct) ? direct : resolve(target, `index${extension}`));
      }
    }
  }

  await Promise.all(Array.from(files, (file) => (shipped.has(file) ? undefined : rm(file))));
}

async function compilePackage() {
  // The TypeScript 6 AST API and TypeScript 7 compiler both ship a tsc bin.
  const tsc = resolve(root, "node_modules/@typescript/native/bin/tsc");

  await runBun([tsc, "-p", "packages/loopy/tsconfig.build.json"], {
    errorMessage: "Package JavaScript and declaration build failed",
  });

  await Promise.all(Array.from(emittedFiles("**/*.js"), rewriteModules));

  // Snapshotting needs one self-contained worker. The evaluator and author modules need one
  // shared graph builder, with the graph host still beside the built-in parser modules.
  await bundle("runtime/src/executor", ["worker.js"]);

  await bundle("sdk/src", ["graph/index.js", "graph-host.js"], { splitting: true });

  // Only commands that compile author source load the parser. Keep the graph host's own
  // import.meta so it can locate the evaluator and parser from an installed package.
  await bundle("cli/src", ["index.js"], {
    splitting: true,
    external: ["oxc-parser", "*/sdk/src/graph-host.js"],
  });

  await removeUnreached();
}

await rm(packageDist, { recursive: true, force: true });

const builds = await Promise.allSettled([
  compilePackage(),
  runBun(["run", "--cwd", "apps/dashboard", "build"], { errorMessage: "Dashboard build failed" }),
]);

const failures = builds.filter((result) => result.status === "rejected");

if (failures.length > 0) {
  throw new AggregateError(
    failures.map((result) => result.reason),
    "Build failed.",
  );
}

await cp(resolve(root, "apps/dashboard/dist"), resolve(packageDist, "dashboard"), {
  recursive: true,
});

await cp(resolve(root, "LICENSE"), resolve(packages, "loopy/LICENSE"));

const repository = "https://github.com/hatim-s/loopy";

// npmjs.com resolves relative links against its own site, so the packaged README points at GitHub.
function absoluteReadmeLinks(markdown: string) {
  return markdown.replace(/(?<=\]\()(?![a-z][a-z0-9+.-]*:|#|\/)[^)\s]+(?=\))/gi, (target) => {
    const kind = target.split("#")[0]?.endsWith("/") ? "tree" : "blob";

    return `${repository}/${kind}/main/${target}`;
  });
}

await Bun.write(
  resolve(packages, "loopy/README.md"),
  absoluteReadmeLinks(await Bun.file(resolve(root, "README.md")).text()),
);

await chmod(resolve(packageDist, "cli/src/index.js"), 0o755);

console.log("Built loopy with vendored workspace modules and the dashboard.");
