import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  decodeJson,
  definitionSummary,
  LOCAL_MAX_REQUEST_BYTES,
  MAX_SOURCE_JSON_BYTES,
  type PutLoopyBody,
  type SourceArtifact,
  sourceArtifactSchema,
  unavailableSource,
} from "@loopy/contract";
import { canonicalJson, hashSchema, validateSlug } from "@loopy/core";
import { Effect, Schema } from "effect";
import { canonicalPath, publishExclusive, readRegularFile, SecretStore } from "../os";
import { type ArtifactRegistry, RegistryError, registrySync } from "../service";
import {
  migrationRequired,
  readRegistration,
  registrationNames,
  registrationPath,
} from "./catalog-files";
import { readHistoricalGraph } from "./legacy-catalog";
import { saveCompiled } from "./save-compiled";
import { redactSourceArtifact } from "./source-view";

const isHash = Schema.is(hashSchema);

function artifactName(hash: string, extension: string): string {
  if (!isHash(hash)) {
    throw new Error("Invalid artifact hash. Save the loopy again.");
  }

  return `${hash}.${extension}`;
}

const registryPromise = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new RegistryError({ operation, cause }),
  });

export class Registry implements ArtifactRegistry {
  readonly globalDirectory: string;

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
    return this.list().pipe(
      Effect.map((entries) =>
        entries.map((entry) => ({ ...definitionSummary(entry), scope: "global" as const })),
      ),
    );
  }

  save(body: PutLoopyBody) {
    return saveCompiled(this, body).pipe(Effect.asVoid);
  }

  get(slug: string) {
    return registrySync("read definition", () => {
      const file = registrationPath(this.globalDirectory, slug);
      const registration = readRegistration(file);

      if (registration?.kind === "legacy") {
        throw migrationRequired(file);
      }

      return registration?.entry ?? null;
    });
  }

  list() {
    return registrySync("list definitions", () =>
      registrationNames(this.globalDirectory).flatMap((slug) => {
        const registration = readRegistration(registrationPath(this.globalDirectory, slug));

        return registration?.kind === "current" ? [registration.entry] : [];
      }),
    );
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
        decodeJson(sourceArtifactSchema)(contents.toString("utf8")),
      );

      if (artifact.revision !== revision) {
        return yield* Effect.fail(
          new RegistryError({
            operation: "read source",
            cause: new Error("Source artifact does not match the requested revision."),
          }),
        );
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

      const contents = yield* registrySync("read graph", () => {
        const bytes = readRegularFile(file, LOCAL_MAX_REQUEST_BYTES);

        if (bytes === null) {
          throw new Error(`Graph revision '${revision}' is missing.`);
        }

        return bytes.toString("utf8");
      });

      return yield* registryPromise("decode graph", () => readHistoricalGraph(contents, revision));
    });
  }
}
