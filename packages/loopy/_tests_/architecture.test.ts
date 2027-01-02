import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Schema } from "effect";
import { parseSync, Visitor } from "oxc-parser";
import { bundleForBrowser } from "../../runtime/_tests_/fixtures/bundle";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";

const ROOT = resolve(import.meta.dir, "../../..");

const PACKAGES = ["core", "contract", "sdk", "runtime", "compiler", "cli", "loopy"] as const;

type Package = (typeof PACKAGES)[number];

const ALLOWED: Record<Package, readonly Package[]> = {
  core: [],
  contract: ["core"],
  sdk: ["core"],
  runtime: ["core", "contract", "sdk"],
  compiler: ["core", "contract", "sdk", "runtime"],
  cli: ["core", "contract", "sdk", "runtime", "compiler"],
  loopy: ["core", "contract", "sdk", "runtime", "compiler", "cli"],
};

const RUNTIME_LAYERS = ["os", "http", "host", "store", "executor", "service", "local"] as const;

type RuntimeLayer = (typeof RUNTIME_LAYERS)[number];

const RUNTIME_IMPORTS: Record<RuntimeLayer, readonly RuntimeLayer[]> = {
  os: [],
  http: [],
  host: [],
  store: ["os"],
  executor: ["os"],
  service: ["http"],
  local: ["os", "http", "host", "store", "executor", "service"],
};

// Engine lives in core, so host needs no other package; only local composes the SDK.
const RUNTIME_PACKAGES: Record<RuntimeLayer, readonly Package[]> = {
  os: ["core"],
  http: [],
  host: ["core"],
  store: ["core", "contract"],
  executor: ["core", "contract"],
  service: ["core", "contract"],
  local: ["core", "contract", "sdk"],
};

const strings = Schema.Record(Schema.String, Schema.String);

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      private: Schema.optional(Schema.Boolean),
      exports: Schema.optional(
        Schema.Record(Schema.String, Schema.Union([Schema.String, strings])),
      ),
      dependencies: Schema.optional(strings),
      devDependencies: Schema.optional(strings),
      scripts: Schema.optional(strings),
    }),
  ),
);

const manifests = new Map<string, ReturnType<typeof decodeManifest>>();

function manifest(directory: string) {
  const cached = manifests.get(directory);

  if (cached) {
    return cached;
  }

  const config = decodeManifest(readFileSync(join(directory, "package.json"), "utf8"));
  manifests.set(directory, config);

  return config;
}

function packageRoot(owner: Package): string {
  return join(ROOT, "packages", owner);
}

function sourceRoot(owner: Package): string {
  return join(packageRoot(owner), "src");
}

const GENERATED = new Set(["node_modules", "dist"]);

function collectSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return GENERATED.has(entry.name) ? [] : collectSources(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const sources = ["packages", "apps", "scripts", "examples"].flatMap((dir) =>
  collectSources(join(ROOT, dir)),
);

function inside(directory: string, file: string) {
  return file.startsWith(`${directory}/`);
}

function sourceFiles(directory: string) {
  return sources.filter((file) => inside(directory, file));
}

const isString = Schema.is(Schema.String);

const fileImports = new Map<string, readonly string[]>();

function importsOf(file: string): readonly string[] {
  const cached = fileImports.get(file);

  if (cached) {
    return cached;
  }

  const source = parseSync(file, readFileSync(file, "utf8"));

  if (source.errors.length) {
    throw new Error(`${relative(ROOT, file)}: ${source.errors[0]?.message}`);
  }

  const imports: string[] = [];

  // Module records alone miss import types and TypeScript's import-equals syntax.
  new Visitor({
    ImportDeclaration: ({ source }) => imports.push(source.value),
    ExportAllDeclaration: ({ source }) => imports.push(source.value),
    ExportNamedDeclaration: ({ source }) => {
      if (source) {
        imports.push(source.value);
      }
    },
    TSImportType: ({ source }) => imports.push(source.value),
    TSExternalModuleReference: ({ expression }) => imports.push(expression.value),
    ImportExpression: ({ source }) => {
      if (source.type === "Literal" && isString(source.value)) {
        imports.push(source.value);
      } else if (source.type === "TemplateLiteral" && source.expressions.length === 0) {
        const value = source.quasis[0]?.value.cooked;

        if (isString(value)) {
          imports.push(value);
        }
      }
    },
  }).visit(source.program);

  fileImports.set(file, imports);

  return imports;
}

function resolveImport(file: string, specifier: string): string {
  const path = resolve(dirname(file), specifier);

  const target = [
    path,
    `${path}.ts`,
    `${path}.tsx`,
    join(path, "index.ts"),
    join(path, "index.tsx"),
  ].find((candidate) => /\.tsx?$/.test(candidate) && existsSync(candidate));

  if (!target) {
    throw new Error(`${relative(ROOT, file)} has an unresolved import (${specifier}).`);
  }

  return target;
}

const workspaces = new Map(
  PACKAGES.map((owner) => [owner === "loopy" ? "@hatimcodes/loopy" : `@loopy/${owner}`, owner]),
);

const BUILTIN = /^(?:node|bun):/;

function packageName(specifier: string) {
  const [scope = "", name = ""] = specifier.split("/");

  return scope.startsWith("@") ? `${scope}/${name}` : scope;
}

function workspaceImport(specifier: string) {
  const name = packageName(specifier);
  const owner = workspaces.get(name);

  if (!owner) {
    return;
  }

  const key = `.${specifier.slice(name.length)}`;
  const exported = Object.hasOwn(manifest(packageRoot(owner)).exports ?? {}, key);

  return { owner, name, exported };
}

function runtimeLayer(file: string) {
  const path = relative(sourceRoot("runtime"), file);

  return RUNTIME_LAYERS.find((candidate) => path.startsWith(`${candidate}/`));
}

function runtimeViolations(file: string, target: string): string[] {
  const root = sourceRoot("runtime");
  const layer = runtimeLayer(file);
  const targetLayer = runtimeLayer(target);

  if (!layer || !targetLayer || layer === targetLayer) {
    return [];
  }

  if (!RUNTIME_IMPORTS[layer].includes(targetLayer)) {
    return [`${relative(ROOT, file)} may not import runtime ${targetLayer}.`];
  }

  if (target !== join(root, targetLayer, "index.ts")) {
    return [`${relative(ROOT, file)} must import runtime ${targetLayer} through its barrel.`];
  }

  return [];
}

// The build publishes every package directory, so a package or runtime layer missing here would skip every check.
test("every package and runtime layer directory has an import rule", () => {
  const directories = (path: string) =>
    readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

  expect(directories(join(ROOT, "packages"))).toEqual([...PACKAGES].sort());
  expect(directories(sourceRoot("runtime"))).toEqual([...RUNTIME_LAYERS].sort());
});

test("source imports follow package ownership, explicit exports and declared dependencies", () => {
  const violations: string[] = [];

  for (const owner of PACKAGES) {
    const config = manifest(packageRoot(owner));
    const workspaceDeps = owner === "loopy" ? config.devDependencies : config.dependencies;
    const root = sourceRoot(owner);

    for (const file of sourceFiles(root)) {
      const name = relative(ROOT, file);
      const layer = owner === "runtime" ? runtimeLayer(file) : undefined;

      for (const specifier of importsOf(file)) {
        if (specifier.startsWith(".")) {
          const target = resolveImport(file, specifier);

          if (!inside(root, target)) {
            violations.push(`${name} crosses a package through ${specifier}.`);
          }

          if (
            owner === "core" &&
            !relative(root, file).startsWith("engine/") &&
            relative(root, target).startsWith("engine/")
          ) {
            violations.push(`${name} may not import the engine layer.`);
          }

          if (owner === "runtime") {
            violations.push(...runtimeViolations(file, target));
          }

          continue;
        }

        const imported = workspaceImport(specifier);

        if (!imported) {
          if (specifier.startsWith("@loopy/")) {
            violations.push(`${name} imports an unknown workspace alias (${specifier}).`);
          } else if (
            !BUILTIN.test(specifier) &&
            config.dependencies?.[packageName(specifier)] === undefined
          ) {
            violations.push(`${name} imports undeclared ${packageName(specifier)}.`);
          }

          continue;
        }

        if (!ALLOWED[owner].includes(imported.owner)) {
          violations.push(`${name} may not import ${imported.owner} (${specifier}).`);
        }

        if (layer && !RUNTIME_PACKAGES[layer].includes(imported.owner)) {
          violations.push(`${name} in runtime ${layer} may not import ${imported.owner}.`);
        }

        if (!imported.exported) {
          violations.push(`${name} imports an undeclared export (${specifier}).`);
        }

        if (workspaceDeps?.[imported.name] !== "workspace:*") {
          violations.push(`${name} needs a declared workspace dependency for ${specifier}.`);
        }
      }
    }
  }

  expect(violations).toEqual([]);
});

function packageDirectoryOf(file: string) {
  return PACKAGES.find((owner) => inside(packageRoot(owner), file));
}

function declares(config: ReturnType<typeof manifest>, name: string) {
  return (config.dependencies?.[name] ?? config.devDependencies?.[name]) !== undefined;
}

/**
 * Files test or tool code loads, starting from every file outside a fixtures directory. Author
 * definitions under fixtures are compiled from disk, never imported, so they import `@hatimcodes/loopy`
 * the way any author file does.
 */
function loadedFiles(roots: string[]) {
  const loaded = new Set<string>();

  const pending = roots.flatMap((root) =>
    sourceFiles(root).filter((file) => !relative(root, file).split("/").includes("fixtures")),
  );

  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (loaded.has(file)) {
      continue;
    }

    loaded.add(file);
    pending.push(
      ...importsOf(file)
        .filter((specifier) => specifier.startsWith("."))
        .map((specifier) => resolveImport(file, specifier)),
    );
  }

  return [...loaded];
}

