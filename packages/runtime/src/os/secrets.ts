import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type SecretDeclaration,
  SecretError,
  secretBinding,
  setOwnProperty,
  validateSecretName,
} from "@loopy/core";
import { Effect } from "effect";
import { acquireFileLock } from "./file-lock";
import { writeFileAtomically } from "./fs";
import { privateDirectoryExists, readSecretFile } from "./secret-file";
import {
  osSecretKeyring,
  type SecretKeyring,
  SecretKeyringError,
  secretKeyId,
  vaultKey,
} from "./secret-keyring";
import { checkSecretEntry, openVault, sealVault } from "./secret-vault";

export const SECRETS_LOCK_FILE = ".secrets.lock.sqlite";

const SECRET_DIRECTORY = "The secret directory";

type Change = (values: Record<string, string>) => boolean;

type Snapshot = { values: Record<string, string>; updatedAt: string | null };

type SecretFile = ReturnType<typeof readSecretFile>;

function protect<A>(operation: SecretError["operation"], run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof SecretError
        ? cause
        : new SecretError({
            operation,
            reason: cause instanceof SecretKeyringError ? "unavailable" : "io",
            cause,
          }),
  });
}

function validate(check: () => void) {
  return Effect.try({
    try: check,
    catch: (cause) => new SecretError({ operation: "validate", reason: "invalid", cause }),
  });
}

/** The OS keyring holds the encryption key. The vault file holds the authenticated ciphertext. */
export class SecretStore {
  readonly directory: string;
  readonly file: string;

  constructor(
    home: string,
    private readonly keyring: SecretKeyring = osSecretKeyring,
  ) {
    this.directory = resolve(home);
    this.file = join(this.directory, "secrets.json");
  }

  private async load(file: SecretFile, change?: Change): Promise<Snapshot> {
    const contents = file?.contents;
    let id: string | undefined;
    let key: Buffer | undefined;

    try {
      let values: Record<string, string> = {};

      if (contents?.kind === "encrypted") {
        id = secretKeyId(this.directory);
        key = await vaultKey(this.keyring, id, false);
        values = openVault(contents.envelope, id, key);
      } else if (contents) {
        values = contents.values;
      }

      const changed = change?.(values);
      const migration = change !== undefined && contents?.kind === "legacy";

      if (!changed && !migration) {
        return { values, updatedAt: file?.updatedAt ?? null };
      }

      id ??= secretKeyId(this.directory);
      key ??= await vaultKey(this.keyring, id, true);
      writeFileAtomically(this.file, sealVault(values, id, key), 0o600);

      return { values, updatedAt: statSync(this.file).mtime.toISOString() };
    } finally {
      key?.fill(0);
    }
  }

  private async read(repair: boolean): Promise<Snapshot> {
    if (
      !privateDirectoryExists(this.directory, { create: false, repair, label: SECRET_DIRECTORY })
    ) {
      return { values: {}, updatedAt: null };
    }

    const file = readSecretFile(this.file, repair);

    if (repair && file?.contents.kind === "legacy") {
      // Re-read under the writer lock. A concurrent mutation may already have migrated this file.
      return this.update(() => false);
    }

    return this.load(file);
  }

  private async update(change: Change): Promise<Snapshot> {
    privateDirectoryExists(this.directory, { create: true, repair: true, label: SECRET_DIRECTORY });
    const release = acquireFileLock(join(this.directory, SECRETS_LOCK_FILE), "secret update");

    try {
      return await this.load(readSecretFile(this.file, true), change);
    } finally {
      release();
    }
  }

  snapshot({ repairPermissions = true } = {}) {
    return protect("read", async () => (await this.read(repairPermissions)).values);
  }

  list() {
    return this.snapshot().pipe(Effect.map((values) => Object.keys(values).sort()));
  }

  status() {
    return protect("status", async () => ({
      backend: this.keyring.backend,
      updatedAt: (await this.read(true)).updatedAt,
    }));
  }

  /** The declared secrets, each keyed by the environment variable it binds to. */
  values(
    declared: readonly SecretDeclaration[],
  ): Effect.Effect<Record<string, string>, SecretError> {
    if (declared.length === 0) {
      return Effect.succeed({});
    }

    return this.snapshot().pipe(
      Effect.flatMap((snapshot) =>
        Effect.try({
          try: () => {
            const selected: Record<string, string> = {};

            for (const { env, secret } of declared.map(secretBinding)) {
              const value = Object.hasOwn(snapshot, secret) ? snapshot[secret] : undefined;

              if (value === undefined) {
                throw new Error(`No stored secret '${secret}'. Run loopy secret add ${secret}.`);
              }

              setOwnProperty(selected, env, value);
            }

            return selected;
          },
          catch: (cause) => new SecretError({ operation: "get", reason: "missing", cause }),
        }),
      ),
    );
  }

  set(name: string, value: string) {
    return validate(() => checkSecretEntry(name, value)).pipe(
      Effect.andThen(
        protect("set", () =>
          this.update((values) => {
            setOwnProperty(values, name, value);

            return true;
          }),
        ),
      ),
      Effect.asVoid,
    );
  }

  remove(name: string) {
    return validate(() => validateSecretName(name)).pipe(
      Effect.andThen(
        protect("remove", () =>
          this.update((values) => Object.hasOwn(values, name) && delete values[name]),
        ),
      ),
      Effect.asVoid,
    );
  }

  import(entries: readonly { name: string; value: string }[], { replace }: { replace: boolean }) {
    return validate(() => {
      const names = new Set<string>();

      for (const { name, value } of entries) {
        checkSecretEntry(name, value);

        if (names.has(name)) {
          throw new Error(`Secret '${name}' appears more than once in the import.`);
        }

        names.add(name);
      }
    }).pipe(
      Effect.andThen(
        protect("import", () =>
          this.update((values) => {
            for (const { name, value } of entries) {
              if (!replace && Object.hasOwn(values, name)) {
                throw new SecretError({
                  operation: "import",
                  reason: "conflict",
                  cause: new Error(
                    `Secret '${name}' is already stored. Replace it with loopy secret set ${name}, or pass --replace to an import.`,
                  ),
                });
              }

              setOwnProperty(values, name, value);
            }

            return entries.length > 0;
          }),
        ),
      ),
      Effect.asVoid,
    );
  }
}
