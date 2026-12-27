import { type Expression, type Node, type ParseResult, type Statement, Visitor } from "oxc-parser";
import { name, unwrap } from "./ast";

export type EffectKind = "network" | "write" | "process" | "wait";

type Span = Pick<Node, "start" | "end">;

const calls = (kind: EffectKind, owner: string, names: readonly string[]) =>
  names.map((value): [string, EffectKind] => [`${owner}.${value}`, kind]);

// mkdir and rename are left out: they prepare or finish one durable write, so a step that
// writes a temporary file and renames it is already the right size.
const FILE_WRITES = ["writeFile", "appendFile", "copyFile", "cp", "rm", "unlink"];

/** Effects by the module and export that own them. */
const EFFECTS = new Map<string, EffectKind>([
  ["fetch", "network"],
  ...calls("network", "http", ["request", "get"]),
  ...calls("network", "https", ["request", "get"]),
  ...calls("write", "fs", FILE_WRITES),
  ...calls(
    "write",
    "fs",
    FILE_WRITES.map((value) => `${value}Sync`),
  ),
  ...calls("write", "fs.promises", FILE_WRITES),
  ...calls("write", "fs/promises", FILE_WRITES),
  ...calls("write", "bun", ["write"]),
  ...calls("process", "bun", ["spawn", "spawnSync", "$"]),
  ...calls("process", "child_process", ["spawn", "exec", "execFile"]),
  ...calls("process", "child_process", ["spawnSync", "execSync", "execFileSync"]),
  ...calls("wait", "bun", ["sleep", "sleepSync"]),
  ...calls("wait", "timers/promises", ["setTimeout"]),
]);

const ITERATORS = new Set(["map", "forEach", "flatMap"]);

export const within = (span: Span, offset: number) => span.start <= offset && offset < span.end;

/** The module and export an expression names, such as `fs.writeFile`. */
function origin(node: Expression, bindings: Map<string, string>): string | undefined {
  const target = unwrap(node);

  if (target.type === "Identifier") {
    return bindings.get(target.name);
  }

  if (target.type !== "MemberExpression" || target.computed) {
    return undefined;
  }

  const owner = origin(target.object, bindings);

  return owner && `${owner}.${name(target.property)}`;
}

/** Local names by import rather than by spelling, so `regex.exec` is not a command. */
export function importOrigins(program: ParseResult["program"]) {
  const bindings = new Map([
    ["fetch", "fetch"],
    ["Bun", "bun"],
  ]);

  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }

    const module = statement.source.value.replace(/^node:/, "");

    for (const item of statement.specifiers) {
      bindings.set(
        item.local.name,
        item.type === "ImportSpecifier" ? `${module}.${name(item.imported)}` : module,
      );
    }
  }

  return bindings;
}

/** Effects and identifier references in one top-level statement, marked when a loop repeats them. */
export function scanEffects(
  program: ParseResult["program"],
  statement: Statement,
  bindings: Map<string, string>,
) {
  const effects: { kind: EffectKind; start: number }[] = [];
  const references: { name: string; start: number }[] = [];
  const keys = new Set<number>();
  const timers: number[] = [];
  const promises: Span[] = [];
  const loops: Span[] = [];

  const record = (callee: Expression, start: number) => {
    const kind = EFFECTS.get(origin(callee, bindings) ?? "");

    if (kind !== undefined) {
      effects.push({ kind, start });
    }
  };

  new Visitor({
    Identifier(node) {
      references.push({ name: node.name, start: node.start });
    },
    MemberExpression(node) {
      if (!node.computed) {
        keys.add(node.property.start);
      }
    },
    Property(node) {
      if (!node.computed && !node.shorthand) {
        keys.add(node.key.start);
      }
    },
    TSPropertySignature(node) {
      keys.add(node.key.start);
    },
    CallExpression(node) {
      const callee = unwrap(node.callee);
      record(callee, node.start);

      if (callee.type === "Identifier" && callee.name === "setTimeout") {
        timers.push(node.start);
      }

      if (callee.type === "MemberExpression" && ITERATORS.has(name(callee.property) ?? "")) {
        loops.push(...node.arguments);
      }
    },
    TaggedTemplateExpression(node) {
      record(node.tag, node.start);
    },
    NewExpression(node) {
      if (name(node.callee) === "Promise") {
        promises.push(node);
      }
    },
    ForStatement(node) {
      loops.push(node.body);
    },
    ForInStatement(node) {
      loops.push(node.body);
    },
    ForOfStatement(node) {
      loops.push(node.body);
    },
    WhileStatement(node) {
      loops.push(node);
    },
    DoWhileStatement(node) {
      loops.push(node);
    },
  }).visit({ ...program, body: [statement] });

  // Only a timer wrapped in a promise is a sleep. A bare one is usually an abort timeout.
  for (const start of bindings.has("setTimeout") ? [] : timers) {
    if (promises.some((span) => within(span, start))) {
      effects.push({ kind: "wait", start });
    }
  }

  // One flag per character keeps a large generated module from comparing every name to every loop.
  const looped = new Uint8Array(statement.end - statement.start);

  for (const { start, end } of loops) {
    looped.fill(1, start - statement.start, end - statement.start);
  }

  const repeated = (start: number) => looped[start - statement.start] === 1;

  return {
    effects: effects
      .sort((a, b) => a.start - b.start)
      .map((effect) => ({ ...effect, loop: repeated(effect.start) })),
    references: references.flatMap((reference) =>
      keys.has(reference.start) ? [] : [{ ...reference, loop: repeated(reference.start) }],
    ),
  };
}
