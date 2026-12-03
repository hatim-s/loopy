import { chmod, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeBoundary, isTerminalRun, routes } from "@loopy/contract";
import { Effect } from "effect";
import type { Json } from "loopy";
import { Runtime } from "../../../packages/loopy/_tests_/acceptance/runtime";
import { qualityTestRoot } from "../../../packages/runtime/_tests_/fixtures/quality-test-root";
import { onCleanup, runScoped } from "../../../packages/runtime/_tests_/fixtures/test-scope";
import { until } from "../../../packages/runtime/_tests_/fixtures/wait";
import { agentIds, makeFixture, skills, workflowAgentId } from "./examples";

export const approvedPush = "ssh://git@github.com/unify-apps/uacode.git";

export const assetPath = "configs/platform-features/ai-agents/asset-repository/offline.json";

export const largeMarker = "Offline synchronization fixture";

export async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
}

export async function script(path: string, text: string) {
  await write(path, text);
  await chmod(path, 0o700);
}

export async function workflowFixture() {
  const root = qualityTestRoot("workflow-examples", { outsideCheckout: true });
  const repository = join(root, "uacode");
  const source = join(root, "www");
  const remote = join(root, "origin.git");
  const rogue = join(root, "rogue.git");
  const bin = join(root, "bin");
  const exportDirectory = join(root, "export");
  const prs = join(root, "prs.json");
  const runtime = new Runtime(root, repository);

  const env = Object.assign(runtime.env, {
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    FIXTURE: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file:ssh",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_VARIANT: "ssh",
    GIT_SSH_COMMAND: join(bin, "ssh-fixture"),
  });

  function git(cwd: string, ...args: string[]) {
    const child = Bun.spawnSync(["/usr/bin/git", ...args], { cwd, env });

    if (child.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${child.stderr.toString()}`);
    }

    return child.stdout.toString();
  }

  for (const path of [exportDirectory, source, runtime.home, join(repository, ".loopy/loopies")]) {
    await mkdir(path, { recursive: true });
  }

  await script(
    join(bin, "gh"),
    `#!${process.execPath}\n${await readFile(join(import.meta.dir, "workflow-gh.ts"), "utf8")}`,
  );
  await script(
    join(bin, "codex"),
    `#!/bin/sh
set -eu
cat >/dev/null
printf '{"offline":true}' > '${assetPath}'
printf '{"proposedFiles":["%s"],"checks":["sync-preview"]}\n' '${assetPath}'
`,
  );
  await script(
    join(bin, "ssh-fixture"),
    `#!/bin/sh
set -eu
if [ "$1" = "-o" ] && [ "$2" = "SendEnv=GIT_PROTOCOL" ]; then
  shift 2
fi
[ "$#" = "2" ]
[ "$1" = "git@github.com" ]
case "$2" in
  "git-upload-pack '/unify-apps/uacode'"|"git-upload-pack '/unify-apps/uacode.git'")
    exec /usr/bin/git upload-pack "$FIXTURE/origin.git" ;;
  "git-receive-pack '/unify-apps/uacode.git'")
    printf '%s\n' "$2" >> "$FIXTURE/receives"
    exec /usr/bin/git receive-pack "$FIXTURE/origin.git" ;;
  *) exit 92 ;;
esac
`,
  );

  for (const checkout of [repository, source]) {
    git(checkout, "init", "-b", "main");
    git(checkout, "config", "user.email", "fixture@example.invalid");
    git(checkout, "config", "user.name", "Offline Fixture");
  }

  git(root, "init", "--bare", remote);
  git(root, "init", "--bare", rogue);
  git(repository, "remote", "add", "origin", approvedPush.replace(/\.git$/, ""));
  git(repository, "config", "remote.origin.pushurl", approvedPush);
  await write(join(repository, ".gitignore"), ".loopy/\n");
  await write(join(repository, "tracked.txt"), "original\n");
  await write(
    join(repository, "scripts/platform-feature-assets/sync-t2w-assets.mjs"),
    "// offline fixture\n",
  );

  const fixture = makeFixture();

  for (const [path, body] of Object.entries(fixture.files)) {
    await write(join(repository, path), body);
  }

  git(repository, "add", ".");
  git(repository, "commit", "-m", "Offline uacode base");
  git(repository, "push", remote, "HEAD:refs/heads/main");

  async function seedSource(padding = "") {
    const canonical = `${fixture.content.get(workflowAgentId)}${padding}`;

    const files = {
      "packages/uac/docs/agent-prompt.md": canonical,
      ".claude/agents/workflow-agent.md": `<!-- BEGIN agent-prompt.md \u2014 generated, do not edit below this line -->\n${canonical}\n<!-- END agent-prompt.md -->\n`,
      ".claude/agents/solution-planner.md": `${fixture.content.get(agentIds[1])}${padding}`,
      ".claude/agents/ai-fde.md": `${fixture.content.get(agentIds[2])}${padding}`,
      ...Object.fromEntries(
        skills.map(([name]) => [
          `packages/uac/skills/${name}/SKILL.md`,
          `${fixture.content.get(name)}${padding}`,
        ]),
      ),
    };

    for (const [path, body] of Object.entries(files)) {
      await write(join(source, path), body);
    }

    git(source, "add", ".");
    git(source, "commit", "-m", "Offline www source");

    return files;
  }

  await write(prs, "{}");
  await write(join(root, "receives"), "");
  await write(join(root, "pr-writes"), "");
  onCleanup(() => Effect.runPromise(runtime.stop()));
  await runScoped(runtime.start());

  const examples = join(import.meta.dir, "../..");

  for (const entry of ["www-uacode-sync/www-uacode-sync", "uacode-asset-sync/asset-sync-pr"]) {
    await runScoped(runtime.cli("save", join(examples, `${entry}.loopy.ts`)));
  }

  async function run(name: string, input: Json) {
    const raw = await runScoped(runtime.cli("run", name, "--input-json", JSON.stringify(input)));
    const { id } = decodeBoundary(routes.startRun.response)(JSON.parse(raw));
    await until(
      `${name} run ${id} to finish`,
      async () => {
        const page = decodeBoundary(routes.runs.response)(
          await runScoped(runtime.response("/runs?limit=1")),
        );

        const latest = page.runs[0];

        return latest?.id === id && isTerminalRun(latest.status);
      },
      { timeoutMs: 90_000, intervalMs: 500 },
    );

    return runScoped(runtime.snapshot(id));
  }

  return {
    repository,
    remote,
    rogue,
    source,
    root,
    prs,
    git,
    seedSource,
    run,
    receives: () => readFile(join(root, "receives"), "utf8"),
    prWrites: () => readFile(join(root, "pr-writes"), "utf8"),
    leftovers: async () => [
      ...(await readdir(root)).filter((name) => name.startsWith("uacode-loopy-")),
      ...(await readdir(repository)).filter((name) => name.startsWith(".loopy-www-")),
      ...(await readdir(join(repository, ".git"))).filter((name) => name.startsWith(".loopy-www-")),
    ],
    asset: { repository, exportDirectory, assets: [{ assetClass: "fixture", assetId: "123" }] },
    www: { repository, dryRun: false },
  };
}
