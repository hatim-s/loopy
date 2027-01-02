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

    const secrets = Object.values(yield* secretStore.snapshot({ repairPermissions: false }));

    if (secrets.length === 0) {
      return artifact;
    }

    const source = canonicalJson(artifact);

    return secretRedactor(secrets)(source) === source
      ? artifact
      : unavailableSource(artifact.revision, "redacted");
  });
