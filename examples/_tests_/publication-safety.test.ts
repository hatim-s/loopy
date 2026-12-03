import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { workflowAgentId } from "./fixtures/examples";
import { script, workflowFixture, write } from "./fixtures/workflows";

test("a worktree registered by a competitor after reservation keeps its local edits", async () => {
  const fixture = await workflowFixture();
  const { git, remote, repository, root } = fixture;
  const remoteRefs = git(remote, "show-ref");

  await script(
    join(root, "bin/git"),
    `#!/bin/sh
set -eu
if [ "$1" = worktree ] && [ "$2" = add ]; then
  previous=
  path=
  for arg do
    path="$previous"
    previous="$arg"
  done
  /usr/bin/git worktree add --detach --lock --reason offline-competitor "$path" "$previous"
  printf 'foreign user edit\\n' > "$path/tracked.txt"
  printf '%s' "$path" > "$FIXTURE/foreign-worktree"
fi
exec /usr/bin/git "$@"
`,
  );

  const blocked = await fixture.run("uacode-asset-sync", fixture.asset);
  const foreign = await readFile(join(root, "foreign-worktree"), "utf8");

  assert.equal(blocked.run.status, "failed", JSON.stringify(blocked.run));
  assert.match(JSON.stringify(blocked.run), /already (exists|registered)/);
  assert.equal(await readFile(join(foreign, "tracked.txt"), "utf8"), "foreign user edit\n");
  assert.ok(git(repository, "worktree", "list", "--porcelain").includes(`worktree ${foreign}\n`));
  assert.match(git(repository, "worktree", "list", "--porcelain"), /locked offline-competitor/);
  assert.equal(git(remote, "show-ref"), remoteRefs);
  assert.equal(await fixture.prWrites(), "");
}, 120_000);

test("changes to scratch after snapshot and plan persistence cannot reach publication", async () => {
  const fixture = await workflowFixture();
  const { git, remote, repository, root } = fixture;
  await fixture.seedSource();
  const remoteRefs = git(remote, "show-ref");

  await script(
    join(root, "bin/git"),
    `#!/bin/sh
set -eu
/usr/bin/git "$@"
if [ "$1" = hash-object ] && [ -f "$FIXTURE/tamper-snapshot" ]; then
  for path do
    if [ "$path" = packages/uac/docs/agent-prompt.md ]; then
      printf 'tampered source\\n' > "$path"
      exit 0
    fi
  done
fi
`,
  );

  const marker = join(root, "tamper-snapshot");
  await write(marker, "");
  const badSnapshot = await fixture.run("www-uacode-sync", { ...fixture.www, dryRun: true });
  assert.equal(badSnapshot.run.status, "failed", JSON.stringify(badSnapshot.run));
  assert.match(JSON.stringify(badSnapshot.run), /Pinned snapshot file .* changed after download/);
  await Bun.file(marker).delete();

  const hooks = join(root, "hooks");
  const path = `configs/platform-features/ai-agents/asset-repository/ai_agent/${workflowAgentId}.json`;
  await script(
    join(hooks, "post-checkout"),
    `#!/bin/sh
set -eu
/usr/bin/git -C "$FIXTURE/uacode" status --porcelain --untracked-files=all > "$FIXTURE/status-at-checkout"
for edits in "$FIXTURE/uacode"/.git/.loopy-www-*/.git/edits/*; do
  file="$edits/${path}"
  if [ -f "$file" ]; then
    printf '{"tampered":true}\\n' > "$file"
    exit 0
  fi
done
exit 71
`,
  );
  git(repository, "config", "core.hooksPath", hooks);
  const badPlan = await fixture.run("www-uacode-sync", fixture.www);

  assert.equal(badPlan.run.status, "failed", JSON.stringify(badPlan.run));
  assert.match(JSON.stringify(badPlan.run), /Staged file .* differs from the recorded sync plan/);
  assert.equal(await readFile(join(root, "status-at-checkout"), "utf8"), "");
  assert.equal(git(remote, "show-ref"), remoteRefs);
  assert.equal(await fixture.receives(), "");
  assert.equal(await fixture.prWrites(), "");
  assert.deepEqual(await fixture.leftovers(), []);
}, 180_000);
