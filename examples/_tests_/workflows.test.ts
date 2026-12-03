import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { generatedBranch } from "../www-uacode-sync/publication";
import { planSync, syncCommitMessage } from "../www-uacode-sync/sync";
import { makeFixture } from "./fixtures/examples";
import {
  approvedPush,
  assetPath,
  largeMarker,
  script,
  workflowFixture,
  write,
} from "./fixtures/workflows";

test("publishes and rechecks large edits for distinct targets and refuses an ambiguous legacy head", async () => {
  const fixture = await workflowFixture();
  const { repository, remote, source, git } = fixture;
  const sourceBodies = await fixture.seedSource(`\n${`${largeMarker}\n`.repeat(3400)}`);
  const sourceSha = git(source, "rev-parse", "HEAD").trim();
  const base = git(remote, "rev-parse", "refs/heads/main").trim();
  const edits = planSync(sourceBodies, makeFixture().files, sourceSha);

  assert.equal(Object.keys(sourceBodies).length, 13);
  assert.ok(Object.values(sourceBodies).every((body) => Buffer.byteLength(body) >= 100_000));
  assert.ok(
    edits.reduce((bytes, { contents }) => bytes + Buffer.byteLength(contents), 0) > 1024 ** 2,
  );

  const targets = ["release/a", "release-a"];

  for (const target of targets) {
    git(remote, "update-ref", `refs/heads/${target}`, base);
  }

  await write(join(repository, "tracked.txt"), "user edit\n");

  const applied = await fixture.run("www-uacode-sync", {
    ...fixture.www,
    targetBranches: targets.join(","),
  });

  assert.equal(applied.run.status, "succeeded", JSON.stringify(applied.run));
  assert.equal(JSON.stringify(applied).includes(largeMarker), false);
  assert.deepEqual(await fixture.leftovers(), []);
  const [first, second] = targets.map(generatedBranch);
  assert.ok(first && second && first !== second);

  for (const branch of [first, second]) {
    for (const { path, contents } of edits) {
      assert.equal(git(remote, "show", `refs/heads/${branch}:${path}`), contents);
    }
  }

  const beforeRefresh = await fixture.receives();

  const refreshed = await fixture.run("www-uacode-sync", {
    ...fixture.www,
    targetBranches: "release/a",
  });

  assert.equal(refreshed.run.status, "succeeded", JSON.stringify(refreshed.run));
  assert.equal(await fixture.receives(), beforeRefresh);

  const legacy = `chore/www-agent-assets-${sourceSha.slice(0, 8)}-release-a`;
  const tree = git(remote, "rev-parse", `refs/heads/${first}^{tree}`).trim();
  git(repository, "fetch", remote, `refs/heads/${first}`);

  const oldHead = git(
    repository,
    "commit-tree",
    tree,
    "-p",
    base,
    "-m",
    syncCommitMessage(sourceSha, base),
  ).trim();

  git(repository, "push", remote, `${oldHead}:refs/heads/${legacy}`);

  const legacyPr = (number: number) => [
    {
      headRefName: legacy,
      url: `https://github.com/unify-apps/uacode/pull/${number}`,
      isCrossRepository: false,
    },
  ];

  const prs = JSON.stringify({ "release/a": legacyPr(5), "release-a": legacyPr(6) });

  await write(fixture.prs, prs);
  const branches = git(remote, "show-ref");
  const writes = await fixture.prWrites();

  const refused = await fixture.run("www-uacode-sync", {
    ...fixture.www,
    targetBranches: "release-a",
  });

  assert.equal(refused.run.status, "failed");
  assert.match(
    JSON.stringify(refused.run),
    /Cannot prove the sync branch belongs to target release-a/,
  );
  assert.equal(git(remote, "show-ref"), branches);
  assert.equal(await readFile(fixture.prs, "utf8"), prs);
  assert.equal(await fixture.prWrites(), writes);
  assert.equal(await fixture.receives(), beforeRefresh);

  git(
    remote,
    "update-ref",
    `refs/heads/${second}`,
    git(remote, "rev-parse", `refs/heads/${first}`).trim(),
  );
  await write(fixture.prs, "{}");
  const copiedHead = git(remote, "show-ref");

  const wrongOwner = await fixture.run("www-uacode-sync", {
    ...fixture.www,
    targetBranches: "release-a",
  });

  assert.equal(wrongOwner.run.status, "failed");
  assert.match(
    JSON.stringify(wrongOwner.run),
    /Cannot prove the sync branch belongs to target release-a/,
  );
  assert.equal(git(remote, "show-ref"), copiedHead);
  assert.equal(await fixture.prWrites(), writes);
  assert.equal(await readFile(fixture.prs, "utf8"), "{}");
  assert.equal(git(repository, "status", "--porcelain"), " M tracked.txt\n");
  assert.deepEqual(await fixture.leftovers(), []);
}, 300_000);

