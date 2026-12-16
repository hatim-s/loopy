import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errnoCode } from "@loopy/core";
import { type SecretKeyring, SecretStore } from "../../src/os";

export function fixtureSecretKeyring(directory: string) {
  function file(id: string) {
    if (!/^[a-f\d]{64}$/.test(id)) {
      throw new Error("Unexpected fixture key ID.");
    }

    return join(directory, id);
  }

  return {
    backend: "fixture-keyring",
    async get(id) {
      try {
        return await readFile(file(id), "utf8");
      } catch (error) {
        if (errnoCode(error) === "ENOENT") {
          return null;
        }

        throw error;
      }
    },
    async set(id, value) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(file(id), value, { mode: 0o600, flag: "wx" });
    },
    async delete(id: string) {
      await rm(file(id));

      return true;
    },
  } satisfies SecretKeyring & { delete(id: string): Promise<boolean> };
}

export function fixtureSecretStore(
  home: string,
  directory = join(dirname(home), "fixture-secret-keyring"),
) {
  return new SecretStore(home, fixtureSecretKeyring(directory));
}
