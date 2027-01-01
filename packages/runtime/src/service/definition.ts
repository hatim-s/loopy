import { graphView, type PutLoopyBody } from "@loopy/contract";
import type { SecretError } from "@loopy/core";
import { Effect } from "effect";
import { ServiceError } from "./error";
import type { ArtifactRegistry, ServiceOptions } from "./registry";

export const requireDefinition = Effect.fn("definition.requireDefinition")(function* (
  registry: Pick<ArtifactRegistry, "get">,
  slug: string,
) {
  const saved = yield* registry.get(slug);

  if (saved === null) {
    return yield* Effect.fail(
      new ServiceError("not_found", `No saved loopy '${slug}'. Use loopy save <file.ts> first.`),
    );
  }

  return saved;
});

export function secretFailure(
  error: SecretError,
): Effect.Effect<never, SecretError | ServiceError> {
  if (error.reason === "invalid") {
    return Effect.fail(new ServiceError("bad_request", error.message || undefined));
  }

  if (error.reason === "conflict") {
    return Effect.fail(new ServiceError("conflict", error.message || undefined));
  }

  if (error.reason === "unavailable") {
    return Effect.fail(new ServiceError("internal", error.message || undefined));
  }

  return Effect.fail(error);
}

export function makeDefinitionOperations(options: ServiceOptions) {
  const saveRevision = Effect.fn("definition.saveRevision")(function* (
    slug: string,
    body: PutLoopyBody,
  ) {
    if (slug !== body.graph.name) {
      return yield* Effect.fail(
        new ServiceError("bad_request", "The URL name must match the graph name."),
      );
    }

    yield* (yield* options.registry()).save(body).pipe(
      Effect.catchTag("ArtifactValidationError", (error) =>
        Effect.fail(new ServiceError("bad_request", error.message)),
      ),
      Effect.catchTag("RegistryConflictError", (error) =>
        Effect.fail(new ServiceError("conflict", error.message)),
      ),
    );

    return { revision: body.revision };
  });

  const catalog = Effect.fn("definition.catalog")(function* (callerWorkspace: string) {
    const workspace = yield* options.canonicalWorkspace(callerWorkspace);
    const registry = yield* options.registry();
    const summaries = yield* registry.listSummaries();

    return summaries.map(({ slug, description, scope }) => ({
      slug,
      description,
      scope,
      workspace,
    }));
  });

  const definition = Effect.fn("definition.read")(function* (slug: string) {
    const { revision, graph } = yield* requireDefinition(yield* options.registry(), slug);

    return { revision, input: graph.input };
  });

  const graph = Effect.fn("definition.graph")(function* (slug: string) {
    const saved = yield* requireDefinition(yield* options.registry(), slug);

    return { revision: saved.revision, graph: graphView(saved.graph) };
  });

  return {
    catalog,
    definition,
    saveRevision,
    putLoopy: (slug: string, body: PutLoopyBody) =>
      Effect.map(saveRevision(slug, body), () => graphView(body.graph)),
    graph,
    listSecrets: () => options.secrets.list().pipe(Effect.catchTag("SecretError", secretFailure)),
    secretStatus: () =>
      options.secrets.status().pipe(Effect.catchTag("SecretError", secretFailure)),
    putSecret: (name: string, value: string) =>
      options.secrets
        .set(name, value)
        .pipe(
          Effect.catchTag("SecretError", secretFailure),
          Effect.as({ name, saved: true as const }),
        ),
    importSecrets: (...args: Parameters<ServiceOptions["secrets"]["import"]>) =>
      options.secrets
        .import(...args)
        .pipe(
          Effect.catchTag("SecretError", secretFailure),
          Effect.as({ names: args[0].map(({ name }) => name) }),
        ),
    deleteSecret: (name: string) =>
      options.secrets
        .remove(name)
        .pipe(
          Effect.catchTag("SecretError", secretFailure),
          Effect.as({ name, removed: true as const }),
        ),
    generateTypes: (body: Parameters<ServiceOptions["generateTypes"]>[0]) =>
      options.generateTypes(body),
  };
}
