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
  DEFAULT_TIME_ZONE,
  edgeSchema,
  type Graph,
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

const { options, flagSpec, variants, flags } = commandNodeSchema.fields;

const oldParse = Schema.NullOr(
  Schema.Union([
    struct({
      module: Schema.NullOr(Schema.String),
      bundleHash: Schema.NullOr(Schema.String),
    }),
    struct({
      module: Schema.optional(Schema.NullOr(Schema.String)),
      bundleHash: Schema.NullOr(Schema.String),
      input: flags.schema,
    }),
  ]),
);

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
  parse: oldParse,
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

// Historical v2 schedules omitted tz and fired in UTC. Keep tz optional until hash verification.
const oldSchedule = struct({
  cron: Schema.String,
  tz: Schema.optional(Schema.String),
});

const oldMeta = struct({
  ...graphMetaSchema.fields,
  schedule: Schema.NullOr(oldSchedule),
});

const legacyGraphSchema = struct({
  ...graphSchema.fields,
  meta: oldMeta,
  nodes: Schema.Array(oldNode),
  edges: Schema.Array(oldEdge),
  warnings: Schema.optional(Schema.Array(Schema.Never)),
});

const { slug, revision, bundles, source, savedAt } = savedLoopySchema.fields;

const legacyV2RegistrationSchema = struct({
  version: Schema.Literal(2),
  slug,
  revision,
  bundles,
  source,
  savedAt,
  graph: legacyGraphSchema,
  ...oldMeta.fields,
  input: graphSchema.fields.input,
});

const legacyV3RegistrationSchema = struct({
  version: Schema.Literal(3),
  slug,
  revision,
  bundles,
  source,
  savedAt,
  graph: legacyGraphSchema,
});

const legacyRegistrationSchema = Schema.Union([
  legacyV2RegistrationSchema,
  legacyV3RegistrationSchema,
]);

export const decodeLegacyRegistration = decodeBoundary(legacyRegistrationSchema);

export const decodeLegacyV3Registration = Schema.decodeUnknownResult(
  legacyV3RegistrationSchema,
  boundaryOptions,
);

type LegacyGraph = typeof legacyGraphSchema.Type;

function legacyBundleHashes(raw: LegacyGraph): string[] {
  const hashes: string[] = [];

  for (const node of raw.nodes) {
    if (node.kind === "code") {
      if (node.module.bundleHash === null) {
        throw new Error(`Node '${node.id}' has no compiled bundle. Save the loopy again.`);
      }

      hashes.push(node.module.bundleHash);
    } else if (node.kind === "command" && node.parse !== null) {
      if (node.parse.bundleHash === null) {
        throw new Error(`Node '${node.id}' has no compiled bundle. Save the loopy again.`);
      }

      hashes.push(node.parse.bundleHash);
    }
  }

  return hashes;
}

async function verifyOriginalGraphHash(raw: LegacyGraph, expected: string): Promise<void> {
  // Verify the original serialized graph before normalizing schedule defaults, command fields, or edges.
  const text = canonicalJson(raw);
  const encoder = new TextEncoder();
  const hashes = legacyBundleHashes(raw);

  // Older compilers used both digest forms. Bundle hashes are present in the graph in either form.
  const suffixed = await sha256Hex(encoder.encode(text + hashes.join("")));

  if (suffixed !== expected && (await sha256Hex(encoder.encode(text))) !== expected) {
    throw new Error("The graph does not match its pinned revision.");
  }
}

function rejectLegacyParsers(raw: LegacyGraph, source?: string): void {
  const legacyParsers = raw.nodes
    .filter((node) => node.kind === "command" && node.parse !== null && "input" in node.parse)
    .map((node) => node.id);

  if (legacyParsers.length > 0) {
    const target = source ? `'${source}'` : "source";

    throw new Error(
      `Command parser node(s) ${legacyParsers.join(", ")} use the removed parse.input bundle ABI (run(input.result, input.input)), which is incompatible with the current parser runtime (run(result)). Recompile and save ${target} with loopy save.`,
    );
  }
}

function upgradeMeta(meta: LegacyGraph["meta"]): Graph["meta"] {
  if (meta.schedule === null) {
    return { ...meta, schedule: null };
  }

  return {
    ...meta,
    schedule: { cron: meta.schedule.cron, tz: meta.schedule.tz ?? DEFAULT_TIME_ZONE },
  };
}

function upgradeNode(node: typeof oldNode.Type): Graph["nodes"][number] {
  if (node.kind !== "code" && node.kind !== "command") {
    return node;
  }

  const { attempts, retryOnExit } = node.retry;
  const retry = { attempts, retryOnExit };

  if (node.kind === "code") {
    return { ...node, retry };
  }

  if (node.parse !== null && "input" in node.parse) {
    throw new Error(
      `Command parser node '${node.id}' uses the removed parse.input bundle ABI. Recompile and save from source with loopy save.`,
    );
  }

  return {
    ...node,
    retry,
    parse: node.parse,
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

async function upgradeGraph(raw: LegacyGraph, expected: string, source?: string): Promise<Graph> {
  await verifyOriginalGraphHash(raw, expected);
  rejectLegacyParsers(raw, source);

  const { version, name, input, inputValidation, entry, outputs } = raw;
  const nodes = raw.nodes.map(upgradeNode);

  return {
    meta: upgradeMeta(raw.meta),
    version,
    name,
    input,
    entry,
    outputs,
    ...(inputValidation === undefined ? undefined : { inputValidation }),
    nodes,
    edges: sequenceEdges(raw.edges, nodes),
  };
}

export async function upgradeRegistration(raw: ReturnType<typeof decodeLegacyRegistration>) {
  const { graph: original, slug, revision, bundles, source, savedAt } = raw;
  const graph = await upgradeGraph(original, revision, source);

  if (raw.version === 2) {
    const { description, schedule, mode, scope, secrets, input } = raw;

    if (
      canonicalJson({ description, schedule, mode, scope, secrets }) !==
        canonicalJson(original.meta) ||
      canonicalJson(input) !== canonicalJson(original.input)
    ) {
      throw new Error("The legacy registration disagrees with the metadata or input in its graph.");
    }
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

  if (Result.isSuccess(current)) {
    await verifyOriginalGraphHash(current.success, expected);

    return current.success;
  }

  return upgradeGraph(legacyGraph(contents), expected);
}
