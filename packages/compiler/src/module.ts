import { Effect } from "effect";
import { type ParseResult, parseSync } from "oxc-parser";
import { fileDiagnostic } from "./diagnostic";
import { authorSource } from "./errors";
import { type CheckedModules, checkModuleImports } from "./module-imports";
import type { CompilerDiagnostic } from "./types";

const FUNCTIONS = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"];

function exportsFunction({ program }: ParseResult) {
  const exported = program.body.find((node) => node.type === "ExportDefaultDeclaration");

  if (!exported) {
    return false;
  }

  const declaration = exported.declaration;

  if (declaration.type !== "Identifier") {
    return FUNCTIONS.includes(declaration.type);
  }

  const fn = program.body.find(
    (node) => node.type === "FunctionDeclaration" && node.id?.name === declaration.name,
  );

  if (fn) {
    return true;
  }

  const named = program.body
    .flatMap((node) => (node.type === "VariableDeclaration" ? node.declarations : []))
    .find(({ id }) => id.type === "Identifier" && id.name === declaration.name);

  return named?.init ? FUNCTIONS.includes(named.init.type) : false;
}

export const checkCodeModule = Effect.fn(function* (
  path: string,
  diagnostics: CompilerDiagnostic[],
  seen: CheckedModules,
) {
  if (seen.get(path) === "entry") {
    return;
  }

  const source = yield* authorSource("read code module", path, () => Bun.file(path).text());
  const parsed = parseSync(path, source, { sourceType: "module" });
  yield* checkModuleImports(path, diagnostics, seen, { source, parsed });

  if (parsed.errors.length === 0 && !exportsFunction(parsed)) {
    diagnostics.push(
      fileDiagnostic(path, "module_default", "Code modules must default-export one function."),
    );
  } else {
    seen.set(path, "entry");
  }
});
