import { type BundledNode, carriesBundle, type Graph, sha256Hex } from "@loopy/core";
import { runnerSource } from "@loopy/runtime/executor/protocol";
import { builtinParser } from "@loopy/sdk/graph-host";
import { Effect } from "effect";
import { AuthorDiagnostics, authorFailure, compilerIO } from "./errors";
import { checkImports } from "./module-imports";
import { moduleFile, sourcePaths, typescriptPaths } from "./source-paths";
import type { Bundle, CompilerDiagnostic } from "./types";

const ENTRY = "loopy-runner:entry.ts";

type ModuleExport = { file: string; exportName: string };

const resolveModule = Effect.fn(function* (node: BundledNode, entry: string) {
  if (node.kind === "code") {
    return { file: moduleFile(entry, node.module.path), exportName: "default" };
  }

  const parser =
    node.parse.module === null
      ? builtinParser(node.key)
      : { file: moduleFile(entry, node.parse.module), exportName: "default" };

  if (!parser) {
    return yield* authorFailure(
      "bundle_failed",
      entry,
      `Command '${node.key}' has no built-in parser. Give its descriptor a parse module.`,
    );
  }

  return parser;
});

const buildModule = Effect.fn(function* (
  { file, exportName }: ModuleExport,
  kind: "code" | "parser",
  plugins: Bun.BunPlugin[],
) {
  const result = yield* compilerIO("bundle module", file, () =>
    Bun.build({
      throw: false,
      entrypoints: [ENTRY],
      files: { [ENTRY]: runnerSource(file, exportName, kind) },
      target: "bun",
      format: "esm",
      minify: true,
      plugins,
    }),
  );

  const output = result.outputs[0];

  if (!result.success || !output) {
    return yield* authorFailure("bundle_failed", file, result.logs.join("\n"));
  }

  const diagnostics: CompilerDiagnostic[] = [];

  for (const emitted of result.outputs) {
    if (emitted.kind === "entry-point" || emitted.kind === "chunk") {
      checkImports(
        file,
        yield* compilerIO("read emitted source", file, () => emitted.text()),
        diagnostics,
      );
    }
  }

  if (diagnostics.length > 0) {
    return yield* new AuthorDiagnostics({
      diagnostics: diagnostics.map((value) => ({
        ...value,
        message: `Emitted bundle: ${value.message}`,
      })),
    });
  }

  const bytes = new Uint8Array(
    yield* compilerIO("read bundle bytes", file, () => output.arrayBuffer()),
  );

  const bundleHash = yield* compilerIO("hash bundle", file, () => sha256Hex(bytes));

  return { bundleHash, bytes };
});

export const bundle = Effect.fn(function* (graph: Graph, entry: string) {
  const bundles: Bundle[] = [];
  const nodes = graph.nodes.slice();
  const plugins = [typescriptPaths, sourcePaths()];
  const built = new Map<string, Omit<Bundle, "nodeId">>();

  for (const [index, node] of graph.nodes.entries()) {
    if (!carriesBundle(node)) {
      continue;
    }

    const module = yield* resolveModule(node, entry);
    const kind = node.kind === "code" ? "code" : "parser";
    const key = JSON.stringify([kind, module.file, module.exportName]);
    const artifact = built.get(key) ?? (yield* buildModule(module, kind, plugins));
    built.set(key, artifact);
    const { bundleHash } = artifact;
    bundles.push({ nodeId: node.id, ...artifact });

    nodes[index] =
      node.kind === "code"
        ? { ...node, module: { ...node.module, bundleHash } }
        : { ...node, parse: { ...node.parse, bundleHash } };
  }

  return { graph: { ...graph, nodes }, bundles };
});
