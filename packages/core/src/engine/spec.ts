import { durationMs } from "../duration";
import { DEFAULT_MAX_OUTPUT_BYTES, DEFAULT_TIMEOUT_MS, type ExecutionSpec } from "../executor";
import type { Node } from "../graph/nodes";
import type { Value } from "../graph/values";
import type { Json } from "../json";
import { bundleHash, carriesBundle } from "../revision";
import { isStringArray } from "../validation";
import { type ResolutionContext, resolve, resolveValues } from "./resolve";

type CommandNode = Extract<Node, { kind: "command" }>;

// An executor may mutate its input, and two inputs can share one object in an older snapshot.
// Give it the independent values it would read back from storage.
function detachedValues(
  values: Record<string, Value>,
  context: ResolutionContext,
): Record<string, Json> {
  return JSON.parse(JSON.stringify(resolveValues(values, context)));
}

function commandArgv(node: CommandNode, context: ResolutionContext) {
  const [program, ...operands] = node.argv.flatMap((value) => {
    const argument = resolve(value, context);

    if (Array.isArray(argument)) {
      if (!isStringArray(argument)) {
        throw new Error("Command argument arrays must contain only strings.");
      }

      return argument;
    }

    return [String(argument)];
  });

  if (program === undefined) {
    throw new Error("Command argv is empty. Supply a program to run.");
  }

  return [program, ...operands] satisfies [string, ...string[]];
}

export function executionSpec(
  node: Extract<Node, { kind: "code" | "command" }>,
  context: ResolutionContext,
): ExecutionSpec {
  if (node.kind === "code") {
    return {
      kind: "code",
      bundleHash: bundleHash(node),
      input: detachedValues(node.in, context),
      timeoutMs: node.timeout === null ? DEFAULT_TIMEOUT_MS : durationMs(node.timeout),
    };
  }

  const { options } = node;

  return {
    kind: "command",
    key: node.key,
    argv: commandArgv(node, context),
    flags: detachedValues(node.flags, context),
    flagSpec: node.flagSpec,
    variants: node.variants,
    cwd: options.cwd === null ? null : String(resolve(options.cwd, context)),
    env: Object.fromEntries(
      Object.entries(options.env).map(([key, value]) => [key, String(resolve(value, context))]),
    ),
    stdin: options.stdin === null ? null : String(resolve(options.stdin, context)),
    timeoutMs: options.timeout === null ? DEFAULT_TIMEOUT_MS : durationMs(options.timeout),
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    okExitCodes: [...node.okExitCodes],
    parse: carriesBundle(node)
      ? { bundleHash: bundleHash(node), timeoutMs: DEFAULT_TIMEOUT_MS }
      : null,
  };
}
