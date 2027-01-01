import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { encodeBoundary, putLoopyBodySchema } from "@loopy/contract";
import { revision } from "@loopy/core";
import { Registry } from "@loopy/runtime/local";
import { Effect } from "effect";
import { serveHttp } from "../../runtime/_tests_/fixtures/http-server";
import { serviceFixture } from "../../runtime/_tests_/fixtures/server";
import { compileOrThrow } from "./fixtures/compile";

function artifactState(paths: string[]) {
  return paths.map((path) => {
    const { ino, mtimeMs, ctimeMs, size, mode } = statSync(path);

    return { ino, mtimeMs, ctimeMs, size, mode };
  });
}

test("compiled save route verifies artifacts, stores private bundles and returns only GraphView", async () => {
  const { f, service, store } = await serviceFixture("compiled-save");
  const source = join(f.cwd, "compiled.ts");
  await Bun.write(
    source,
    `import {loopy,code} from "@hatimcodes/loopy"; export default loopy("compiled-save", {input:{},run:()=>code("answer",{in:{},out:{kind:"value",type:"number"},module:"./answer.ts"})});`,
  );
  await Bun.write(
    join(f.cwd, "answer.ts"),
    'throw new Error("Must not execute while saving."); export default () => 42;',
  );
  const result = await compileOrThrow(source);

  const body = {
    source: { path: source, workspace: f.cwd },
    replace: true,
    graph: result.graph,
    revision: result.revision,
    bundles: result.bundles,
  };

  const { request } = serveHttp({ service, store, cwd: f.cwd });

  const put = (payload: typeof body) =>
    request("/loopies/compiled-save", {
      method: "PUT",
      body: JSON.stringify(encodeBoundary(putLoopyBodySchema)(payload)),
    });

  expect((await put({ ...body, revision: "0".repeat(64) })).status).toBe(400);
  expect((await put({ ...body, bundles: [] })).status).toBe(400);

  const forged = {
    ...body,
    bundles: body.bundles.map((bundle) => ({
      ...bundle,
      bytes: new TextEncoder().encode("changed"),
    })),
  };

  expect((await put(forged)).status).toBe(400);
  const response = await put(body);
  expect(response.status).toBe(200);
  const serialized = JSON.stringify(await response.json());
  expect(serialized).not.toMatch(/"(?:bytes|bundleHash|source|revision)":/);
  const registry = await Effect.runPromise(Registry.make(f.home));
  const saved = await Effect.runPromise(registry.get("compiled-save"));

  if (saved === null) {
    throw new Error("Expected the saved loopy.");
  }

  const pathsFor = (hash: string) => [
    join(registry.globalDirectory, "compiled-save.json"),
    registry.graphPath(hash),
    ...saved.bundles.map((bundle) => registry.bundlePath(bundle.bundleHash)),
  ];

  const paths = pathsFor(saved.revision);

  const before = artifactState(paths);
  expect((await put(body)).status).toBe(200);
  expect(await Effect.runPromise(registry.get("compiled-save"))).toEqual(saved);
  expect(artifactState(paths)).toEqual(before);
  expect((await put(forged)).status).toBe(400);
  const globalGraph = { ...body.graph, meta: { ...body.graph.meta, scope: "global" as const } };

  const globalBody = {
    ...body,
    graph: globalGraph,
    revision: await revision(globalGraph),
    source: { ...body.source, path: `${source}-global` },
  };

  expect((await put({ ...globalBody, replace: false })).status).toBe(409);
  expect(existsSync(registry.graphPath(globalBody.revision))).toBe(false);
  expect(artifactState(paths)).toEqual(before);
  expect((await put(globalBody)).status).toBe(200);

  const globalPaths = pathsFor(globalBody.revision);
  const globalBefore = artifactState(globalPaths);
  expect((await put(globalBody)).status).toBe(200);
  expect(artifactState(globalPaths)).toEqual(globalBefore);
  expect(await Effect.runPromise(registry.get("compiled-save"))).toMatchObject({
    source: globalBody.source.path,
    revision: globalBody.revision,
  });

  for (const stored of [body, globalBody]) {
    expect(await Effect.runPromise(registry.revisionGraph(stored.revision))).toEqual(stored.graph);
    expect(statSync(registry.graphPath(stored.revision)).mode & 0o777).toBe(0o600);
  }

  expect(saved.revision).toBe(result.revision);
  expect(saved.bundles).toEqual(
    result.bundles.map(({ nodeId, bundleHash }) => ({ nodeId, bundleHash })),
  );

  for (const bundle of result.bundles) {
    const path = registry.bundlePath(bundle.bundleHash);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(bundle.bytes);
  }
});
