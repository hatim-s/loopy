import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type RunRecord, revision } from "@loopy/core";
import { Effect } from "effect";
import { runIn } from "../../../core/_tests_/fixtures/run";
import { Registry } from "../../src/local/registry";
import { saveCompiled } from "../../src/local/save-compiled";
import { type ArtifactRegistry, makeService, RegistryError } from "../../src/service";
import { compiledBody } from "./compiled";
import { qualityTestRoot } from "./quality-test-root";
import { MemorySqlStore } from "./stores";

class SummaryCountsStore extends MemorySqlStore {
  groupedReads = 0;

  override definitionRuns(...args: Parameters<MemorySqlStore["definitionRuns"]>) {
    // Lists must group counts once instead of querying once per definition.
    this.groupedReads++;

    return super.definitionRuns(...args);
  }
}

export async function summaryServiceFixture() {
  const directory = qualityTestRoot("summary-service");
  const home = join(directory, "home");
  const a = join(directory, "a");
  const b = join(directory, "b");

  for (const path of [a, b]) {
    mkdirSync(join(path, ".loopy", "loopies"), { recursive: true });
  }

  const graphs: string[] = [];

  const calls = {
    registries: 0,
    lists: 0,
    graphs,
  };

  const store = new SummaryCountsStore();

  const registry = await Effect.runPromise(Registry.make(home));

  const adapter = (): Effect.Effect<ArtifactRegistry> => {
    calls.registries += 1;

    return Effect.succeed({
      revisionGraph: (revision) => registry.revisionGraph(revision),
      revisionSource: (slug, revision) => registry.revisionSource(slug, revision),
      save: (body) => registry.save(body),
      listSummaries: () =>
        Effect.sync(() => {
          calls.lists += 1;
        }).pipe(Effect.andThen(registry.listSummaries())),
      get: (slug) =>
        Effect.suspend(() => {
          calls.graphs.push(slug);

          return slug === "corrupt"
            ? Effect.fail(
                new RegistryError({
                  operation: "read",
                  cause: new Error("Stored graph is corrupt."),
                }),
              )
            : registry.get(slug);
        }),
    });
  };

  const service = makeService({
    store,
    registry: adapter,
    canonicalWorkspace: (workspace) => Effect.succeed(workspace === "alias" ? a : workspace),
    runWorkspace: (workspace) => Effect.succeed(workspace === "alias" ? a : workspace),
    secrets: {
      list: () => Effect.succeed([]),
      status: () => Effect.succeed({ backend: "fixture", updatedAt: null }),
      set: () => Effect.void,
      import: () => Effect.void,
      remove: () => Effect.void,
    },
    generateTypes: () => Effect.die(new Error("Unused fixture operation.")),
  });

  const save = async (workspace: string, slug: string, scope: "global" | "project" = "project") => {
    const body = await compiledBody(slug, join(workspace, `${slug}.ts`), {
      workspace,
      scope,
      description: `${workspace}:${slug}`,
    });

    body.graph.inputValidation = { root: "json", minItems: {}, unknownKeys: "passthrough" };
    body.revision = await revision(body.graph);

    return Effect.runPromise(saveCompiled(registry, body));
  };

  const run = async (id: string, workspace: string, slug: string, status: RunRecord["status"]) => {
    const at = "2026-10-23T00:00:00.000Z";

    const record = runIn(status, {
      id,
      workspace,
      slug,
      revision: "a".repeat(64),
      input: {},
      createdAt: at,
      updatedAt: at,
    });

    await Effect.runPromise(store.createRun(record));

    return record;
  };

  return {
    a,
    b,
    home,
    store,
    service,
    calls,
    save,
    run,
    registry,
  };
}
