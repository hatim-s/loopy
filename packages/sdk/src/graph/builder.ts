import {
  bindingIds,
  type ControlNode,
  checkPredicate,
  declaredOutput,
  type Edge,
  formatNodeId,
  type Graph,
  type GraphMeta,
  type GraphRetry,
  graphTypeResolver,
  type InputValidation,
  type Node,
  type NodeId,
  nodeNames,
  type OutSchema,
  type Predicate,
  type RecordSpec,
  refId,
} from "@loopy/core";
import { type AuthorValue, REF, type Ref, Reference, type RefValue, serialize } from "./ref";
import { refuse, validateLabel } from "./validate";

type Frame = {
  owner: NodeId | null;
  token: symbol;
  labels: Set<string>;
  first: NodeId | null;
  tail: Node | null;
  failure?: NodeId;
};

type NodeData<N = Node> = N extends Node ? Omit<N, "id" | "scope" | "label"> : never;

type Control = {
  arms: Record<string, () => AuthorValue>;
  node: (entry: (arm: string) => NodeId) => NodeData<ControlNode>;
};

function frame(owner: NodeId | null): Frame {
  return { owner, token: Symbol(), labels: new Set(), first: null, tail: null };
}

export function retryPolicy(retry?: Partial<GraphRetry>): GraphRetry {
  return { attempts: 3, retryOnExit: false, ...retry };
}

export class GraphBuilder {
  readonly nodes: Node[] = [];
  readonly edges: Edge[] = [];
  private readonly frames: Frame[] = [frame(null)];
  private readonly prefixes: string[] = [];
  private readonly byId = new Map<NodeId, Node>();
  private readonly order = new Map<NodeId, number>();
  private readonly index = {
    bindings: new Map<string, Node>(),
    armTails: new Map<NodeId, NodeId>(),
  };

  constructor(
    readonly name: string,
    readonly input: RecordSpec,
    readonly meta: GraphMeta,
    readonly inputValidation: InputValidation | undefined,
  ) {
    Object.keys(input).forEach(validateLabel);
  }

  private get scope(): Frame {
    return this.frames.at(-1) ?? refuse("invalid_scope", "The builder requires an active scope.");
  }

  expand<T>(label: string, callback: () => T): T {
    const scope = this.scope;
    const labels = scope.labels;
    scope.labels = new Set();
    this.prefixes.push(label);

    try {
      return callback();
    } finally {
      this.prefixes.pop();
      scope.labels = labels;
    }
  }

  private allocate(label: string | null, fallback: string) {
    validateLabel(fallback);
    const scope = this.scope;

    if (label !== null && scope.labels.has(label)) {
      refuse(
        "duplicate_label",
        `Label '${label}' is already used in this scope. Give each step in a scope its own label.`,
      );
    }

    if (label !== null) {
      scope.labels.add(label);
    }

    const nodeId = formatNodeId(this.order.size, this.prefixes, label ?? fallback);
    this.order.set(nodeId, this.order.size);

    return { id: nodeId, label, scope: scope.owner };
  }

  add<T, Fields = never>(data: NodeData, label: string | null = null): Ref<T, Fields> {
    const base = this.allocate(label, data.kind === "command" ? data.key : data.kind);
    const node = { ...base, ...data };
    this.record(node);

    return this.ref(node.id, declaredOutput(node));
  }

  private join(result: Extract<Node, { kind: "join" }>["result"], tails?: readonly NodeId[]) {
    const base = this.allocate(null, "join");
    this.record({ ...base, kind: "join", result }, tails);

    return base.id;
  }

  private record(node: Node, joins?: readonly NodeId[]) {
    nodeNames(node).forEach(validateLabel);
    this.nodes.push(node);
    this.byId.set(node.id, node);
    const scope = this.scope;
    scope.first ??= node.id;

    if (joins?.length) {
      for (const from of joins) {
        this.edges.push({ from, to: node.id, kind: "join" });
      }
    } else if (scope.tail) {
      this.edges.push({ from: scope.tail.id, to: node.id, kind: "next" });
    }

    if (node.kind === "fail") {
      // A later, unreachable statement cannot change the arm's result type.
      scope.failure ??= node.id;
      scope.tail = null;
    } else {
      scope.tail = node;
    }
  }

  ref<T, Fields = never>(id: string, schema: OutSchema | null = null): Ref<T, Fields> {
    return new Reference({ owner: this, scope: this.scope.token, id: refId(id), schema });
  }

  check(ref: RefValue) {
    const metadata = ref[REF];

    if (metadata.owner !== this || !this.frames.some((scope) => scope.token === metadata.scope)) {
      refuse("out_of_scope_ref", "Reference is unavailable in this scope.");
    }
  }

  validatePredicate(predicate: Predicate) {
    const issue = checkPredicate(predicate, graphTypeResolver(this, this.byId, this.index))[0];

    if (issue) {
      refuse(issue.code, issue.message);
    }
  }

  control<T, Fields = never>(
    kind: ControlNode["kind"],
    build: (id: NodeId) => Control,
  ): Ref<T, Fields> {
    const base = this.allocate(null, kind);
    const { arms, node } = build(base.id);
    const callbacks = Object.entries(arms);
    // Arm predicates may refer to the owner's bindings before we know the arm entries.
    const control = { ...base, ...node(() => base.id) };
    this.record(control);

    for (const binding of bindingIds(control)) {
      this.index.bindings.set(binding, control);
    }

    const entries = new Map<string, NodeId>();
    const tails: NodeId[] = [];

    for (const [name, run] of callbacks) {
      const { entry, tail } = this.arm(base.id, run);
      entries.set(name, entry);

      if (!tail) {
        continue;
      }

      // Each map item joins back to the owner, which can succeed with an empty array.
      if (kind === "map") {
        this.edges.push({ from: tail, to: base.id, kind: "join" });
      } else {
        tails.push(tail);
      }
    }

    Object.assign(
      control,
      node((arm) => entries.get(arm) ?? base.id),
    );

    const value = { ref: refId(base.id), path: [] };

    const terminal =
      kind !== "map" && graphTypeResolver(this, this.byId, this.index)(value) === "never";

    this.join(terminal ? { kind: "none" } : { kind: "value", value }, tails);

    return this.ref(base.id);
  }

  private arm(owner: NodeId, callback: () => AuthorValue) {
    const child = frame(owner);
    this.frames.push(child);

    try {
      const result = callback();

      if (child.first === null || child.tail !== null) {
        const terminal = child.tail?.kind === "join" && child.tail.result.kind === "none";
        this.join(terminal ? { kind: "none" } : { kind: "value", value: serialize(result, this) });
      }

      const entry = child.first ?? owner;
      this.index.armTails.set(entry, child.failure ?? child.tail?.id ?? entry);

      return { entry, tail: child.tail?.id };
    } finally {
      this.frames.pop();
    }
  }

  finish(result: AuthorValue): Graph {
    const terminal = this.scope.first !== null && this.scope.tail === null;

    const output = terminal ? null : this.join({ kind: "value", value: serialize(result, this) });

    const entry =
      this.scope.first ?? refuse("missing_entry", "The builder requires an entry node.");

    return {
      meta: this.meta,
      version: 1,
      name: this.name,
      input: this.input,
      inputValidation: this.inputValidation,
      nodes: this.nodes,
      edges: this.edges.sort(
        (a, b) => (this.order.get(a.from) ?? 0) - (this.order.get(b.from) ?? 0),
      ),
      entry,
      outputs: output === null ? null : { ref: refId(output), path: [] },
    };
  }
}
