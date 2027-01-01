import { nodeDetailEvent, type routes, serverEvent } from "@loopy/contract";
import { Effect, type Schema } from "effect";
import { required, type ServiceContext } from "./context";
import { requireDefinition } from "./definition";
import type { RunViews } from "./run-views";

type Query<K extends keyof typeof routes> = Schema.Schema.Type<(typeof routes)[K]["query"]>;

export function makeRunQueries(context: ServiceContext, runViews: RunViews) {
  const { store, requireRun, requireRunReference } = context;

  const runPayload = Effect.fn("queries.runPayload")(function* (id: string) {
    const run = yield* requireRun(id);

    return run.status === "succeeded"
      ? { input: run.input, output: run.output }
      : { input: run.input };
  });

  const event = Effect.fn("queries.event")(function* (sequence: number) {
    const event = yield* required(store.eventDetail(sequence));

    if (event.entity === "node") {
      return nodeDetailEvent(event);
    }

    return serverEvent(
      event,
      yield* runViews.resolve(event.entity === "run" ? [event.record] : []),
    );
  });

  const runSource = Effect.fn("queries.runSource")(function* (id: string) {
    const run = yield* requireRunReference(id);

    return yield* (yield* context.registry()).revisionSource(run.slug, run.revision);
  });

  const loopySource = Effect.fn("queries.loopySource")(function* (slug: string) {
    const registry = yield* context.registry();
    const saved = yield* requireDefinition(registry, slug);

    return yield* registry.revisionSource(slug, saved.revision);
  });

  const logs = Effect.fn("queries.logs")(function* (
    id: string,
    { after = 0, limit, order }: Query<"logs">,
  ) {
    yield* requireRunReference(id);

    if (order !== "desc") {
      return yield* store.getLogs(id, after, limit);
    }

    if (store.recentLogs) {
      return yield* store.recentLogs(id, after, limit);
    }

    // Older readers expose newest-first summaries and ascending full records.
    const { items } = yield* store.logPage({ runId: id, limit });
    const first = items.at(-1);

    if (!first) {
      return [];
    }

    const rows = yield* store.getLogs(id, Math.max(after, first.seq - 1), limit);

    return [...rows].reverse();
  });

  return {
    runGraph: context.runGraph,
    runPayload,
    runOutput: (id: string) => required(context.runOutput(id), id),
    logs,
    overview: (query: Query<"overview">) => store.overview(query),
    executions: (id: string, query: Query<"executions">) =>
      Effect.andThen(requireRunReference(id), store.nodePage(id, query)),
    scopes: (id: string, query: Query<"scopes">) =>
      Effect.andThen(requireRunReference(id), store.scopeCounts(id, query.parentScope)),
    scopeItems: (id: string, query: Query<"scopeItems">) =>
      Effect.andThen(requireRunReference(id), store.scopeItems(id, query)),
    execution: (id: string, query: Query<"execution">) =>
      Effect.andThen(
        requireRunReference(id),
        required(store.execution(id, query.key, query.attemptsAfter)),
      ),
    globalLogs: (query: Query<"globalLogs">) => store.logPage(query),
    log: (id: number) => required(store.logDetail(id)),
    eventHistory: (query: Query<"eventHistory">) => store.eventPage(query),
    event,
    runSource,
    loopySource,
  };
}
