import { basename, dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type ParserOptions, parseSync, Visitor } from "oxc-parser";
import { position } from "./diagnostic";

type Lang = NonNullable<ParserOptions["lang"]>;

export const JS_TS_EXTENSION = /\.[cm]?[jt]sx?$/;

export type TextEdit = { start: number; end: number; text: string };

export function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), source);
}

// Bun's js loader accepts JSX, so js parses as jsx.
const DIALECTS = new Map<Bun.Loader, Lang>([
  ["js", "jsx"],
  ["jsx", "jsx"],
  ["ts", "ts"],
  ["tsx", "tsx"],
]);

export function sourceLoader(path: string): "js" | "jsx" | "ts" | "tsx" {
  if (path.endsWith(".tsx")) {
    return "tsx";
  }

  if (path.endsWith(".jsx")) {
    return "jsx";
  }

  if (/\.[cm]?js$/.test(path)) {
    return "js";
  }

  return "ts";
}

function metaValues(path: string) {
  return new Map([
    ["url", pathToFileURL(path).href],
    ["path", path],
    ["filename", path],
    ["file", basename(path)],
    ["dir", dirname(path)],
    ["dirname", dirname(path)],
  ]);
}

type Program = ReturnType<typeof parseSync>["program"];

type AttributeName = { type: "Identifier"; name: string } | { type: "Literal"; value: unknown };

const attributeName = (key: AttributeName) => (key.type === "Identifier" ? key.name : key.value);

type ModuleDeclaration = Extract<
  Program["body"][number],
  { type: "ImportDeclaration" | "ExportNamedDeclaration" | "ExportAllDeclaration" }
>;

// Bun runs a module imported with { type: "macro" } inside the bundling process, outside any
// sandbox. Bun refuses macros from node_modules, so only author files need this check.
export function importsMacro(declaration: ModuleDeclaration) {
  return declaration.attributes.some(
    (attribute) => attributeName(attribute.key) === "type" && attribute.value.value === "macro",
  );
}

function macroDeclaration(program: Program) {
  return program.body.find(
    (node) =>
      (node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      importsMacro(node),
  );
}

function prepareModule(path: string, lang: Lang, source: string) {
  const values = metaValues(path);
  const author = !path.split(sep).includes("node_modules");

  const { program, errors } = parseSync(path, source, {
    lang,
    sourceType: "module",
    // Without this, (import.meta).url wraps the MetaProperty in a ParenthesizedExpression.
    preserveParens: false,
  });

  if (errors.length > 0) {
    // An author file must parse here, or a macro import could pass unchecked. Bun reports
    // dependency syntax errors itself, at their real position.
    if (author) {
      throw new Error(`Cannot parse ${path}. ${errors[0]?.message ?? "Fix its syntax."}`);
    }

    return source;
  }

  const macro = author ? macroDeclaration(program) : undefined;

  if (macro !== undefined) {
    const { line, column } = position(source, macro.start);

    throw new Error(
      `${path}:${line}:${column} imports with { type: "macro" }, which would run code during loopy save. Import the module normally.`,
    );
  }

  const edits: TextEdit[] = [];

  new Visitor({
    MemberExpression(node) {
      if (
        node.object.type !== "MetaProperty" ||
        node.object.meta.name !== "import" ||
        node.computed ||
        node.property.type !== "Identifier"
      ) {
        return;
      }

      const value = values.get(node.property.name);

      if (value !== undefined) {
        edits.push({ start: node.start, end: node.end, text: JSON.stringify(value) });
      }
    },
  }).visit(program);

  return applyTextEdits(source, edits);
}

// A saved bundle runs from <home>/bundles, so each module's import.meta must keep
// naming the file it was written in. Loopies locate sibling scripts with it. Only the
// parsed `import.meta.<key>` expressions are spliced; every other byte, the loader and
// Bun's own TypeScript handling stay as they were.
//
// Not rewritten: destructuring, computed access such as import.meta["url"], and a
// module imported with { type: "text" } that mentions import.meta, because Bun does
// not tell plugins about import attributes.
export const sourcePaths: Bun.BunPlugin = {
  name: "loopy-source-paths",
  setup(build) {
    build.onLoad({ filter: JS_TS_EXTENSION }, async ({ path, loader }) => {
      const lang = DIALECTS.get(loader);

      if (lang === undefined) {
        return undefined;
      }

      const source = await Bun.file(path).text();

      // Keywords cannot be escaped, so a file without these words has no import.meta and no
      // import attributes. "import" rather than "import.meta": a comment may sit between tokens.
      if (!source.includes("import") && !source.includes("export")) {
        return undefined;
      }

      return { contents: prepareModule(path, lang, source), loader };
    });
  },
};

// Graphs name code and parser modules relative to the entry's directory, so moving a
// checkout keeps its revisions. The bundler resolves them back against the same root.
export function graphModulePath(entry: string, file: string) {
  return relative(dirname(entry), file);
}

export function moduleFile(entry: string, path: string) {
  return resolve(dirname(entry), path);
}

/** Author TypeScript may import a sibling `.ts` module by its emitted `.js` name. */
export function typescriptSibling(path: string) {
  return path.replace(/\.js$/, ".ts");
}

export const typescriptPaths: Bun.BunPlugin = {
  name: "typescript-source-paths",
  setup(build) {
    build.onResolve({ filter: /^(?:\.|\/).*\.js$/ }, async ({ path, importer }) => {
      const javascript = resolve(dirname(importer), path);

      if (await Bun.file(javascript).exists()) {
        return undefined;
      }

      const typescript = typescriptSibling(javascript);

      return (await Bun.file(typescript).exists()) ? { path: typescript } : undefined;
    });
  },
};
