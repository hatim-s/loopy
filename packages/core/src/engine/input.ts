import type { ExecutionSpec } from "../executor";
import type { NodeRun } from "../graph/node-run";
import { MAX_PREVIEW_BYTES, outputBytes } from "../json";

export function captureInput(spec: Extract<ExecutionSpec, { kind: "code" }>): NodeRun["inputView"] {
  const bytes = outputBytes(spec.input);

  return bytes > MAX_PREVIEW_BYTES
    ? { state: "truncated", bytes }
    : { state: "available", value: structuredClone(spec.input) };
}
