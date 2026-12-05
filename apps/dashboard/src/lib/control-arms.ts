import type { GraphView } from "@loopy/contract";

type GraphNode = GraphView["nodes"][number];

type ControlArm = {
  target: GraphNode["id"];
  edgeKind: "next" | "yes" | "no" | "case" | "each" | "cleanup" | "rescue";
  edgeLabel: string | null;
  outlineLabel: string;
};

/** Each control node's outgoing arms, paired with their graph edge and outline block labels. */
export function controlArms(node: GraphNode): ControlArm[] {
  switch (node.kind) {
    case "branch": {
      return [
        { target: node.arms.yes, edgeKind: "yes", edgeLabel: "yes", outlineLabel: "yes" },
        { target: node.arms.no, edgeKind: "no", edgeLabel: "no", outlineLabel: "no" },
      ];
    }

    case "switch": {
      return [
        ...Object.entries(node.cases).map(([label, target]) => ({
          target,
          edgeKind: "case" as const,
          edgeLabel: label,
          outlineLabel: label,
        })),
        ...(node.default === null
          ? []
          : [
              {
                target: node.default,
                edgeKind: "case" as const,
                edgeLabel: "default",
                outlineLabel: "default",
              },
            ]),
      ];
    }

    case "map": {
      return [{ target: node.body, edgeKind: "each", edgeLabel: "each", outlineLabel: "" }];
    }

    case "parallel": {
      return Object.entries(node.branches).map(([label, target]) => ({
        target,
        edgeKind: "case" as const,
        edgeLabel: label,
        outlineLabel: label,
      }));
    }

    case "finally": {
      return [
        { target: node.body, edgeKind: "next", edgeLabel: null, outlineLabel: "body" },
        {
          target: node.cleanup,
          edgeKind: "cleanup",
          edgeLabel: "cleanup",
          outlineLabel: "cleanup",
        },
      ];
    }

    case "rescue": {
      return [
        { target: node.body, edgeKind: "next", edgeLabel: null, outlineLabel: "body" },
        { target: node.handler, edgeKind: "rescue", edgeLabel: "rescue", outlineLabel: "handler" },
      ];
    }

    default: {
      return [];
    }
  }
}
