import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";

export interface SecretKeyring {
  readonly backend: string;
  get(id: string): Promise<string | null>;
  set(id: string, value: string): Promise<void>;
}

const SERVICE = "com.loopy.vault";

const keyringPlatform = process.platform === "darwin" ? "macos-keychain" : "linux-secret-service";

export const osSecretKeyring: SecretKeyring = {
  backend: keyringPlatform,
  get: (name) => Bun.secrets.get({ service: SERVICE, name }),
  set: (name, value) => Bun.secrets.set({ service: SERVICE, name, value }),
};

export class SecretKeyringError extends Error {}

const UNAVAILABLE =
  "Loopy could not access its encryption key. Unlock the macOS login keychain or Linux Secret Service and retry.";

export function secretKeyId(directory: string) {
  return createHash("sha256").update(realpathSync(directory)).digest("hex");
}

export async function vaultKey(keyring: SecretKeyring, id: string, create: boolean) {
  let encoded: string | null;

  try {
    encoded = await keyring.get(id);

    if (encoded === null && create) {
      encoded = randomBytes(32).toString("base64url");
      await keyring.set(id, encoded);

      // Confirm the key can be retrieved before replacing a plaintext file.
      if ((await keyring.get(id)) !== encoded) {
        throw new SecretKeyringError(UNAVAILABLE);
      }
    }
  } catch {
    throw new SecretKeyringError(UNAVAILABLE);
  }

  if (encoded === null) {
    throw new SecretKeyringError(
      "Loopy's encryption key is missing. Restore the key in the OS keyring and retry.",
    );
  }

  const key = Buffer.from(encoded, "base64url");

  if (key.length !== 32 || key.toString("base64url") !== encoded) {
    throw new SecretKeyringError(
      "Loopy's encryption key is invalid. Restore the key in the OS keyring and retry.",
    );
  }

  return key;
}
