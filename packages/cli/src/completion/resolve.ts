import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { requestIfRunning } from "../client";
import type { Command } from "../command";
import type { Context } from "../context";
import { analyzeCompletion, type CompletionQuery } from "./analyze";
import { inputValueCandidates, runFlagCandidates, slugCandidates } from "./candidates";
import type { CompletionCandidate, CompletionShell } from "./scripts";

const resolveTarget = Effect.fn(function* (
  context: Pick<Context, "home" | "cwd">,
  override: { readonly home: string | undefined; readonly cwd: string | undefined },
) {
  const home = override.home ? resolve(context.cwd, override.home) : context.home;

  if (!override.cwd) {
    return { home, cwd: context.cwd };
  }

  const candidate = resolve(context.cwd, override.cwd);

  const cwd = yield* Effect.tryPromise(() => realpath(candidate)).pipe(
    Effect.catch(() => Effect.succeed(candidate)),
  );

  return { home, cwd };
});

const fetchLoopies = (context: Pick<Context, "home" | "cwd">) =>
  requestIfRunning(context, routes.loopies, { query: { workspace: context.cwd } }).pipe(
    Effect.catch(() => Effect.succeed(null)),
  );

const fetchGraph = (context: Pick<Context, "home" | "cwd">, slug: string) =>
  requestIfRunning(context, routes.graph, {
    params: { slug },
    query: { workspace: context.cwd },
  }).pipe(Effect.catch(() => Effect.succeed(null)));

const executeQuery = Effect.fn(function* (
  context: Pick<Context, "home" | "cwd">,
  query: CompletionQuery,
): Effect.fn.Return<readonly CompletionCandidate[]> {
  if (query.kind === "static") {
    return query.candidates;
  }

  const target = yield* resolveTarget(context, query);

  switch (query.kind) {
    case "slugs": {
      const loopies = yield* fetchLoopies(target);

      return loopies ? slugCandidates(loopies, query.prefix) : [];
    }

    case "run-flags": {
      const response = yield* fetchGraph(target, query.slug);

      return runFlagCandidates({
        command: query.command,
        inputSpec: response?.graph.input,
        prefix: query.prefix,
        afterSeparator: query.afterSeparator,
        usedOptions: query.usedOptions,
        usedInputs: query.usedInputs,
      });
    }

    case "input-value": {
      const response = yield* fetchGraph(target, query.slug);

      return inputValueCandidates({
        inputSpec: response?.graph.input,
        inputName: query.inputName,
        prefix: query.prefix,
        style: query.style,
        optionPrefix: query.optionPrefix,
      });
    }
  }
});

export const resolveCompletion = (
  commands: readonly Command[],
  context: Pick<Context, "home" | "cwd">,
  shell: CompletionShell,
  cword: number,
  words: readonly string[],
) => executeQuery(context, analyzeCompletion(commands, shell, cword, words));
