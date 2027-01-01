import { chmod, cp, readdir, rm } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { Schema } from "effect";
import * as ts from "typescript";
import { root, runBun } from "./bun";

const packages = resolve(root, "packages");

const packageDist = resolve(packages, "loopy/dist");

const manifestSchema = Schema.Struct({
  name: Schema.String,
  exports: Schema.Record(Schema.String, Schema.String),
});

async function vendoredPackages() {
  const entries = await readdir(packages, { withFileTypes: true });

  return entries.flatMap((entry) =>
    entry.isDirectory() && entry.name !== "loopy" ? [entry.name] : [],
  );
}

async function packageExports(vendored: readonly string[]) {
  const exports = new Map<string, string>();

  for (const name of vendored) {
    const manifest: unknown = await Bun.file(resolve(packages, name, "package.json")).json();

    const decoded = Schema.decodeUnknownSync(manifestSchema)(manifest);

    for (const [subpath, target] of Object.entries(decoded.exports)) {
      const specifier = decoded.name + (subpath === "." ? "" : subpath.slice(1));
      exports.set(specifier, relative(packages, resolve(packages, name, target)));
    }
  }

  return exports;
}

function moduleSpecifier(node: ts.StringLiteral) {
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

async function rewriteModules(directory: string, exports: Map<string, string>) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = resolve(directory, entry.name);

    if (entry.isDirectory()) {
      await rewriteModules(file, exports);
      continue;
    }

    if (!file.endsWith(".js") && !file.endsWith(".d.ts")) {
      continue;
    }

    const source = await Bun.file(file).text();
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const edits: { start: number; end: number; text: string }[] = [];
    const declarations = file.endsWith(".d.ts");

    function visit(node: ts.Node) {
      if (ts.isStringLiteral(node) && moduleSpecifier(node) && node.text.startsWith("@loopy/")) {
        const target = exports.get(node.text);

        if (!target) {
          throw new Error(`Unknown private package export '${node.text}' in ${file}`);
        }

        const emitted = target.replace(/\.tsx?$/, ".js");
        const targetFile = resolve(packageDist, declarations ? "types" : ".", emitted);
        const path = relative(dirname(file), targetFile);
        edits.push({
          start: node.getStart(parsed),
          end: node.getEnd(),
          text: JSON.stringify(path.startsWith(".") ? path : `./${path}`),
        });
      }

      ts.forEachChild(node, visit);
    }

    visit(parsed);

    if (edits.length > 0) {
      const rewritten = edits
        .sort((a, b) => b.start - a.start)
        .reduce(
          (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end),
          source,
        );

      await Bun.write(file, rewritten);
    }
  }
}

await rm(packageDist, { recursive: true, force: true });

const vendored = await vendoredPackages();

const exports = await packageExports(vendored);

const config = resolve(packages, `loopy/.tsconfig.build.generated-${process.pid}.json`);

const paths = Object.fromEntries(
  [...exports].map(([specifier, target]) => [specifier, [`../${target}`]]),
);

await Bun.write(
  config,
  JSON.stringify({
    extends: "./tsconfig.build.json",
    compilerOptions: { paths },
    include: ["src", ...vendored.map((name) => `../${name}/src`)],
  }),
);

try {
  // TypeScript 7 is installed as @typescript/native beside the TypeScript 6 JS API that
  // typescript-eslint and this script's AST walk need; both packages ship a `tsc` bin.
  const tsc = resolve(root, "node_modules/@typescript/native/bin/tsc");

  await runBun([tsc, "-p", config], {
    errorMessage: "Package JavaScript and declaration build failed",
  });
} finally {
  await rm(config, { force: true });
}

await rewriteModules(packageDist, exports);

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

await runBun(["run", "--cwd", "apps/dashboard", "build"], {
  errorMessage: "Dashboard build failed",
});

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
