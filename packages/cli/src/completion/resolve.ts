import { routes } from "@loopy/contract";
import { Effect } from "effect";
import { requestIfRunning } from "../client";
import type { Command } from "../command";
import { type Context, resolveContext } from "../context";
import { analyzeCompletion, type CompletionQuery } from "./analyze";
import { inputValueCandidates, runFlagCandidates, slugCandidates } from "./candidates";
import type { CompletionCandidate, CompletionShell } from "./scripts";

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

  const target =
    query.home === undefined && query.cwd === undefined
      ? context
      : yield* resolveContext(
          {
            home: query.home ?? context.home,
            cwd: query.cwd ?? context.cwd,
          },
          "allow-missing",
        ).pipe(Effect.catch(() => Effect.succeed(undefined)));

  if (query.kind === "slugs") {
    const loopies = target ? yield* fetchLoopies(target) : null;

    return loopies ? slugCandidates(loopies, query.prefix) : [];
  }

  const response = target ? yield* fetchGraph(target, query.slug) : null;

  return query.kind === "run-flags"
    ? runFlagCandidates({ ...query, inputSpec: response?.graph.input })
    : inputValueCandidates({ ...query, inputSpec: response?.graph.input });
});

export const resolveCompletion = (
  commands: readonly Command[],
  context: Pick<Context, "home" | "cwd">,
  shell: CompletionShell,
  cword: number,
  words: readonly string[],
) => executeQuery(context, analyzeCompletion(commands, shell, cword, words));
