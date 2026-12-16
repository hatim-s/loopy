import type { GraphModel } from "./graph";
import { isSettled, type NodeRunStatus } from "./status";

/**
 * The nodes to frame first when the whole graph is too big to read at once: where the run is
 * now, else where it failed, else the entry, so a reader lands on what matters. A control node
 * stays in flight while anything in its scope runs, so the work inside it wins.
 */
export function focusNodes(model: GraphModel, entry: string): string[] {
  const ran = (test: (status: NodeRunStatus) => boolean) =>
    model.nodes.filter((node) => node.state.kind === "ran" && test(node.state.status));

  const active = ran((status) => !isSettled(status));
  const inner = active.filter((node) => node.role !== "control");
  const failed = ran((status) => status === "failed");
  const [first] = [inner, active, failed].filter((nodes) => nodes.length > 0);

  return first === undefined ? [entry] : first.map((node) => node.id);
}