// A test that needs a higher package lives with the lowest owner allowed to import it.
test("package tests import only their own package and the packages below it", () => {
  const violations: string[] = [];
  const roots = PACKAGES.map((owner) => join(packageRoot(owner), "_tests_"));

  for (const file of loadedFiles(roots)) {
    const owner = packageDirectoryOf(file);

    if (!owner || !inside(join(packageRoot(owner), "_tests_"), file)) {
      continue;
    }

    const name = relative(ROOT, file);
    const config = manifest(packageRoot(owner));
    const allowed = [owner, ...ALLOWED[owner]];

    for (const specifier of importsOf(file)) {
      if (specifier.startsWith(".")) {
        const target = packageDirectoryOf(resolveImport(file, specifier));

        if (target && !allowed.includes(target)) {
          violations.push(`${name} may not reach ${target} (${specifier}).`);
        }

        continue;
      }

      const imported = workspaceImport(specifier);

      if (!imported) {
        continue;
      }

      if (!allowed.includes(imported.owner)) {
        violations.push(`${name} may not import ${imported.owner} (${specifier}).`);
      } else if (imported.owner !== owner && !declares(config, imported.name)) {
        violations.push(`${name} needs a declared workspace dependency for ${specifier}.`);
      }

      if (!imported.exported) {
        violations.push(`${name} imports an undeclared export (${specifier}).`);
      }
    }
  }

  expect(violations).toEqual([]);
});

test("private manifests expose explicit existing source entries and declare the package DAG", () => {
  const violations: string[] = [];
  const root = manifest(ROOT);

  for (const owner of PACKAGES.filter((candidate) => candidate !== "loopy")) {
    const config = manifest(packageRoot(owner));

    if (config.name !== `@loopy/${owner}` || config.private !== true) {
      violations.push(`${owner} must be a private @loopy package.`);
    }

    if (root.devDependencies?.[config.name] !== "workspace:*") {
      violations.push(`Root tests need ${config.name} as a workspace dependency.`);
    }

    // Private packages export plain source paths, never conditions.
    for (const [key, entry] of Object.entries(Schema.decodeUnknownSync(strings)(config.exports))) {
      if (
        key.includes("*") ||
        entry.includes("*") ||
        !entry.startsWith("./src/") ||
        !existsSync(resolve(packageRoot(owner), entry))
      ) {
        violations.push(`${owner} has an invalid explicit source export (${key}).`);
      }
    }

    for (const [name, version] of Object.entries(config.dependencies ?? {})) {
      if (!name.startsWith("@loopy/")) {
        continue;
      }

      const target = workspaceImport(name);

      if (!target || !ALLOWED[owner].includes(target.owner) || version !== "workspace:*") {
        violations.push(`${owner} declares an invalid workspace dependency (${name}).`);
      }
    }
  }

  expect(
    Object.keys(manifest(packageRoot("loopy")).dependencies ?? {}).filter((name) =>
      name.startsWith("@loopy/"),
    ),
  ).toEqual([]);
  expect(violations).toEqual([]);
});

