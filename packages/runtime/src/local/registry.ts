import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  decodeJson,
  definitionSummary,
  MAX_SOURCE_JSON_BYTES,
  type PutLoopyBody,
  type SourceArtifact,
  sourceArtifactSchema,
  unavailableSource,
} from "@loopy/contract";
import { canonicalJson, hashSchema, validateSlug } from "@loopy/core";
import { Effect, Schema } from "effect";
import { canonicalPath, readRegularFile, withLockDirectory, writeFileAtomically } from "../os";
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
  readonly project: string;
  readonly projectDirectory: string;
  readonly globalDirectory: string;

  static make(home: string, cwd: string) {
    return registrySync("open registry", () => new Registry(canonicalPath(home), projectRoot(cwd)));
  }

  private constructor(
    readonly home: string,
    project: string,
  ) {
    this.project = project;
    this.projectDirectory = canonicalPath(join(this.project, ".loopy", "loopies"));
    this.globalDirectory = canonicalPath(join(home, "loopies"));
  }

  private registration(slug: string) {
    const globalFile = registrationPath(this.globalDirectory, slug);
    const projectFile = registrationPath(this.projectDirectory, slug);
    const global = readRegistration(globalFile);
    const project = projectFile === globalFile ? null : readRegistration(projectFile);

    // Retain a different legacy project owner, including for that workspace's saved schedule.
    if (project && (!global || project.source === null || project.source !== global.source)) {
      return { file: projectFile, scope: "project", registration: project } as const;
    }

    return global && { file: globalFile, scope: "global" as const, registration: global };
  }

  workspace() {
    return Effect.succeed(this.project);
  }

  listSummaries() {
    return this.entries().pipe(
      Effect.map((entries) =>
        entries.map(({ entry, scope }) => ({ ...definitionSummary(entry), scope })),
      ),
    );
  }

  /** Validates and stores the compiled artifacts, then publishes the definition. */
  save(body: PutLoopyBody) {
    return saveCompiled(this, body).pipe(Effect.asVoid);
  }

  get(slug: string) {
    return registrySync("read definition", () => {
      const selected = this.registration(slug);

      if (selected?.registration.kind === "legacy") {
        throw migrationRequired(selected.file);
      }

      return selected?.registration.entry ?? null;
    });
  }

  list() {
    return this.entries().pipe(Effect.map((entries) => entries.map(({ entry }) => entry)));
  }

  private entries() {
    return registrySync("list definitions", () => {
      const names = new Set([
        ...registrationNames(this.globalDirectory),
        ...registrationNames(this.projectDirectory),
      ]);

      return [...names].sort().flatMap((slug) => {
        const selected = this.registration(slug);

        return selected?.registration.kind === "current"
          ? [{ entry: selected.registration.entry, scope: selected.scope }]
          : [];
      });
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
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    withLockDirectory(`${file}.lock`, "source capture", () => {
      if (!existsSync(file)) {
        writeFileAtomically(file, canonicalJson(artifact), 0o600);
      }
    });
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
        redactSourceArtifact(this.home, artifact).pipe(
          Effect.mapError((cause) => new RegistryError({ operation: "redact source", cause })),
        ),
      ),
    );
  }

  /** Reads the graph one revision pinned, which later saves never overwrite. */
  revisionGraph(revision: string) {
    return Effect.gen({ self: this }, function* () {
      const file = yield* registrySync("graph path", () => this.graphPath(revision));
      const contents = yield* registryPromise("read graph", () => readFile(file, "utf8"));

      return yield* registryPromise("decode graph", () => readHistoricalGraph(contents, revision));
    });
  }
}

export function projectRoot(cwd: string): string {
  let directory = canonicalPath(cwd);

  while (true) {
    if (existsSync(join(directory, ".loopy", "loopies"))) {
      return directory;
    }

    const parent = dirname(directory);

    if (parent === directory) {
      return canonicalPath(cwd);
    }

    directory = parent;
  }
}
