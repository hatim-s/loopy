import { canonicalJson } from "./canonical-json";
import type { ExecutionSpec } from "./executor";
import type { Graph, Node } from "./graph";
import { utf8Bytes } from "./json";

type CodeNode = Extract<Node, { kind: "code" }>;

type CommandNode = Extract<Node, { kind: "command" }>;

export type BundledNode = CodeNode | (CommandNode & { parse: NonNullable<CommandNode["parse"]> });

export function carriesBundle(node: Node): node is BundledNode {
  return node.kind === "code" || (node.kind === "command" && node.parse !== null);
}

/** Only a compiled graph carries bundle hashes; an authored one still has null placeholders. */
export function bundleHash(node: BundledNode): string {
  const hash = node.kind === "code" ? node.module.bundleHash : node.parse.bundleHash;

  if (hash === null) {
    throw new Error(`Node '${node.id}' has no compiled bundle. Save the loopy again.`);
  }

  return hash;
}

export function graphBundles(graph: Pick<Graph, "nodes">) {
  return graph.nodes
    .filter(carriesBundle)
    .map((node) => ({ nodeId: node.id, bundleHash: bundleHash(node) }));
}

export function specBundleHash(spec: ExecutionSpec) {
  return spec.kind === "code" ? spec.bundleHash : spec.parse?.bundleHash;
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function graphRevision(graph: Graph, bundles = graphBundles(graph)) {
  const graphJson = canonicalJson(graph);
  const hashes = bundles.map(({ bundleHash }) => bundleHash).join("");

  return sha256Hex(utf8Bytes(graphJson + hashes)).then((revision) => ({ revision, graphJson }));
}

export function revision(graph: Graph): Promise<string> {
  return graphRevision(graph).then((result) => result.revision);
}
