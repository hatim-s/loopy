import { resolve, sep } from "node:path";
import { fixtureSecretKeyring } from "./secret-store";

const { HOME, LOOPY_TEST_KEYRING_DIR } = process.env;

if (
  !HOME ||
  !LOOPY_TEST_KEYRING_DIR ||
  !resolve(LOOPY_TEST_KEYRING_DIR).startsWith(resolve(HOME) + sep)
) {
  throw new Error("The test keyring must live inside the fixture home.");
}

const keyring = fixtureSecretKeyring(LOOPY_TEST_KEYRING_DIR);

const secrets = {
  get: ({ name }) => keyring.get(name),
  set: ({ name, value }) => keyring.set(name, value),
  delete: ({ name }) => keyring.delete(name),
} satisfies typeof Bun.secrets;

if (!Reflect.set(Bun, "secrets", secrets)) {
  throw new Error("Cannot inject the fixture keyring.");
}
