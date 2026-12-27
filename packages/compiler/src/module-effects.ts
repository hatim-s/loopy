import { Effect } from "effect";
import { type ImportDeclarationSpecifier, type Node, parseSync, type Statement } from "oxc-parser";
import { name } from "./ast";
import { position } from "./diagnostic";
import { type EffectKind, importOrigins, scanEffects, within } from "./effect-scan";
import { authorSource } from "./errors";
import { modulePath } from "./module-imports";
import { JS_TS_EXTENSION } from "./source-paths";

export type ModuleEffect = { kind: EffectKind; file: string; line: number; loop: boolean };

/** One name in a module. "*" asks for all of it and "" only for what runs as it loads. */
type Target = { file: string; name: string; loop: boolean };

/** A top-level statement. One that declares no names runs whenever its module loads. */
type Unit = { names: string[]; effects: ModuleEffect[]; uses: Target[] };

type Inspected = { units: Unit[]; stars: string[] };

function declaredNames(statement: Statement): Pick<Node, "start" | "end">[] {
  switch (statement.type) {
    case "FunctionDeclaration":
    case "ClassDeclaration":
      return statement.id ? [statement.id] : [];
    case "VariableDeclaration":
      return statement.declarations.map((declaration) => declaration.id);
    case "ExportNamedDeclaration":
      return statement.declaration
        ? declaredNames(statement.declaration)
        : statement.specifiers.map((specifier) => specifier.exported);
    case "ExportDefaultDeclaration":
      return statement.declaration.type === "FunctionDeclaration" ||
        statement.declaration.type === "ClassDeclaration"
        ? declaredNames(statement.declaration)
        : [];
    default:
      return [];
  }
}

const isType = (statement: Statement) =>
  statement.type === "TSInterfaceDeclaration" ||
  statement.type === "TSTypeAliasDeclaration" ||
  (statement.type === "ImportDeclaration" && statement.importKind === "type") ||
  (statement.type === "ExportNamedDeclaration" && statement.exportKind === "type");

/** The relative module a statement imports or re-exports from, when it holds code. */
const followed = Effect.fn(function* (statement: Statement, file: string) {
  const specifier = "source" in statement ? statement.source?.value : undefined;

  if (!specifier?.startsWith(".")) {
    return null;
  }

  const path = yield* modulePath(specifier, file);

  return JS_TS_EXTENSION.test(path) ? path : null;
});

function importedName(item: ImportDeclarationSpecifier) {
  switch (item.type) {
    case "ImportSpecifier":
      return name(item.imported) ?? "*";
    case "ImportDefaultSpecifier":
      return "default";
    default:
      return "*";
  }
}

const inspect = Effect.fn(function* (file: string) {
  const source = yield* authorSource("read source", file, () => Bun.file(file).text());
  const { program } = parseSync(file, source, { sourceType: "module", preserveParens: false });
  const bindings = importOrigins(program);
  const imports = new Map<string, Pick<Target, "file" | "name">>();
  const units: Unit[] = [];
  const stars: string[] = [];

  const declare = (statement: Statement): Unit => {
    const { effects, references } = scanEffects(program, statement, bindings);

    const names = declaredNames(statement).flatMap((span) =>
      references.flatMap((reference) => (within(span, reference.start) ? [reference.name] : [])),
    );

    const uses = new Map(references.map((use) => [`${use.name}\0${use.loop}`, use]));

    return {
      names: statement.type === "ExportDefaultDeclaration" ? ["default", ...names] : names,
      effects: effects.map(({ kind, start, loop }) => ({
        kind,
        file,
        line: position(source, start).line,
        loop,
      })),
      uses: [...uses.values()].map((use) => ({
        ...(imports.get(use.name) ?? { file, name: use.name }),
        loop: use.loop,
      })),
    };
  };

  for (const statement of program.body.filter((value) => !isType(value))) {
    const dependency = yield* followed(statement, file);

    if (statement.type === "ImportDeclaration" && dependency) {
      units.push({ names: [], effects: [], uses: [{ file: dependency, name: "", loop: false }] });

      for (const item of statement.specifiers) {
        imports.set(item.local.name, { file: dependency, name: importedName(item) });
      }
    } else if (statement.type === "ExportAllDeclaration" && dependency) {
      stars.push(dependency);
    } else if (statement.type === "ExportNamedDeclaration" && dependency) {
      units.push({
        ...declare(statement),
        uses: statement.specifiers.map(({ local }) => ({
          file: dependency,
          name: name(local) ?? "*",
          loop: false,
        })),
      });
    } else if (statement.type !== "ImportDeclaration") {
      units.push(declare(statement));
    }
  }

  return { units, stars } satisfies Inspected;
});

/**
 * Effects the default export of a code module can reach through its own and relative modules.
 * It follows names, so a step that imports one helper is not charged for the others beside it.
 * Effects inside packages stay invisible, which makes the list a lower bound.
 */
export const moduleEffects = Effect.fn(function* (entry: string) {
  const modules = new Map<string, Inspected>();
  const reached = new Map<Unit, boolean>();
  const seen = new Set<string>();
  const queue: Target[] = [{ file: entry, name: "default", loop: false }];

  // The loop also visits the targets it adds.
  for (const { file, name: wanted, loop } of queue) {
    const key = `${file}\0${wanted}\0${loop}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    const module = modules.get(file) ?? (yield* inspect(file));
    modules.set(file, module);
    queue.push(...module.stars.map((star) => ({ file: star, name: wanted, loop })));

    for (const unit of module.units) {
      const loads = unit.names.length === 0;

      if (loads || wanted === "*" || unit.names.includes(wanted)) {
        // A module loads once, so a loop that uses it does not repeat its loading code.
        const repeated = loop && !loads;
        reached.set(unit, repeated || (reached.get(unit) ?? false));
        queue.push(...unit.uses.map((use) => ({ ...use, loop: use.loop || repeated })));
      }
    }
  }

  return [...reached].flatMap(([unit, repeated]) =>
    unit.effects.map((effect) => ({ ...effect, loop: effect.loop || repeated })),
  );
});
