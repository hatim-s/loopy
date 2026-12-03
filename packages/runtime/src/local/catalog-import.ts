import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { LOCAL_MAX_REQUEST_BYTES, type SavedLoopy } from "@loopy/contract";
import { validateCompiled } from "@loopy/contract/server";
import { canonicalJson, revision } from "@loopy/core";
import { Effect } from "effect";
import { readRegularFile } from "../os";
import { RegistryError, registrySync } from "../service";
import { decodeRegistration, graphPin } from "./catalog-files";
import { decodeLegacyRegistration, upgradeRegistration } from "./legacy-catalog";
import type { Registry } from "./registry";

export const prepareImport = Effect.fn(function* (registry: Registry, file: string, text: string) {
  const decoded = yield* registrySync("decode registration", () => decodeRegistration(file, text));
  const legacy = decoded.kind === "legacy";

  if (legacy && decoded.version !== 2 && decoded.version !== 3) {
    return yield* registrySync("import registration", () => {
      throw new Error(
        `Registry version ${decoded.version ?? "unknown"} has no supported compiled graph. Keep the file and port its source to the current graph SDK.`,
      );
    });
  }

  const saved = legacy
    ? yield* Effect.tryPromise({
        try: () => upgradeRegistration(decodeLegacyRegistration(decoded.raw)),
        catch: (cause) =>
          new RegistryError({ operation: "upgrade historical registration", cause }),
      })
    : { ...decoded.entry, original: decoded.entry.graph };

  yield* registrySync("check registration identity", () => {
    if (
      saved.slug !== basename(file, ".json") ||
      saved.slug !== saved.graph.name ||
      !isAbsolute(saved.source)
    ) {
      throw new Error(
        "The slug must match the filename and graph name, and the source path must be absolute.",
      );
    }
  });

  const pins = yield* registrySync("read graph and bundle pins", () => {
    const original = {
      file: registry.graphPath(saved.revision),
      contents: canonicalJson(saved.original),
    };

    const present = graphPin(original.file, original.contents);

    const bundles = saved.bundles.map((bundle) => {
      const path = registry.bundlePath(bundle.bundleHash);
      const bytes = readRegularFile(path, LOCAL_MAX_REQUEST_BYTES);

      if (bytes === null) {
        throw new Error(`Bundle '${path}' is missing. Restore it from the original Loopy home.`);
      }

      return { ...bundle, bytes: new Uint8Array(bytes) };
    });

    return { original, present, bundles };
  });

  const upgraded = legacy
    ? yield* Effect.tryPromise({
        try: () => revision(saved.graph),
        catch: (cause) => new RegistryError({ operation: "hash upgraded graph", cause }),
      })
    : saved.revision;

  const source =
    upgraded === saved.revision
      ? undefined
      : yield* registry.revisionSource(saved.slug, saved.revision);

  const sourceArtifact = source === undefined ? undefined : { ...source, revision: upgraded };

  yield* validateCompiled({
    graph: saved.graph,
    revision: upgraded,
    bundles: pins.bundles,
    source: { path: saved.source, workspace: dirname(saved.source) },
    sourceArtifact,
    replace: false,
  });

  const entry: SavedLoopy = {
    version: 3,
    slug: saved.slug,
    source: saved.source,
    savedAt: saved.savedAt,
    graph: saved.graph,
    bundles: saved.bundles,
    revision: upgraded,
  };

  const next = { file: registry.graphPath(upgraded), contents: canonicalJson(entry.graph) };

  const nextPresent =
    upgraded === saved.revision
      ? pins.present
      : yield* registrySync("check upgraded graph pin", () => graphPin(next.file, next.contents));

  return {
    entry,
    legacy,
    previousRevision: saved.revision,
    sourceExists: existsSync(saved.source),
    graphs: upgraded === saved.revision ? [next] : [pins.original, next],
    repair: !pins.present || !nextPresent,
    sourceArtifact,
  };
});
