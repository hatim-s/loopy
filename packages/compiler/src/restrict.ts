import { MAX_SOURCE_BYTES, MAX_SOURCE_FILES } from "@loopy/contract";
import { graphEntry } from "@loopy/sdk/graph-host";
import { Effect } from "effect";
import { parseSync, type Statement } from "oxc-parser";
import { type Context, name, type Scope } from "./ast";
import { moduleDiagnostics } from "./diagnostic";
import { AuthorDiagnostics, authorFailure, authorSource, type CompilationError } from "./errors";
import { checkCodeModule } from "./module";
import { type CheckedModules, modulePath } from "./module-imports";
import { applyTextEdits, graphModulePath, importsMacro } from "./source-paths";
import { inspectStatements } from "./statements";
import { type AuthorModule, type CompilerDiagnostic, SDK_SPECIFIER } from "./types";

type Inspection = {
  modules: AuthorModule[];
  seenCodeModules: CheckedModules;
  diagnostics: CompilerDiagnostic[];
  // A null scope is still on the import stack.
  scopes: Map<string, Scope | null>;
  entry: string;
  sourceBytes: number;
};

function importBindings(
  context: Context,
  statement: Extract<Statement, { type: "ImportDeclaration" }>,
  imported: Scope | "sdk",
) {
  for (const item of statement.specifiers) {
    if (item.type === "ImportSpecifier" && item.importKind === "type") {
      continue;
    }

    if (item.type !== "ImportSpecifier") {
      context.refuse(
        item,
        "module_import",
        `Use named SDK and author imports, such as import { loopy, code } from "${SDK_SPECIFIER}".`,
      );
      continue;
    }

    const original = name(item.imported) ?? "";
    const binding = imported === "sdk" ? "sdk" : (imported.get(original) ?? "function");

    // Aliases would hide literal positions and callback roles from this pass.
    if (binding === "sdk" && item.local.name !== original) {
      context.refuse(
        item,
        "sdk_alias",
        `Import '${original}' under its original name instead of '${item.local.name}'.`,
      );
    }

    context.scope.set(item.local.name, binding);
  }
}

const inspectImports = Effect.fn(function* (
  context: Context,
  statements: Statement[],
  state: Inspection,
) {
  const { file } = context;
  const edits = [];

  for (const statement of statements) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }

    // Bun expands a macro while it bundles the evaluator, before the sandbox starts, so an
    // import is refused here even when no evaluated code calls it.
    if (importsMacro(statement)) {
      context.refuse(
        statement,
        "module_import",
        'Builder modules cannot import with { type: "macro" }, which would run code during loopy save. Import the module normally.',
      );
      continue;
    }

    if (statement.importKind === "type") {
      continue;
    }

    // Pin imports to the inspected files. A new sibling or retargeted symlink must
    // not change which module Bun evaluates after inspection.
    const { start, end, value: specifier } = statement.source;

    if (specifier === SDK_SPECIFIER) {
      edits.push({ start, end, text: JSON.stringify(graphEntry()) });
      importBindings(context, statement, "sdk");
      continue;
    }

    if (!specifier.startsWith(".")) {
      context.refuse(
        statement,
        "module_import",
        `Builder modules cannot import '${specifier}'. Import from "${SDK_SPECIFIER}" or a relative author module, use the fs built-ins for files, or import the package inside a code() module.`,
      );
      continue;
    }

    const dependency = yield* modulePath(specifier, file);
    const scope = state.scopes.get(dependency);

    if (scope === null) {
      context.refuse(
        statement,
        "cyclic_import",
        `Builder import '${specifier}' forms a cycle. Move the shared values into a module that neither file imports.`,
      );
      continue;
    }

    edits.push({ start, end, text: JSON.stringify(dependency) });
    importBindings(context, statement, scope ?? (yield* inspectModule(dependency, state)));
  }

  return edits;
});

function inspectModule(
  file: string,
  state: Inspection,
): Effect.Effect<Scope, CompilationError | AuthorDiagnostics> {
  return Effect.gen(function* () {
    const { modules, diagnostics, scopes } = state;
    const input = Bun.file(file);

    if (scopes.size >= MAX_SOURCE_FILES) {
      return yield* authorFailure(
        "source_error",
        file,
        `Builder source must fit within ${MAX_SOURCE_FILES} files.`,
      );
    }

    const source = yield* authorSource("read author source", file, () =>
      input.slice(0, MAX_SOURCE_BYTES - state.sourceBytes + 1).text(),
    );

    state.sourceBytes += Buffer.byteLength(source);

    if (state.sourceBytes > MAX_SOURCE_BYTES) {
      return yield* authorFailure(
        "source_error",
        file,
        `Builder source must fit within ${MAX_SOURCE_BYTES / 1024} KiB.`,
      );
    }

    const parsed = parseSync(file, source, { sourceType: "module", preserveParens: false });
    const refuse = moduleDiagnostics(file, source, parsed, diagnostics);
    const scope: Scope = new Map();
    const context: Context = { file, source, scope, refuse, modules: [], sourceCalls: [] };
    scopes.set(file, null);
    const edits = yield* inspectImports(context, parsed.program.body, state);

    inspectStatements(context, parsed.program.body, file === state.entry);

    for (const { start, end, path } of context.modules) {
      yield* checkCodeModule(path, diagnostics, state.seenCodeModules);
      edits.push({ start, end, text: JSON.stringify(graphModulePath(state.entry, path)) });
    }

    const evaluated = applyTextEdits(source, edits);
    modules.push({ file, source, evaluated, sourceCalls: context.sourceCalls });
    scopes.set(file, scope);

    return scope;
  });
}

export const restrict = Effect.fn(function* (file: string) {
  const modules: AuthorModule[] = [];
  const diagnostics: CompilerDiagnostic[] = [];
  yield* inspectModule(file, {
    modules,
    seenCodeModules: new Map(),
    diagnostics,
    scopes: new Map(),
    entry: file,
    sourceBytes: 0,
  });

  if (diagnostics.length > 0) {
    return yield* new AuthorDiagnostics({ diagnostics });
  }

  return modules;
});