// An incremental checkout can leave dependencies and build output in a removed app directory.
const apps = readdirSync(join(ROOT, "apps")).filter((name) =>
  ["package.json", "src", "dev", "_tests_"].some((part) =>
    existsSync(join(ROOT, "apps", name, part)),
  ),
);

test("apps use public workspace exports and dashboard uses only contract", () => {
  const violations: string[] = [];

  for (const app of apps) {
    const root = join(ROOT, "apps", app, "src");
    const config = manifest(join(ROOT, "apps", app));

    for (const file of sourceFiles(root)) {
      for (const specifier of importsOf(file)) {
        const imported = workspaceImport(specifier);

        if (imported) {
          if (
            imported.owner === "loopy" ||
            !imported.exported ||
            (app === "dashboard" && imported.owner !== "contract")
          ) {
            violations.push(
              `${relative(ROOT, file)} imports a forbidden package entry (${specifier}).`,
            );
          }

          if (config.dependencies?.[imported.name] !== "workspace:*") {
            violations.push(`${app} must declare ${imported.name} as a workspace dependency.`);
          }
        } else if (
          specifier.startsWith(".") &&
          /packages\//.test(relative(ROOT, resolve(dirname(file), specifier)))
        ) {
          violations.push(`${relative(ROOT, file)} reaches package source (${specifier}).`);
        }
      }
    }
  }

  expect(violations).toEqual([]);
});

test("app tests and development tools declare the workspace packages they import", () => {
  const violations: string[] = [];

  for (const app of apps) {
    const directory = join(ROOT, "apps", app);
    const config = manifest(directory);
    const roots = ["_tests_", "dev"].map((path) => join(directory, path));

    for (const file of loadedFiles(roots).filter((path) => inside(directory, path))) {
      for (const specifier of importsOf(file)) {
        const imported = workspaceImport(specifier);

        if (!imported) {
          continue;
        }

        const name = relative(ROOT, file);

        if (!imported.exported) {
          violations.push(`${name} imports an undeclared export (${specifier}).`);
        }

        if (!declares(config, imported.name)) {
          violations.push(`${name} needs ${app} to declare ${imported.name}.`);
        }
      }
    }
  }

  expect(violations).toEqual([]);
});

test("relative imports omit extensions and index filenames and nothing uses an @/ alias", () => {
  const violations = sources.flatMap((file) =>
    importsOf(file).flatMap((specifier) =>
      specifier.startsWith("@/") ||
      (specifier.startsWith(".") && /\.[jt]sx?$|(?:^|\/)index$/.test(specifier))
        ? [`${relative(ROOT, file)} imports ${specifier}.`]
        : [],
    ),
  );

  expect(violations).toEqual([]);
});

test("the entries tsconfig.portable.json typechecks without Bun also bundle for the browser", async () => {
  const { include } = Schema.decodeUnknownSync(
    Schema.Struct({ include: Schema.Array(Schema.String) }),
  )(JSON.parse(readFileSync(join(ROOT, "tsconfig.portable.json"), "utf8")));

  await bundleForBrowser(
    include.map((entry) => join(ROOT, entry)),
    qualityTestRoot("portable"),
    { naming: "[dir]/[name].[ext]" },
  );
});

test("the test script runs every package and app test root", () => {
  const test = manifest(ROOT).scripts?.test ?? "";

  const roots = ["packages", "apps"]
    .flatMap((parent) =>
      readdirSync(join(ROOT, parent)).map((owner) => `${parent}/${owner}/_tests_`),
    )
    .filter((root) => existsSync(join(ROOT, root)));

  expect(roots.filter((root) => !test.split(" ").includes(`./${root}`))).toEqual([]);
});

test("the published manifest depends on exactly the vendored packages' external dependencies", () => {
  const external = new Map<string, string>();
  const conflicts: string[] = [];

  for (const owner of PACKAGES.filter((candidate) => candidate !== "loopy")) {
    for (const [name, version] of Object.entries(manifest(packageRoot(owner)).dependencies ?? {})) {
      if (name.startsWith("@loopy/")) {
        continue;
      }

      if ((external.get(name) ?? version) !== version) {
        conflicts.push(
          `${owner} pins ${name} as ${version}, another package as ${external.get(name)}.`,
        );
      }

      external.set(name, version);
    }
  }

  expect(conflicts).toEqual([]);
  expect(manifest(packageRoot("loopy")).dependencies).toEqual(Object.fromEntries(external));
});
