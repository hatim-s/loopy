import { Effect } from "effect";
import { type ImportDeclarationSpecifier, parseSync, type Span, type Statement } from "oxc-parser";
import { name } from "./ast";
import { effectScanner, inRanges, type ModuleEffect } from "./effect-scan";
import { authorSource } from "./errors";
import { modulePath } from "./module-imports";
import { JS_TS_EXTENSION } from "./source-paths";

/** One name in a module. "*" asks for all of it and "" only for what runs as it loads. */
type Target = { file: string; name: string; loop: boolean };

/** A top-level statement. One that declares no names runs whenever its module loads. */
type Unit = { names: string[]; effects: ModuleEffect[]; uses: Target[] };

export type Inspected = { units: Unit[]; named: Map<string, Unit[]>; stars: string[] };

function declaredNames(statement: Statement): Span[] {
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

function indexDeclarations(units: Unit[]) {
  const named = new Map<string, Unit[]>();

  for (const unit of units) {
    for (const name of unit.names) {
      const group = named.get(name) ?? [];
      group.push(unit);
      named.set(name, group);
    }
  }

  return named;
}

const inspect = Effect.fn(function* (file: string) {
  const source = yield* authorSource("read source", file, () => Bun.file(file).text());
  const { program } = parseSync(file, source, { sourceType: "module", preserveParens: false });
  const scan = effectScanner(program, file, source);
  const imports = new Map<string, Pick<Target, "file" | "name">>();
  const units: Unit[] = [];
  const stars: string[] = [];

  const declare = (statement: Statement): Unit => {
    const { effects, references } = scan(statement);
    const declared = inRanges(statement, declaredNames(statement));

    const names = references
      .filter((reference) => declared(reference.start))
      .map((reference) => reference.name);

    const uses = new Map(references.map((use) => [`${use.name}\0${use.loop}`, use]));

    return {
      names: statement.type === "ExportDefaultDeclaration" ? ["default", ...names] : names,
      effects,
      uses: [...uses.values()].map((use) => ({
        ...(imports.get(use.name) ?? { file, name: use.name }),
        loop: use.loop,
      })),
    };
  };

  for (const statement of program.body.filter((value) => !isType(value))) {
    const specifier = "source" in statement ? statement.source?.value : undefined;
    const path = specifier?.startsWith(".") ? yield* modulePath(specifier, file) : null;
    const dependency = path && JS_TS_EXTENSION.test(path) ? path : null;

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

  return { units, named: indexDeclarations(units), stars } satisfies Inspected;
});

/**
 * Effects the default export of a code module can reach through its own and relative modules.
 * It follows names, so a step that imports one helper is not charged for the others beside it.
 * Effects inside packages stay invisible, which makes the list a lower bound.
 */
export const moduleEffects = Effect.fn(function* (entry: string, modules: Map<string, Inspected>) {
  const reached = new Map<Unit, boolean>();
  const loaded = new Set<Inspected>();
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

    // The first visit must interleave load-time effects with the requested declarations.
    const units =
      loaded.has(module) && wanted !== "*" ? (module.named.get(wanted) ?? []) : module.units;

    loaded.add(module);

    for (const unit of units) {
      const loads = unit.names.length === 0;

      // A module loads once. Follow an already reached declaration again only if a
      // loop now repeats it, so its helpers inherit that loop too.
      const repeated = loop && !loads;
      const prior = reached.get(unit);

      if (prior !== undefined && (prior || !repeated)) {
        continue;
      }

      if (loads || wanted === "*" || unit.names.includes(wanted)) {
        reached.set(unit, repeated);
        queue.push(...unit.uses.map((use) => ({ ...use, loop: use.loop || repeated })));
      }
    }
  }

  return [...reached].flatMap(([unit, repeated]) =>
    unit.effects.map((effect) => ({ ...effect, loop: effect.loop || repeated })),
  );
});
