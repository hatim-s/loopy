import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type DefinitionSummary,
  decodeJson,
  definitionSummary,
  type Graph,
  MAX_SOURCE_JSON_BYTES,
  type PutLoopyBody,
  type SavedLoopy,
  type SourceArtifact,
  sourceArtifactSchema,
  unavailableSource,
} from "@loopy/contract";
import { canonicalJson, hashSchema, validateSlug } from "@loopy/core";
import { Duration, Effect, Exit, Schema } from "effect";
import { canonicalPath, publishExclusive, readRegularFile, SecretStore } from "../os";
import { type ArtifactRegistry, RegistryError, registrySync } from "../service";
import {
  catalogVersion,
  readCatalogText,
  readDefinition,
  readRegistration,
  registrationNames,
  registrationPath,
} from "./catalog-files";
import { readHistoricalGraph } from "./legacy-catalog";
import { saveCompiled } from "./save-compiled";
import { redactSourceArtifact } from "./source-view";

const isHash = Schema.is(hashSchema);

const decodeSource = decodeJson(sourceArtifactSchema);

function artifactName(hash: string, extension: string): string {
  if (!isHash(hash)) {
    throw new Error("Invalid artifact hash. Save the loopy again.");
  }

  return `${hash}.${extension}`;
}

// Share concurrent reads of the same file version. Only successful validations are reusable.
function recentArtifacts<A>() {
  const cache = new Map<string, Effect.Effect<A, RegistryError>>();

  return Effect.fnUntraced(function* (file: string, load: Effect.Effect<A, RegistryError>) {
    const key = yield* registrySync("inspect artifact", () => catalogVersion(file));

    if (!key) {
      return yield* load;
    }

    let cached = cache.get(key);

    if (!cached) {
      const oldest = cache.keys().next();

      if (cache.size >= 8 && !oldest.done) {
        cache.delete(oldest.value);
      }

      cached = yield* Effect.cachedWithTTL(load, (exit) =>
        Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
      );
      cache.set(key, cached);
    }

    // Callers can mutate their own graphs and registrations.
    return structuredClone(yield* cached);
  });
}

export class Registry implements ArtifactRegistry {
  readonly globalDirectory: string;
  private summaries = new Map<string, DefinitionSummary | null>();
  private readonly definitions = recentArtifacts<SavedLoopy | null>();
  private readonly graphs = recentArtifacts<Graph>();

  static make(home: string, secretStore?: Pick<SecretStore, "snapshot">) {
    return registrySync("open registry", () => {
      const path = canonicalPath(home);

      return new Registry(path, secretStore ?? new SecretStore(path));
    });
  }

  private constructor(
    readonly home: string,
    readonly secretStore: Pick<SecretStore, "snapshot">,
  ) {
    this.globalDirectory = canonicalPath(join(home, "loopies"));
  }

  listSummaries() {
    return registrySync("list definitions", () => {
      const active = new Map<string, DefinitionSummary | null>();
      const summaries: DefinitionSummary[] = [];

      for (const slug of registrationNames(this.globalDirectory)) {
        const file = registrationPath(this.globalDirectory, slug);
        const version = catalogVersion(file);
        let summary = version ? this.summaries.get(version) : undefined;

        if (summary === undefined) {
          const registration = readRegistration(file);
          summary =
            registration?.kind === "current"
              ? { ...definitionSummary(registration.entry), scope: "global" }
              : null;
        }

        if (version) {
          active.set(version, summary);
        }

        if (summary) {
          summaries.push(summary);
        }
      }

      this.summaries = active;

      return structuredClone(summaries);
    });
  }

  save(body: PutLoopyBody) {
    return saveCompiled(this, body).pipe(Effect.asVoid);
  }

  get(slug: string) {
    return Effect.gen({ self: this }, function* () {
      const file = yield* registrySync("read definition", () =>
        registrationPath(this.globalDirectory, slug),
      );

      return yield* this.definitions(
        file,
        registrySync("read definition", () => readDefinition(file)),
      );
    });
  }

  bundlePath(hash: string): string {
    return join(this.home, "bundles", artifactName(hash, "js"));
  }

  graphPath(revision: string): string {
    return join(this.home, "graphs", artifactName(revision, "json"));
  }

  private sourcePath(slug: string, revision: string): string {
    validateSlug(slug);

    return join(this.home, "sources", slug, artifactName(revision, "json"));
  }

  pinSource(slug: string, artifact: SourceArtifact) {
    return registrySync("pin source", () => this.pinSourceSync(slug, artifact));
  }

  pinSourceSync(slug: string, artifact: SourceArtifact): void {
    const file = this.sourcePath(slug, artifact.revision);

    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      publishExclusive(file, canonicalJson(artifact), 0o600);
    }
  }

  pinnedSource(slug: string, revision: string) {
    return Effect.gen({ self: this }, function* () {
      const file = yield* registrySync("source path", () => this.sourcePath(slug, revision));

      const contents = yield* registrySync("read source", () =>
        readRegularFile(file, MAX_SOURCE_JSON_BYTES),
      );

      if (contents === null) {
        return unavailableSource(revision, "not_captured");
      }

      const artifact = yield* registrySync("decode source", () =>
        decodeSource(contents.toString("utf8")),
      );

      if (artifact.revision !== revision) {
        return yield* new RegistryError({
          operation: "read source",
          cause: new Error("Source artifact does not match the requested revision."),
        });
      }

      return artifact;
    });
  }

  revisionSource(slug: string, revision: string) {
    return this.pinnedSource(slug, revision).pipe(
      Effect.flatMap((artifact) =>
        redactSourceArtifact(this.secretStore, artifact).pipe(
          Effect.mapError((cause) => new RegistryError({ operation: "redact source", cause })),
        ),
      ),
    );
  }

  /** Reads the graph one revision pinned, which later saves never overwrite. */
  revisionGraph(revision: string) {
    return Effect.gen({ self: this }, function* () {
      const file = yield* registrySync("graph path", () => this.graphPath(revision));

      const read = registrySync("read graph", () => {
        const text = readCatalogText(file);

        if (text === null) {
          throw new Error(`Graph revision '${revision}' is missing.`);
        }

        return text;
      }).pipe(
        Effect.flatMap((contents) =>
          Effect.tryPromise({
            try: () => readHistoricalGraph(contents, revision),
            catch: (cause) => new RegistryError({ operation: "decode graph", cause }),
          }),
        ),
      );

      return yield* this.graphs(file, read);
    });
  }
}
