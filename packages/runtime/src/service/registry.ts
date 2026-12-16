import type {
  DashboardReader,
  DefinitionSummary,
  Graph,
  PutLoopyBody,
  RouteResult,
  routes,
  SavedLoopy,
  SourceArtifact,
} from "@loopy/contract";
import type { ExecutionMode, SecretError, Store } from "@loopy/core";
import { errorMessage } from "@loopy/core";
import { Data, Effect, type Schema } from "effect";
import type { ServiceError } from "./error";

export class RegistryError extends Data.TaggedError("RegistryError")<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return `Could not ${this.operation}. ${errorMessage(this.cause)}`;
  }
}

export const registrySync = <A>(operation: string, run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new RegistryError({ operation, cause }) });

export class RegistryConflictError extends Data.TaggedError("RegistryConflictError")<{
  slug: string;
  message: string;
}> {}

export class ArtifactValidationError extends Data.TaggedError("ArtifactValidationError")<{
  cause: unknown;
}> {
  override get message() {
    return `Compiled artifact validation failed. ${errorMessage(this.cause)}`;
  }
}

/** Artifact writes finish before a definition becomes visible to new runs. */
export interface ArtifactRegistry {
  listSummaries(): Effect.Effect<DefinitionSummary[], RegistryError>;
  get(slug: string): Effect.Effect<SavedLoopy | null, RegistryError>;
  revisionGraph(revision: string): Effect.Effect<Graph, RegistryError>;
  revisionSource(slug: string, revision: string): Effect.Effect<SourceArtifact, RegistryError>;
  save(
    body: PutLoopyBody,
  ): Effect.Effect<void, RegistryError | RegistryConflictError | ArtifactValidationError>;
}

export class WorkspaceError extends Data.TaggedError("WorkspaceError")<{ cause: unknown }> {}

export class GenerationError extends Data.TaggedError("GenerationError")<{ cause: unknown }> {}

type SecretImport = Schema.Schema.Type<typeof routes.importSecrets.body>;

export interface SecretAdministration {
  list(): Effect.Effect<string[], SecretError | ServiceError>;
  status(): Effect.Effect<RouteResult<typeof routes.secretStatus>, SecretError | ServiceError>;
  set(name: string, value: string): Effect.Effect<void, SecretError | ServiceError>;
  import(
    entries: SecretImport["entries"],
    options: Pick<SecretImport, "replace">,
  ): Effect.Effect<void, SecretError | ServiceError>;
  remove(name: string): Effect.Effect<void, SecretError | ServiceError>;
}

export interface ServiceOptions {
  store: Store & DashboardReader;
  registry: () => Effect.Effect<ArtifactRegistry, RegistryError | ServiceError>;
  canonicalWorkspace: (workspace: string) => Effect.Effect<string, WorkspaceError | ServiceError>;
  /** The canonical workspace a new run or schedule may use, or a refusal naming what to change. */
  runWorkspace: (
    workspace: string,
    mode: ExecutionMode,
  ) => Effect.Effect<string, WorkspaceError | ServiceError>;
  secrets: SecretAdministration;
  generateTypes: (
    body: Schema.Schema.Type<typeof routes.generateTypes.body>,
  ) => Effect.Effect<
    Schema.Schema.Type<typeof routes.generateTypes.response>,
    GenerationError | ServiceError
  >;
}
