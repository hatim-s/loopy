import { statSync } from "node:fs";
import { join } from "node:path";
import type { SavedLoopy } from "@loopy/contract";
import { canonicalJson, errorMessage } from "@loopy/core";
import { Effect } from "effect";
import { canonicalPath, type SecretStore } from "../os";
import { registrySync } from "../service";
import {
  decodeRegistration,
  readCatalogText,
  registrationNames,
  registrationPath,
  storeGraphPin,
  withCatalogLock,
} from "./catalog-files";
import { prepareImport } from "./catalog-import";
import { type CatalogMode, publishImport } from "./catalog-journal";
import { Registry } from "./registry";

const write = { kind: "write" } as const;

const unchanged = { kind: "unchanged" } as const;

function inspectTarget(target: string, previous: string | null, planned: SavedLoopy) {
  if (previous === null) {
    return write;
  }

  const current = decodeRegistration(target, previous);

  if (current.kind === "legacy") {
    return {
      kind: "conflict",
      message: "Migrate the existing global entry first, then retry the project import.",
    } as const;
  }

  if (current.entry.source !== planned.source) {
    return {
      kind: "conflict",
      message:
        "The global slug belongs to another source. Choose a new slug in the project source and save it explicitly.",
    } as const;
  }

  if (current.entry.revision !== planned.revision) {
    return {
      kind: "conflict",
      message:
        "The global slug has another revision from the same source. Keep that revision or save the intended source explicitly.",
    } as const;
  }

  if (
    canonicalJson(current.entry.graph) !== canonicalJson(planned.graph) ||
    canonicalJson(current.entry.bundles) !== canonicalJson(planned.bundles)
  ) {
    return {
      kind: "conflict",
      message:
        "The global registration disagrees with the verified graph or bundle references. Restore it from a backup.",
    } as const;
  }

  return unchanged;
}

const migrateOne = Effect.fn(function* (
  registry: Registry,
  { directory, slug, mode }: { directory: string; slug: string; mode: CatalogMode },
) {
  const paths = yield* registrySync("resolve registration paths", () => ({
    file: registrationPath(directory, slug),
    target: registrationPath(registry.globalDirectory, slug),
  }));

  const { file, target } = paths;
  const inPlace = file === target;

  const text = yield* registrySync("read migration input", () => {
    const contents = readCatalogText(file);

    if (contents === null) {
      throw new Error(`No registration at '${file}'. Verify the slug and catalog directory.`);
    }

    return contents;
  });

  const plan = yield* prepareImport(registry, file, text);
  const { entry, previousRevision, sourceExists } = plan;
  const result = { slug, file, previousRevision, revision: entry.revision, sourceExists };

  return yield* registrySync("migrate registration", () => {
    const migrate = () => {
      if (readCatalogText(file) !== text) {
        throw new Error(
          "The input registration changed during validation. Run the migration again.",
        );
      }

      const previous = inPlace ? text : readCatalogText(target);

      const state = inPlace
        ? plan.legacy
          ? write
          : unchanged
        : inspectTarget(target, previous, entry);

      if (state.kind === "conflict") {
        return { ...result, status: "conflict", message: state.message } as const;
      }

      if (state.kind === "unchanged" && !plan.repair) {
        return { ...result, status: "unchanged" } as const;
      }

      if (mode === "preview") {
        const status = state.kind === "write" ? "would_migrate" : "would_repair";

        return { ...result, status } as const;
      }

      for (const graph of plan.graphs) {
        storeGraphPin(graph.file, graph.contents);
      }

      if (plan.sourceArtifact) {
        registry.pinSourceSync(slug, plan.sourceArtifact);
      }

      if (state.kind === "unchanged") {
        return { ...result, status: "repaired" } as const;
      }

      publishImport({
        home: registry.home,
        slug,
        target,
        previous,
        // Interrupted migrations must reproduce the bytes recorded by an existing journal.
        contents: `${JSON.stringify(entry, null, 2)}\n`,
      });

      return { ...result, status: "migrated" } as const;
    };

    return mode === "apply" ? withCatalogLock(target, migrate) : migrate();
  });
});

export const migrateCatalog = Effect.fn(function* (options: {
  home: string;
  project?: string;
  slug?: string;
  mode: CatalogMode;
  secretStore?: Pick<SecretStore, "snapshot">;
}) {
  const registry = yield* Registry.make(options.home, options.secretStore);

  const directory = yield* registrySync("find migration catalog", () => {
    if (options.project === undefined) {
      return registry.globalDirectory;
    }

    const projectCatalog = canonicalPath(join(options.project, ".loopy", "loopies"));

    if (!statSync(projectCatalog, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(
        `No project catalog at '${projectCatalog}'. Pass the project root containing .loopy/loopies.`,
      );
    }

    return projectCatalog;
  });

  const slugs = yield* registrySync("list migration inputs", () =>
    options.slug === undefined ? registrationNames(directory) : [options.slug],
  );

  const entries = yield* Effect.forEach(slugs, (slug) =>
    migrateOne(registry, { directory, slug, mode: options.mode }).pipe(
      Effect.catch((cause) =>
        Effect.succeed({ slug, status: "blocked" as const, message: errorMessage(cause) }),
      ),
    ),
  );

  return { directory, mode: options.mode, entries };
});
