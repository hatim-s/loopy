import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  LOCAL_MAX_REQUEST_BYTES,
  type PutLoopyBody,
  type SavedLoopy,
  unavailableSource,
} from "@loopy/contract";
import { validateCompiled } from "@loopy/contract/server";
import { canonicalJson } from "@loopy/core";
import { Clock, Effect } from "effect";
import { canonicalPath, publishExclusive, readRegularFile, writeFileAtomically } from "../os";
import {
  ArtifactValidationError,
  RegistryConflictError,
  RegistryError,
  registrySync,
} from "../service";
import {
  acquireCatalogLock,
  migrationRequired,
  readRegistration,
  registrationPath,
  serializeRegistration,
  storeGraphPin,
} from "./catalog-files";
import type { Registry } from "./registry";
import { redactSourceArtifact } from "./source-view";

function storeBundlePin(file: string, bytes: Uint8Array) {
  const read = () => readRegularFile(file, LOCAL_MAX_REQUEST_BYTES);
  const existing = read();

  if (existing === null && publishExclusive(file, bytes, 0o600)) {
    return;
  }

  if (!(existing ?? read())?.equals(bytes)) {
    throw new Error(`Bundle pin '${file}' disagrees with its hash. Recover it from a backup.`);
  }
}

export const saveCompiled = Effect.fn(function* (registry: Registry, body: PutLoopyBody) {
  const { bundles, sourceArtifact } = yield* validateCompiled(body).pipe(
    Effect.catchTag("CompiledValidationError", (cause) =>
      Effect.fail(new ArtifactValidationError({ cause })),
    ),
    Effect.catchTag("CompiledHashError", (cause) =>
      Effect.fail(new RegistryError({ operation: "hash compiled artifacts", cause })),
    ),
  );

  const { graph, revision, source, replace } = body;
  const slug = graph.name;

  const file = yield* registrySync("locate definition", () =>
    registrationPath(registry.globalDirectory, slug),
  );

  return yield* Effect.acquireUseRelease(
    registrySync("lock definition", () => acquireCatalogLock(file)),
    () =>
      Effect.gen(function* () {
        const { previous, owner } = yield* registrySync("compare definition", () => {
          const registration = readRegistration(file);

          if (registration?.kind === "legacy") {
            throw migrationRequired(file);
          }

          return { previous: registration?.entry, owner: canonicalPath(source.path) };
        });

        if (previous && previous.source !== owner && !replace) {
          return yield* new RegistryConflictError({
            slug,
            message: `Slug '${slug}' belongs to another source. Rename it or use --replace.`,
          });
        }

        const unchanged = previous?.source === owner && previous.revision === revision;
        const graphFile = registry.graphPath(revision);

        // An old revision cannot gain today's source, even if formatting left its graph hash unchanged.
        const historical = unchanged || existsSync(graphFile);

        const capture = historical
          ? unavailableSource(revision, "not_captured")
          : yield* redactSourceArtifact(registry.secretStore, sourceArtifact).pipe(
              Effect.mapError((cause) => new RegistryError({ operation: "redact source", cause })),
            );

        yield* registrySync("store compiled artifacts", () => {
          if (bundles[0]) {
            mkdirSync(dirname(registry.bundlePath(bundles[0].bundleHash)), {
              recursive: true,
              mode: 0o700,
            });
          }

          for (const bundle of bundles) {
            storeBundlePin(registry.bundlePath(bundle.bundleHash), bundle.bytes);
          }

          storeGraphPin(graphFile, canonicalJson(graph));
        });
        yield* registry.pinSource(slug, capture);

        if (unchanged) {
          return previous;
        }

        const entry: SavedLoopy = {
          version: 3,
          slug,
          graph,
          revision,
          bundles: bundles.map(({ nodeId, bundleHash }) => ({ nodeId, bundleHash })),
          source: owner,
          savedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        };

        yield* registrySync("publish definition", () =>
          writeFileAtomically(file, serializeRegistration(entry), 0o600),
        );

        return entry;
      }),
    (release) => registrySync("unlock definition", release).pipe(Effect.orDie),
  );
});
