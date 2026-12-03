import {
  boundaryOptions,
  decodeBoundary,
  decodeJson,
  graphSchema,
  savedLoopySchema,
} from "@loopy/contract";
import {
  arms,
  canonicalJson,
  codeNodeSchema,
  commandNodeSchema,
  edgeSchema,
  type Graph,
  graphBundles,
  graphMetaSchema,
  labelSchema,
  nodeIdSchema,
  nodeSchema,
  sha256Hex,
  struct,
} from "@loopy/core";
import { Result, Schema } from "effect";

const oldRetry = struct({
  ...codeNodeSchema.fields.retry.schema.fields,
  backoff: Schema.optional(Schema.Literal("exponential")),
});

const { options, flagSpec, variants } = commandNodeSchema.fields;

const oldCommand = struct({
  ...commandNodeSchema.fields,
  retry: oldRetry,
  flagSpec: Schema.optional(flagSpec.schema),
  variants: Schema.optional(variants.schema),
  options: struct({
    ...options.schema.fields,
    timeout: Schema.optional(options.schema.fields.timeout.schema),
    maxOutputBytes: Schema.optional(options.schema.fields.maxOutputBytes.schema),
  }),
});

const oldCode = struct({ ...codeNodeSchema.fields, retry: oldRetry });

const oldNode = Schema.Union([oldCode, oldCommand, nodeSchema]);

const oldEdge = Schema.Union([
  edgeSchema,
  struct({
    from: nodeIdSchema,
    to: nodeIdSchema,
    kind: Schema.Literals(["yes", "no", "each", "cleanup", "rescue"]),
  }),
  struct({
    from: nodeIdSchema,
    to: nodeIdSchema,
    kind: Schema.Literal("case"),
    label: labelSchema,
  }),
]);

const legacyGraphSchema = struct({
  ...graphSchema.fields,
  nodes: Schema.Array(oldNode),
  edges: Schema.Array(oldEdge),
  warnings: Schema.optional(Schema.Array(Schema.Never)),
});

const { slug, revision, bundles, source, savedAt } = savedLoopySchema.fields;

export const decodeLegacyRegistration = decodeBoundary(
  struct({
    version: Schema.Literal(2),
    slug,
    revision,
    bundles,
    source,
    savedAt,
    graph: legacyGraphSchema,
    ...graphMetaSchema.fields,
    input: graphSchema.fields.input,
  }),
);

type LegacyGraph = typeof legacyGraphSchema.Type;

function upgradeNode(node: typeof oldNode.Type): Graph["nodes"][number] {
  if (node.kind !== "code" && node.kind !== "command") {
    return node;
  }

  const { attempts, retryOnExit } = node.retry;
  const retry = { attempts, retryOnExit };

  if (node.kind === "code") {
    return { ...node, retry };
  }

  return {
    ...node,
    retry,
    flagSpec: node.flagSpec ?? null,
    variants: node.variants ?? {},
    options: {
      ...node.options,
      timeout: node.options.timeout ?? null,
      maxOutputBytes: node.options.maxOutputBytes ?? null,
    },
  };
}

function sequenceEdges(edges: LegacyGraph["edges"], nodes: Graph["nodes"]) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const sequence: Graph["edges"] = [];

  for (const edge of edges) {
    const owner = byId.get(edge.from);

    if (edge.kind === "next" || edge.kind === "join") {
      // Old finally and rescue builders described their body entry as a next edge.
      const bodyEntry =
        edge.kind === "next" &&
        (owner?.kind === "finally" || owner?.kind === "rescue") &&
        owner.body === edge.to;

      if (!bodyEntry) {
        sequence.push({ from: edge.from, to: edge.to, kind: edge.kind });
      }

      continue;
    }

    const name = "label" in edge ? edge.label : edge.kind === "rescue" ? "handler" : edge.kind;

    if (!owner || !arms(owner).some(([arm, entry]) => name === arm && edge.to === entry)) {
      throw new Error("A legacy control edge disagrees with the graph node that owns it.");
    }
  }

  return sequence;
}

async function upgradeGraph(raw: LegacyGraph, expected: string): Promise<Graph> {
  const { meta, version, name, input, inputValidation, entry, outputs } = raw;
  const nodes = raw.nodes.map(upgradeNode);

  const graph: Graph = {
    meta,
    version,
    name,
    input,
    entry,
    outputs,
    ...(inputValidation === undefined ? undefined : { inputValidation }),
    nodes,
    edges: sequenceEdges(raw.edges, nodes),
  };

  const text = canonicalJson(raw);
  const encoder = new TextEncoder();
  const hashes = graphBundles(graph).map(({ bundleHash }) => bundleHash);

  // Older compilers used both digest forms. Bundle hashes are present in the graph in either form.
  const suffixed = await sha256Hex(encoder.encode(text + hashes.join("")));

  if (suffixed !== expected && (await sha256Hex(encoder.encode(text))) !== expected) {
    throw new Error("The legacy graph does not match its pinned revision.");
  }

  return graph;
}

export async function upgradeRegistration(raw: ReturnType<typeof decodeLegacyRegistration>) {
  const { graph: original, slug, revision, bundles, source, savedAt, input } = raw;
  const { description, schedule, mode, scope, secrets } = raw;
  const graph = await upgradeGraph(original, revision);

  if (
    canonicalJson({ description, schedule, mode, scope, secrets }) !== canonicalJson(graph.meta) ||
    canonicalJson(input) !== canonicalJson(graph.input)
  ) {
    throw new Error("The legacy registration disagrees with the metadata or input in its graph.");
  }

  return { original, slug, revision, bundles, source, savedAt, graph };
}

const currentGraph = Schema.decodeUnknownResult(
  Schema.fromJsonString(graphSchema),
  boundaryOptions,
);

const legacyGraph = decodeJson(legacyGraphSchema);

export async function readHistoricalGraph(contents: string, expected: string): Promise<Graph> {
  const current = currentGraph(contents);

  return Result.isSuccess(current)
    ? current.success
    : upgradeGraph(legacyGraph(contents), expected);
}
