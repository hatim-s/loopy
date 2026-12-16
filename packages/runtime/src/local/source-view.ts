import { type SourceArtifact, unavailableSource } from "@loopy/contract";
import { canonicalJson } from "@loopy/core";
import { Effect } from "effect";
import { type SecretStore, secretRedactor } from "../os";

// Source never contains runtime substitutions. Withhold a snapshot that also contains a stored secret.
export const redactSourceArtifact = (
  secretStore: Pick<SecretStore, "snapshot">,
  artifact: SourceArtifact,
) =>
  Effect.gen(function* () {
    if (artifact.status === "unavailable") {
      return artifact;
    }

    const source = canonicalJson(artifact);
    const secrets = yield* secretStore.snapshot({ repairPermissions: false });
    const redact = secretRedactor(Object.values(secrets));

    return redact(source) === source ? artifact : unavailableSource(artifact.revision, "redacted");
  });
