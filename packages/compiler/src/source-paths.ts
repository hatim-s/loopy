import { basename, dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type ParserOptions, parseSync, type Statement, Visitor } from "oxc-parser";
import { name } from "./ast";
import { positions } from "./diagnostic";

type Lang = NonNullable<ParserOptions["lang"]>;

export const JS_TS_EXTENSION = /\.[cm]?[jt]sx?$/;

type TextEdit = { start: number; end: number; text: string };

export function applyTextEdits(source: string, edits: TextEdit[]): string {
  let cursor = 0;
  let result = "";

  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    result += source.slice(cursor, start) + text;
    cursor = end;
  }

  return result + source.slice(cursor);
}

// Bun's js loader accepts JSX, so js parses as jsx.
const DIALECTS = new Map<Bun.Loader, Lang>([
  ["js", "jsx"],
  ["jsx", "jsx"],
  ["ts", "ts"],
  ["tsx", "tsx"],
]);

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

// Bun runs macros in the bundler, outside the sandbox. It refuses them in node_modules.
export function importsMacro(statement: Statement) {
  return (
    (statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportAllDeclaration") &&
    statement.attributes.some(
      (attribute) => name(attribute.key) === "type" && attribute.value.value === "macro",
    )
  );
}

function prepareModule(path: string, lang: Lang, source: string) {
  const author = !path.split(sep).includes("node_modules");

  const parsed = parseSync(path, source, {
    lang,
    sourceType: "module",
    // Without this, (import.meta).url wraps the MetaProperty in a ParenthesizedExpression.
    preserveParens: false,
  });

  if (parsed.errors.length > 0) {
    // An author file must parse here, or a macro import could pass unchecked. Bun reports
    // dependency syntax errors itself, at their real position.
    if (author) {
      throw new Error(`Cannot parse ${path}. ${parsed.errors[0]?.message ?? "Fix its syntax."}`);
    }

    return source;
  }

  const macro = author ? parsed.program.body.find(importsMacro) : undefined;

  if (macro !== undefined) {
    const { line, column } = positions(source)(macro.start);

    throw new Error(
      `${path}:${line}:${column} imports with { type: "macro" }, which would run code during loopy save. Import the module normally.`,
    );
  }

  if (parsed.module.importMetas.length === 0) {
    return source;
  }

  const values = metaValues(path);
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
  }).visit(parsed.program);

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
export function sourcePaths(): Bun.BunPlugin {
  // A compile may bundle several runners that import the same helper.
  const prepared = new Map<string, string>();

  return {
    name: "loopy-source-paths",
    setup(build) {
      build.onLoad({ filter: JS_TS_EXTENSION }, async ({ path, loader }) => {
        const lang = DIALECTS.get(loader);

        // The virtual runner reads its own import.meta.url when the bundle starts.
        if (lang === undefined || build.config.files?.[path] !== undefined) {
          return undefined;
        }

        const key = `${lang}:${path}`;
        let contents = prepared.get(key);

        if (contents === undefined) {
          const source = await Bun.file(path).text();
          // Keywords cannot be escaped. A comment can separate import and .meta.
          contents =
            source.includes("import") || source.includes("export")
              ? prepareModule(path, lang, source)
              : source;
          prepared.set(key, contents);
        }

        return { contents, loader };
      });
    },
  };
}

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
