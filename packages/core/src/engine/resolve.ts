import type { ExecutionKey } from "../graph/key";
import { isRef, projectValue } from "../graph/ref";
import { INPUT_REF, type Ref, type Value } from "../graph/values";
import type { Json } from "../json";
import { isRecord } from "../validation";
import type { RunScope } from "./node-run";

export type ResolutionContext = {
  scope: ExecutionKey["scope"];
  bindings: ReadonlyMap<string, Json>;
  runs: RunScope;
};

export function reference(value: Ref, context: ResolutionContext): Json | undefined {
  if (value.ref === INPUT_REF) {
    return projectValue(context.runs.state.input, value.path);
  }

  if (context.bindings.has(value.ref)) {
    return projectValue(context.bindings.get(value.ref), value.path);
  }

  for (let runs: RunScope | undefined = context.runs; runs; runs = runs.parent) {
    const run = runs.get(value.ref);

    if (run?.status === "succeeded") {
      return projectValue(run.output, value.path);
    }
  }

  return undefined;
}

export function resolve(value: Value, context: ResolutionContext): Json {
  if (Array.isArray(value)) {
    return value.map((item) => resolve(item, context));
  }

  if (!isRecord(value)) {
    return value;
  }

  if (isRef(value)) {
    const output = reference(value, context);

    if (output === undefined) {
      throw new Error(
        `Reference '${[value.ref, ...value.path].join(".")}' has no completed output.`,
      );
    }

    return output;
  }

  return resolveValues(value, context);
}

export function resolveValues(
  values: Record<string, Value>,
  context: ResolutionContext,
): Record<string, Json> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, resolve(value, context)]),
  );
}
