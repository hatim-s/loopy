import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isString } from "@loopy/core";
import { Effect } from "effect";
import { type Expression, type Node, type ParseResult, parseSync, Visitor } from "oxc-parser";
import { unwrap } from "./ast";
import { diagnostic, syntaxErrors } from "./diagnostic";
import { type AuthorDiagnostics, authorSource, type CompilationError, compilerIO } from "./errors";
import { typescriptSibling } from "./source-paths";
import type { CompilerDiagnostic } from "./types";

export const modulePath = Effect.fn(function* (specifier: string, file: string) {
  const path = specifier.startsWith("file:")
    ? fileURLToPath(specifier)
    : resolve(dirname(file), specifier);

  for (const candidate of [
    path,
    typescriptSibling(path),
    ...[".ts", ".tsx", ".js", "/index.ts", "/index.js"].map((suffix) => path + suffix),
  ]) {
    if (yield* compilerIO("source exists", candidate, () => Bun.file(candidate).exists())) {
      return yield* compilerIO("resolve source", candidate, () => realpath(candidate));
    }
  }

  return path;
});

const runtimeCode = {
  literalCalls: new Set(["require", "importSync", "import"]),
  generatedCalls: new Set([
    "eval",
    "Function",
    "AsyncFunction",
    "GeneratorFunction",
    "createRequire",
  ]),
  importMetaCalls: new Set(["require", "resolve"]),
  modules: new Set([
    "vm",
    "node:vm",
    "module",
    "node:module",
    "worker_threads",
    "node:worker_threads",
  ]),
  bunModule: "bun",
  bunMembers: new Set(["plugin", "Transpiler"]),
};

function finalName(node: Node): string | undefined {
  const target = unwrap(node);

  switch (target.type) {
    case "Identifier":
      return target.name;
    case "MemberExpression":
      if (!target.computed && target.property.type === "Identifier") {
        return target.property.name;
      }

      return target.property.type === "Literal" && isString(target.property.value)
        ? target.property.value
        : undefined;
    case "SequenceExpression": {
      const last = target.expressions.at(-1);

      return last && finalName(last);
    }

    case "ChainExpression":
    case "ParenthesizedExpression":
      return finalName(target.expression);
    case "Literal":
      return isString(target.value) ? target.value : undefined;
    default:
      return undefined;
  }
}

function importMetaMember(node: Node): boolean {
  if (node.type === "SequenceExpression") {
    const last = node.expressions.at(-1);

    return last ? importMetaMember(last) : false;
  }

  if (node.type === "ChainExpression" || node.type === "ParenthesizedExpression") {
    return importMetaMember(node.expression);
  }

  return (
    node.type === "MemberExpression" &&
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    runtimeCode.importMetaCalls.has(finalName(node) ?? "")
  );
}

export function checkImports(
  file: string,
  source: string,
  diagnostics: CompilerDiagnostic[],
  parsed: ParseResult = parseSync(file, source, { sourceType: "module" }),
) {
  const dependencies: string[] = [];

  const reject = (node: Node) => {
    diagnostics.push(
      diagnostic(
        file,
        source,
        node.start,
        "dynamic_code",
        "Use bundled modules instead of runtime loading or code generation.",
      ),
    );
  };

  syntaxErrors(file, source, parsed, diagnostics);

  const dependency = (node: Node, value: string) => {
    if (runtimeCode.modules.has(value)) {
      reject(node);
    } else if (value.startsWith(".") || isAbsolute(value) || value.startsWith("file:")) {
      dependencies.push(value);
    }
  };

  const dynamic = (node: Node, specifier: Expression | undefined) => {
    if (specifier?.type === "Literal" && isString(specifier.value)) {
      dependency(node, specifier.value);
    } else {
      reject(node);
    }
  };

  // Bun rewrites require() to a binding initialized from import.meta.require.
  const requires = new Set<string>();
  const bunBindings = new Set(["Bun"]);
  new Visitor({
    VariableDeclarator(node) {
      if (node.id.type === "Identifier" && node.init && importMetaMember(node.init)) {
        requires.add(node.id.name);
      }
    },
  }).visit(parsed.program);

  const call = (node: Extract<Node, { type: "CallExpression" | "NewExpression" }>) => {
    const name = finalName(node.callee) ?? "";

    if (importMetaMember(node.callee) || runtimeCode.generatedCalls.has(name)) {
      reject(node);
    } else if (runtimeCode.literalCalls.has(name) || requires.has(name)) {
      const argument = node.arguments[0];
      dynamic(node, argument?.type === "SpreadElement" ? undefined : argument);
    }
  };

  new Visitor({
    ImportDeclaration(node) {
      if (node.importKind !== "type") {
        dependency(node, node.source.value);

        if (node.source.value === runtimeCode.bunModule) {
          for (const specifier of node.specifiers) {
            if (specifier.type !== "ImportSpecifier") {
              bunBindings.add(specifier.local.name);
            } else if (
              specifier.importKind !== "type" &&
              runtimeCode.bunMembers.has(finalName(specifier.imported) ?? "")
            ) {
              reject(specifier);
            }
          }
        }
      }
    },
    ExportNamedDeclaration(node) {
      if (node.source && node.exportKind !== "type") {
        dependency(node, node.source.value);
      }
    },
    ExportAllDeclaration(node) {
      if (node.exportKind !== "type") {
        dependency(node, node.source.value);
      }
    },
    ImportExpression(node) {
      dynamic(node, node.source);
    },
    MemberExpression(node) {
      if (
        bunBindings.has(finalName(node.object) ?? "") &&
        runtimeCode.bunMembers.has(finalName(node) ?? "")
      ) {
        reject(node);
      }
    },
    CallExpression: call,
    NewExpression: call,
  }).visit(parsed.program);

  return dependencies;
}

export function checkModuleImports(
  file: string,
  diagnostics: CompilerDiagnostic[],
  seen = new Set<string>(),
  preloaded?: { source: string; parsed: ParseResult },
): Effect.Effect<void, CompilationError | AuthorDiagnostics> {
  return Effect.gen(function* () {
    if (seen.has(file) || file.endsWith(".json")) {
      return;
    }

    seen.add(file);

    const source =
      preloaded?.source ?? (yield* authorSource("read source", file, () => Bun.file(file).text()));

    for (const specifier of checkImports(file, source, diagnostics, preloaded?.parsed)) {
      yield* checkModuleImports(yield* modulePath(specifier, file), diagnostics, seen);
    }
  });
}
