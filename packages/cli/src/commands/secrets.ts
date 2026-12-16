import { MAX_SECRET_VALUE_BYTES, routes, secretValueSchema } from "@loopy/contract";
import { validateSecretName } from "@loopy/core";
import { Effect, Schema } from "effect";
import { request } from "../client";
import { defineCommand } from "../command";
import { CliError, cliSync } from "../errors";
import { printJson } from "../output";
import { readSecret } from "../secret-entry";
import { readSecretImport } from "../secret-import";

const SECRET_NAME = { name: "name", label: "Secret name" } as const;

const isSecretValue = Schema.is(secretValueSchema);

export const secretsSet = defineCommand({
  path: ["secrets", "set"],
  summary: "Store or replace a secret privately",
  options: {
    stdin: { type: "boolean", description: "Read the value from piped stdin instead of a prompt." },
  },
  positionals: [SECRET_NAME],
  run: (cli) =>
    Effect.gen(function* () {
      const [name] = cli.args;
      // Reject a bad name before asking for a hidden value.
      yield* cliSync(() => validateSecretName(name));
      const value = yield* readSecret(cli.values.stdin);

      if (!isSecretValue(value)) {
        return yield* new CliError({
          message: `A secret must be nonempty text with no NUL bytes within ${MAX_SECRET_VALUE_BYTES / 1024} KiB.`,
        });
      }

      printJson(yield* request(cli, routes.putSecret, { params: { name }, body: { value } }));
    }),
});

export const secretsImport = defineCommand({
  path: ["secrets", "import"],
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

export const secretsList = defineCommand({
  path: ["secrets", "list"],
  summary: "List secret names",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      printJson(yield* request(cli, routes.secrets, {}));
    }),
});

export const secretsStatus = defineCommand({
  path: ["secrets", "status"],
  summary: "Show secret storage status",
  options: {},
  positionals: [],
  run: (cli) =>
    Effect.gen(function* () {
      printJson(yield* request(cli, routes.secretStatus, {}));
    }),
});

export const secretsRemove = defineCommand({
  path: ["secrets", "remove"],
  summary: "Delete a stored secret",
  options: {},
  positionals: [SECRET_NAME],
  run: (cli) =>
    Effect.gen(function* () {
      const [name] = cli.args;
      printJson(yield* request(cli, routes.deleteSecret, { params: { name } }));
    }),
});
