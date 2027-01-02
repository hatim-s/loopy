import {
  controlArms,
  type GraphRevisionView,
  type GraphView,
  nodeIdParts,
  type SourceArtifact,
} from "@loopy/contract";
import { formatRecordSpec } from "./format";
import type { GraphNode } from "./graph";
import { predicateText, refText, valueText } from "./graph-text";
import type { SourceFile, SourceRange } from "./view-models";

type Outline = { content: string; ranges: SourceRange[] };

const OUTLINE_FILE = "outline";

const INDENT = "  ";

function name(node: GraphNode): string {
  return node.label ?? nodeIdParts(node.id).local.replace(/\W+/g, "_");
}

function record(values: Record<string, Parameters<typeof valueText>[0]>): string {
  return Object.keys(values).length === 0 ? "" : valueText(values);
}

function line(node: GraphNode): string {
  switch (node.kind) {
    case "code": {
      return `const ${name(node)} = code("${node.module.name}", ${record(node.in) || "{}"})`;
    }

    case "command": {
      const argv = node.argv.map(valueText).join(", ");

      return node.key === "sh.exec"
        ? `const ${name(node)} = sh.exec([${argv}])`
        : `const ${name(node)} = ${node.key}(${record(node.flags)})`;
    }

    case "branch": {
      return `branch(${predicateText(node.predicate)}, {`;
    }

    case "switch": {
      return `switch_(${refText(node.on)}, {`;
    }

    case "map": {
      return `map(${refText(node.over)}, { concurrency: ${node.concurrency}, onError: "${node.onError}" }, (item) => {`;
    }

    case "parallel": {
      return "parallel({";
    }

    case "finally": {
      return "finally_({";
    }

    case "rescue": {
      return "rescue({";
    }

    case "wait": {
      return `const ${name(node)} = wait(${node.timeout === null ? "" : `{ timeout: "${node.timeout}" }`})`;
    }

    case "sleep": {
      return `sleep("${node.duration}")`;
    }

    case "fail": {
      return `fail(${valueText(node.message)})`;
    }

    case "format": {
      return `const ${name(node)} = format(${JSON.stringify(node.template)})`;
    }

    case "log": {
      return `log(${valueText(node.message)}${node.data === null ? "" : `, ${valueText(node.data)}`})`;
    }

    case "join": {
      return node.result.kind === "none" ? "return" : `return ${valueText(node.result.value)}`;
    }

    default: {
      return `const ${name(node)} = ${node.kind}()`;
    }
  }
}

class Printer {
  readonly lines: string[] = [];
  readonly ranges: SourceRange[] = [];
  private readonly printed = new Set<string>();
  private readonly byId: Map<string, GraphNode>;
  private readonly merges = new Set<string>();
  private readonly next = new Map<string, string>();
  // A control node has no next edge; its arms leave through join edges to the node that follows.
  private readonly after = new Map<string, string>();

  constructor(graph: GraphView) {
    this.byId = new Map(graph.nodes.map((node) => [String(node.id), node]));

    for (const edge of graph.edges) {
      if (edge.kind === "next") {
        this.next.set(edge.from, edge.to);
        continue;
      }

      this.merges.add(edge.to);
      const scope = this.byId.get(edge.from)?.scope;

      if (scope && edge.to !== scope) {
        this.after.set(scope, edge.to);
      }
    }
  }

  sequence(start: string, depth: number) {
    let id: string | undefined = start;

    while (id !== undefined && !this.printed.has(id)) {
      const node = this.byId.get(id);

      if (!node) {
        return;
      }

      this.printed.add(id);

      if (node.kind !== "join" || !this.merges.has(id)) {
        this.node(node, depth);
      }

      id = this.next.get(id) ?? this.after.get(id);
    }
  }

  private node(node: GraphNode, depth: number) {
    const first = this.lines.length + 1;
    const pad = INDENT.repeat(depth);
    const opened = controlArms(node);
    this.lines.push(`${pad}${line(node)}`);

    for (const [label, target] of opened) {
      this.arm(node.kind === "map" ? "" : label, target, depth);
    }

    if (opened.length > 0) {
      this.lines.push(`${pad}})`);
    }

    this.ranges.push({
      nodeId: node.id,
      fileId: OUTLINE_FILE,
      startLine: first,
      endLine: this.lines.length,
    });
  }

  // A labelled arm opens its own block; a map's single body sits directly inside the call.
  private arm(label: string, target: string, depth: number) {
    const pad = INDENT.repeat(depth + 1);

    if (label === "") {
      this.sequence(target, depth + 1);

      return;
    }

    this.lines.push(`${pad}${label}: () => {`);
    this.sequence(target, depth + 2);
    this.lines.push(`${pad}},`);
  }
}

function inputText(input: GraphView["input"]): string {
  return input === "schema" ? "schema" : formatRecordSpec(input);
}

/**
 * Prints the compiled graph as a builder-style listing. It is not the author's source: names,
 * order and arguments come from the graph, so every range is exact for this listing. Joins that
 * only merge arms back together are left out; a scope's own return stays.
 */
export function printOutline(graph: GraphView): Outline {
  const printer = new Printer(graph);
  printer.lines.push(
    `loopy(${JSON.stringify(graph.name)}, { input: ${inputText(graph.input)} }, () => {`,
  );
  printer.sequence(graph.entry, 1);
  printer.lines.push("})");

  return { content: printer.lines.join("\n"), ranges: printer.ranges };
}

const UNAVAILABLE = {
  not_captured: "Source was not captured when this revision was saved.",
  too_large: "Source for this revision was over the capture limit.",
  redacted: "Source for this revision held a stored secret value, so it was not kept.",
} satisfies Record<Extract<SourceArtifact, { status: "unavailable" }>["reason"], string>;

type Listing = {
  files: SourceFile[];
  ranges: SourceRange[];
  /** Null for the author's source; otherwise why the listing is an outline. */
  outline: string | null;
};

/** A saved definition can change between HTTP reads. Never pair ranges with another revision. */
export function sourceListing(
  { graph, revision }: GraphRevisionView,
  source?: SourceArtifact,
  error?: Error,
): Listing | null {
  if (!source && !error) {
    return null;
  }

  if (source?.status === "available" && source.revision === revision) {
    return { files: source.files, ranges: source.ranges, outline: null };
  }

  const outline = printOutline(graph);

  const reason =
    source?.status === "available"
      ? "The saved definition changed. Reload to see the latest source."
      : source
        ? UNAVAILABLE[source.reason]
        : `The daemon did not return source: ${error?.message}`;

  return {
    files: [{ id: OUTLINE_FILE, path: "Compiled graph", content: outline.content }],
    ranges: outline.ranges,
    outline: reason,
  };
}