test("checks every effective push URL and pins a one-time rewrite to the approved destination", async () => {
  const fixture = await workflowFixture();
  const { repository, remote, rogue, git } = fixture;
  await fixture.seedSource();
  const before = git(remote, "show-ref");
  const heads = () => git(rogue, "for-each-ref", "refs/heads");

  git(repository, "config", "--add", "remote.origin.pushurl", rogue);
  const multiple = await fixture.run("uacode-asset-sync", fixture.asset);
  assert.equal(multiple.run.status, "failed");
  assert.match(JSON.stringify(multiple.run), /exactly one effective push URL/);
  assert.equal(await fixture.receives(), "");
  assert.equal(heads(), "");

  git(repository, "config", "--unset-all", "remote.origin.pushurl");
  git(repository, "config", `url.${rogue}.pushInsteadOf`, approvedPush.replace(/\.git$/, ""));
  const rewrite = await fixture.run("www-uacode-sync", fixture.www);
  assert.equal(rewrite.run.status, "failed");
  assert.match(JSON.stringify(rewrite.run), /exactly one effective push URL/);
  assert.equal(git(remote, "show-ref"), before);
  assert.equal(heads(), "");
  assert.equal(await fixture.receives(), "");
  assert.equal(await readFile(fixture.prs, "utf8"), "{}");

  git(repository, "config", "remote.origin.pushurl", "offline:publish");
  git(repository, "config", `url.${approvedPush}.insteadOf`, "offline:publish");
  git(repository, "config", `url.${rogue}.insteadOf`, approvedPush);
  assert.equal(
    git(repository, "remote", "get-url", "--push", "--all", "origin").trim(),
    approvedPush,
  );

  const pinned = await fixture.run("uacode-asset-sync", fixture.asset);
  assert.equal(pinned.run.status, "succeeded", JSON.stringify(pinned.run));
  const head = git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/loopy/").trim();
  assert.equal(git(remote, "show", `${head}:${assetPath}`), '{"offline":true}');
  assert.equal(heads(), "");
  assert.match(await fixture.receives(), /git-receive-pack/);
  assert.deepEqual(await fixture.leftovers(), []);
}, 180_000);

test("removes partially acquired worktrees while retaining pre-existing Git state", async () => {
  const fixture = await workflowFixture();
  const { repository, remote, git } = fixture;
  await fixture.seedSource();
  git(repository, "worktree", "add", "-b", "loopy/keep", join(fixture.root, "keep"));
  const worktrees = git(repository, "worktree", "list", "--porcelain");
  const branches = git(repository, "show-ref", "--heads");
  const remoteRefs = git(remote, "show-ref");
  const hooks = join(fixture.root, "hooks");

  await script(
    join(hooks, "post-checkout"),
    "#!/bin/sh\nprintf 'Offline post-checkout hook failed\\n' >&2\nexit 1\n",
  );
  git(repository, "config", "core.hooksPath", hooks);

  const asset = await fixture.run("uacode-asset-sync", fixture.asset);
  const www = await fixture.run("www-uacode-sync", fixture.www);

  for (const { run } of [asset, www]) {
    assert.equal(run.status, "failed");
    assert.match(JSON.stringify(run), /Offline post-checkout hook failed/);
  }

  assert.equal(git(repository, "worktree", "list", "--porcelain"), worktrees);
  assert.equal(git(repository, "show-ref", "--heads"), branches);
  assert.equal(git(remote, "show-ref"), remoteRefs);
  assert.equal(await fixture.receives(), "");
  assert.deepEqual(await fixture.leftovers(), []);
}, 180_000);
