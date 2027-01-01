import { type Expression, type Program, type Span, type Statement, Visitor } from "oxc-parser";
import { name, unwrap } from "./ast";
import { positions } from "./diagnostic";

type EffectKind = "network" | "write" | "process" | "wait";

export type ModuleEffect = { kind: EffectKind; file: string; line: number; loop: boolean };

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

// A single range needs no index. For many ranges, avoid scanning each one for every reference.
export function inRanges(statement: Statement, ranges: Span[]) {
  const [first] = ranges;

  if (ranges.length < 2) {
    return (offset: number) => first !== undefined && first.start <= offset && offset < first.end;
  }

  const flags = new Uint8Array(statement.end - statement.start);

  for (const { start, end } of ranges) {
    flags.fill(1, start - statement.start, end - statement.start);
  }

  return (offset: number) => flags[offset - statement.start] === 1;
}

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
function importOrigins(program: Program) {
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

/** Compile one visitor for all top-level statements, retaining the imports of this module. */
export function effectScanner(program: Program, file: string, source: string) {
  const bindings = importOrigins(program);
  const locate = positions(source);
  const effects: { kind: EffectKind; start: number }[] = [];
  const references: { name: string; start: number }[] = [];
  const keys = new Set<number>();
  const loops: Span[] = [];
  const promises: Span[] = [];

  const record = (callee: Expression, start: number) => {
    const kind = EFFECTS.get(origin(callee, bindings) ?? "");

    if (kind !== undefined) {
      effects.push({ kind, start });
    }
  };

  const loop = (span: Span) => loops.push(span);
  const loopBody = ({ body }: { body: Statement }) => loop(body);

  const visitor = new Visitor({
    Identifier(node) {
      if (!keys.has(node.start)) {
        references.push({ name: node.name, start: node.start });
      }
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

      // A bare timeout is usually an abort timer. Only a promise-wrapped one sleeps.
      if (
        callee.type === "Identifier" &&
        callee.name === "setTimeout" &&
        !bindings.has("setTimeout") &&
        promises.length > 0
      ) {
        effects.push({ kind: "wait", start: node.start });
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
    "NewExpression:exit"(node) {
      if (promises.at(-1) === node) {
        promises.pop();
      }
    },
    ForStatement: loopBody,
    ForInStatement: loopBody,
    ForOfStatement: loopBody,
    WhileStatement: loop,
    DoWhileStatement: loop,
  });

  return (statement: Statement) => {
    effects.length = 0;
    references.length = 0;
    loops.length = 0;
    keys.clear();
    visitor.visit({ ...program, body: [statement] });
    const repeated = inRanges(statement, loops);

    return {
      effects: effects
        .sort((a, b) => a.start - b.start)
        .map(({ kind, start }) => ({
          kind,
          file,
          line: locate(start).line,
          loop: repeated(start),
        })),
      references: references.map((reference) => ({
        ...reference,
        loop: repeated(reference.start),
      })),
    };
  };
}
