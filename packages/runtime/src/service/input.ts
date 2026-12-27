import type { Json, SavedLoopy } from "@loopy/contract";
import { secretBinding, validateGraphInput } from "@loopy/core";
import { Effect } from "effect";
import { secretFailure } from "./definition";
import { ServiceError } from "./error";
import type { SecretAdministration } from "./registry";

export const validateDefinitionInput = Effect.fn("input.validateDefinitionInput")(function* (
  saved: SavedLoopy,
  input: Json,
) {
  const result = validateGraphInput(saved.graph, input);

  if (!result.ok) {
    return yield* Effect.fail(new ServiceError("bad_request", result.error));
  }

  return result.value;
});

/**
 * A run that starts without a declared secret cannot finish, so refuse it while the caller can
 * still act. A locked keyring fails here with its own error instead of holding the run.
 */
export const requireSecrets = Effect.fn("input.requireSecrets")(function* (
  secrets: Pick<SecretAdministration, "list">,
  saved: SavedLoopy,
) {
  const declared = new Set(saved.graph.meta.secrets.map((entry) => secretBinding(entry).secret));

  if (declared.size === 0) {
    return;
  }

  const stored = new Set(yield* secrets.list().pipe(Effect.catchTag("SecretError", secretFailure)));
  const missing = [...declared].filter((name) => !stored.has(name));

  if (missing.length > 0) {
    const names = missing.join(", ");
    const commands = missing.map((name) => `loopy secret add ${name}`).join(" and ");

    return yield* Effect.fail(
      new ServiceError(
        "bad_request",
        `Loopy '${saved.graph.name}' needs ${missing.length === 1 ? "secret" : "secrets"} ${names}. Run ${commands}.`,
      ),
    );
  }
});
