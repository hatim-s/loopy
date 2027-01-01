import { basename } from "node:path";
import { type Graph, isString } from "@loopy/core";
import { Effect } from "effect";
import type { ModuleEffect } from "./effect-scan";
import { type Inspected, moduleEffects } from "./module-effects";
import { graphModulePath, moduleFile } from "./source-paths";

/** Advice about work Loopy cannot retry or show on its own. It never fails a compile. */
export type StepNotice =
  | { kind: "bundled_effects"; steps: string[]; effects: ModuleEffect[] }
  | { kind: "script_step"; step: string; script: string };

type Step = Extract<Graph["nodes"][number], { kind: "code" | "command" }>;

type Command = Extract<Step, { kind: "command" }>;

const SCRIPT = /\.(?:[cm]?[jt]sx?|py|rb|sh|bash|zsh)$/;

const RUNNERS = new Set([
  "bash",
  "bun",
  "bunx",
  "deno",
  "node",
  "npx",
  "python",
  "python3",
  "ruby",
  "sh",
  "ts-node",
  "tsx",
  "uv",
  "zsh",
]);

/** The script file a command hands its work to, when the author wrote it as a literal. */
function scriptOf(step: Command) {
  const [program, ...operands] = step.argv;

  if (!isString(program) || SCRIPT.test(program)) {
    return isString(program) ? program : undefined;
  }

  if (!RUNNERS.has(basename(program))) {
    return undefined;
  }

  const script = operands.find(
    (value) =>
      !isString(value) ||
      !(value === "run" || value.startsWith("-") || RUNNERS.has(basename(value))),
  );

  return isString(script) && SCRIPT.test(script) ? script : undefined;
}

const stepName = (step: Step) => step.label ?? step.id;

export const stepNotices = Effect.fn(function* (graph: Graph, entry: string) {
  const inspected = new Map<string, Inspected>();
  const modules = new Map<string, Step[]>();
  const notices: StepNotice[] = [];
  let command: Command | undefined;
  let actions = 0;

  for (const step of graph.nodes) {
    if (step.kind === "command") {
      command = step;
      actions++;
    } else if (step.kind === "code") {
      const file = moduleFile(entry, step.module.path);
      const users = modules.get(file) ?? [];
      users.push(step);
      modules.set(file, users);
    }
  }

  for (const [file, users] of modules) {
    const effects = yield* moduleEffects(file, inspected);

    if (effects.length > 0) {
      actions += users.length;
    }

    if (effects.length > 1 || effects.some((effect) => effect.loop)) {
      notices.push({
        kind: "bundled_effects",
        steps: users.map(stepName),
        effects: effects.map((effect) => ({
          ...effect,
          file: graphModulePath(entry, effect.file),
        })),
      });
    }
  }

  // Several steps that call one script with different arguments are already split. A script is
  // the whole loopy when no other step acts, even if pure code steps prepare or read its data.
  const script = actions === 1 && command && scriptOf(command);

  if (command && script) {
    notices.push({ kind: "script_step", step: stepName(command), script });
  }

  return notices;
});
