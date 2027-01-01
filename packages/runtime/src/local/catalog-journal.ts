import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { decodeJson, LOCAL_MAX_REQUEST_BYTES } from "@loopy/contract";
import { hashSchema } from "@loopy/core";
import { Schema } from "effect";
import { canonicalPath, readRegularFile, syncDirectory, writeFileAtomically } from "../os";
import { registrySync } from "../service";
import { readCatalogText, registrationPath, withCatalogLock } from "./catalog-files";
import { sha256Hex } from "./hash";

const decodeJournal = decodeJson(
  Schema.Struct({
    version: Schema.Literal(1),
    previous: Schema.NullOr(Schema.String),
    migratedDigest: hashSchema,
  }),
);

function journalPath(home: string, slug: string) {
  return registrationPath(join(home, "catalog-migration"), slug);
}

function readJournal(file: string) {
  const bytes = readRegularFile(file, 2 * LOCAL_MAX_REQUEST_BYTES + 1024);

  return bytes === null ? null : decodeJournal(bytes.toString("utf8"));
}

/** The caller holds the same slug lock as save. The backup precedes the catalog write. */
export function publishImport(options: {
  home: string;
  slug: string;
  target: string;
  previous: string | null;
  contents: string;
}) {
  const { home, slug, target, previous, contents } = options;
  const file = journalPath(home, slug);
  const migratedDigest = sha256Hex(contents);
  const pending = readJournal(file);

  if (
    pending !== null &&
    (pending.previous !== previous || pending.migratedDigest !== migratedDigest)
  ) {
    throw new Error(`A migration backup already exists for '${slug}'. Inspect it before retrying.`);
  }

  if (pending === null) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomically(file, JSON.stringify({ version: 1, previous, migratedDigest }), 0o600);
  }

  writeFileAtomically(target, contents, 0o600);
}

export type CatalogMode = "preview" | "apply";

export function rollbackCatalog(home: string, slug: string, mode: CatalogMode) {
  return registrySync("roll back catalog migration", () => {
    const canonicalHome = canonicalPath(home);
    const target = registrationPath(canonicalPath(join(canonicalHome, "loopies")), slug);
    const file = journalPath(canonicalHome, slug);
    const missing = { slug, status: "no_migration" } as const;

    const rollback = () => {
      const journal = readJournal(file);

      if (journal === null) {
        return missing;
      }

      const current = readCatalogText(target);
      const restored = current === journal.previous;

      if (!restored && (current === null || sha256Hex(current) !== journal.migratedDigest)) {
        throw new Error(
          `'${slug}' changed after migration. Keep the current entry and inspect '${file}'.`,
        );
      }

      if (mode === "preview") {
        return { slug, status: restored ? "already_restored" : "would_restore" } as const;
      }

      if (!restored) {
        if (journal.previous === null) {
          rmSync(target);
          syncDirectory(dirname(target));
        } else {
          writeFileAtomically(target, journal.previous, 0o600);
        }
      }

      rmSync(file);
      syncDirectory(dirname(file));

      return { slug, status: "restored" } as const;
    };

    if (mode === "preview") {
      return rollback();
    }

    return lstatSync(file, { throwIfNoEntry: false }) ? withCatalogLock(target, rollback) : missing;
  });
}
