import { basename, dirname } from "node:path";
import type { PutLoopyBody, SourceArtifact } from "@loopy/contract";
import { carriesBundle, type Graph, graphBundles, graphRevision, sha256Hex } from "@loopy/core";
import { loopy } from "@loopy/sdk";

const STAND_IN_BUNDLE = new TextEncoder().encode("export default () => null;\n");

const standInHash = sha256Hex(STAND_IN_BUNDLE);

type Options = Partial<
  Graph["meta"] & Pick<Graph, "input"> & Pick<PutLoopyBody["source"], "workspace">
>;

export function compiledBody(
  name: string,
  path: string,
  { input = {}, workspace = dirname(path), ...meta }: Options = {},
): Promise<PutLoopyBody> {
  const graph = loopy(name, { input: {}, run: () => null });
  graph.input = input;
  graph.meta = { ...graph.meta, ...meta };

  return builtBody(graph, { path, workspace });
}

/**
 * The save body for a graph built in-process. Each code node and parser gets the same stand-in
 * bundle a save would otherwise compile, so the body passes artifact validation. Given source
 * text, the body also pins it, without node ranges.
 */
export async function builtBody(
  graph: Graph,
  source: PutLoopyBody["source"],
  content?: string,
): Promise<PutLoopyBody> {
  withBundles(graph, await standInHash);
  const bundles = graphBundles(graph);
  const { revision } = await graphRevision(graph, bundles);

  return {
    graph,
    revision,
    bundles: bundles.map((bundle) => ({ ...bundle, bytes: STAND_IN_BUNDLE.slice() })),
    replace: false,
    source,
    ...(content !== undefined && {
      sourceArtifact: {
        version: 1,
        status: "available",
        revision,
        files: [{ id: "file-0", path: basename(source.path), content }],
        ranges: [],
      } satisfies SourceArtifact,
    }),
  };
}

/** Gives every code node and parser a bundle hash, as a save would after bundling. */
export function withBundles(graph: Graph, hash = "a".repeat(64)): Graph {
  for (const node of graph.nodes.filter(carriesBundle)) {
    if (node.kind === "code") {
      node.module.bundleHash = hash;
    } else {
      node.parse.bundleHash = hash;
    }
  }

  return graph;
}
