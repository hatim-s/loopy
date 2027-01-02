import { basename } from "node:path";
import { type SourceArtifact, sourceArtifactOrUnavailable } from "@loopy/contract";
import type { Graph } from "@loopy/core";
import { positions } from "./diagnostic";
import type { AuthorModule } from "./types";

// A repeated subgraph can create many nodes from one call. Two calls can also share a label.
function uniqueLabels<T extends { kind: string; label: string | null }>(items: T[]) {
  const unique = new Map<string, T | null>();

  for (const item of items) {
    if (item.label !== null) {
      const key = `${item.kind}:${item.label}`;
      unique.set(key, unique.has(key) ? null : item);
    }
  }

  return unique;
}

function locateCalls({ source, sourceCalls }: AuthorModule, index: number) {
  const locate = positions(source);

  return sourceCalls.map(({ kind, label, start, end }) => ({
    kind,
    label,
    fileId: `file-${index}`,
    startLine: locate(start).line,
    endLine: locate(end - 1).line,
  }));
}

export function captureSource(
  graph: Graph,
  revision: string,
  modules: AuthorModule[],
): SourceArtifact {
  const calls = uniqueLabels(modules.flatMap(locateCalls));
  const ranges = [];

  for (const [key, node] of uniqueLabels(graph.nodes)) {
    const call = calls.get(key);

    if (node && call) {
      const { fileId, startLine, endLine } = call;
      ranges.push({ nodeId: node.id, fileId, startLine, endLine });
    }
  }

  return sourceArtifactOrUnavailable({
    version: 1,
    status: "available",
    revision,
    files: modules.map((module, index) => ({
      id: `file-${index}`,
      path: basename(module.file),
      content: module.source,
    })),
    ranges,
  });
}
