import type { DashboardReader } from "@loopy/contract";
import type { Store } from "@loopy/core";
import { Effect } from "effect";
import { canonicalPath, SecretStore, workspaceRefusal } from "../os";
import { GenerationError, makeService, ServiceError, WorkspaceError } from "../service";
import { Registry } from "./registry";
import { generateCommand } from "./typegen/generate";

export function makeLocalService(options: {
  home: string;
  store: Store & DashboardReader;
  registry?: Registry;
  secretStore?: SecretStore;
}) {
  let cached = options.registry;
  const secrets = options.secretStore ?? new SecretStore(options.home);

  const registry = Effect.suspend(() => {
    if (cached !== undefined) {
      return Effect.succeed(cached);
    }

    return Registry.make(options.home, secrets).pipe(
      Effect.tap((opened) =>
        Effect.sync(() => {
          cached = opened;
        }),
      ),
    );
  });

  return makeService({
    store: options.store,
    registry: () => registry,
    canonicalWorkspace: (workspace) =>
      Effect.try({
        try: () => canonicalPath(workspace),
        catch: (cause) => new WorkspaceError({ cause }),
      }),
    runWorkspace: (workspace, mode) =>
      Effect.try({
        try: () => ({
          canonical: canonicalPath(workspace),
          refusal: workspaceRefusal(workspace, { mode, loopyHome: options.home }),
        }),
        catch: (cause) => new WorkspaceError({ cause }),
      }).pipe(
        Effect.flatMap(({ canonical, refusal }) =>
          refusal === undefined
            ? Effect.succeed(canonical)
            : Effect.fail(new ServiceError("bad_request", refusal)),
        ),
      ),
    secrets,
    // TypeGenerationError contains raw process output. Keep it in the internal Cause.
    generateTypes: (body) =>
      generateCommand(body.binary, body.path, { name: body.name ?? undefined }).pipe(
        Effect.mapError((cause) => new GenerationError({ cause })),
      ),
  });
}

export type LocalService = ReturnType<typeof makeLocalService>;
