import { MAX_SECRET_VALUE_BYTES, routes, secretValueSchema } from "@loopy/contract";
import { validateSecretName } from "@loopy/core";
import { Effect, Schema } from "effect";
import { request } from "../client";
import { defineCommand, type Options } from "../command";
import { CliError, cliSync } from "../errors";
import { printJson } from "../output";
import { readSecret } from "../secret-entry";
import { readSecretImport } from "../secret-import";

const SECRET_NAME = { name: "name", label: "Secret name" } as const;

const isSecretValue = Schema.is(secretValueSchema);

const ENTRY_OPTIONS = {
  stdin: { type: "boolean", description: "Read the value from piped stdin instead of a prompt." },
} as const satisfies Options;

const enterValue = Effect.fn(function* (stdin: boolean) {
  const value = yield* readSecret(stdin);

  if (!isSecretValue(value)) {
    return yield* new CliError({
      message: `A secret must be nonempty text with no NUL bytes within ${MAX_SECRET_VALUE_BYTES / 1024} KiB.`,
    });
  }

  return value;
});

export const secretAdd = defineCommand({
  path: ["secret", "add"],
  summary: "Store a new secret privately",
  options: ENTRY_OPTIONS,
  positionals: [SECRET_NAME],
  run: (cli) =>
    Effect.gen(function* () {
      const [name] = cli.args;
      // Reject a bad or taken name before asking for a hidden value.
      yield* cliSync(() => validateSecretName(name));

      if ((yield* request(cli, routes.secrets, {})).includes(name)) {
        return yield* new CliError({
          message: `Secret '${name}' is already stored. Replace it with loopy secret set ${name}.`,
        });
      }

      const value = yield* enterValue(cli.values.stdin);

      // An import without replace also refuses a name stored while the value was being typed.
      yield* request(cli, routes.importSecrets, {
        body: { entries: [{ name, value }], replace: false },
      });

      printJson({ name, saved: true });
    }),
});

export const secretSet = defineCommand({
  path: ["secret", "set"],
  summary: "Store or replace a secret privately",
  options: ENTRY_OPTIONS,
  positionals: [SECRET_NAME],
  run: (cli) =>
    Effect.gen(function* () {
      const [name] = cli.args;
      // Reject a bad name before asking for a hidden value.
      yield* cliSync(() => validateSecretName(name));
      const value = yield* enterValue(cli.values.stdin);
      printJson(yield* request(cli, routes.putSecret, { params: { name }, body: { value } }));
    }),
});

export const secretImport = defineCommand({
  path: ["secret", "import"],
  summary: "Import secrets from a UTF-8 env file",
  options: {
    replace: { type: "boolean", description: "Replace secrets with matching names." },
  },
  positionals: [{ name: "file", label: "Env file" }],
  run: (cli) =>
    Effect.gen(function* () {
      const [file] = cli.args;
      const entries = yield* readSecretImport(cli.cwd, file);
      const body = { entries, replace: cli.values.replace };
      printJson(yield* request(cli, routes.importSecrets, { body }));
    }),
});

export const secretList = defineCommand({
  path: ["secret", "list"],
  summary: "List secret names",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      printJson(yield* request(cli, routes.secrets, {}));
    }),
});

export const secretStatus = defineCommand({
  path: ["secret", "status"],
  summary: "Show secret storage status",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      printJson(yield* request(cli, routes.secretStatus, {}));
    }),
});

export const secretDelete = defineCommand({
  path: ["secret", "delete"],
  summary: "Delete a stored secret",
  options: {},
  positionals: [SECRET_NAME],
  run: (cli) =>
    Effect.gen(function* () {
      const [name] = cli.args;
      printJson(yield* request(cli, routes.deleteSecret, { params: { name } }));
    }),
});
