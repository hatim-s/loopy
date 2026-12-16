import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { defaultHome } from "@loopy/runtime/local";
import { root, runBun } from "./bun";

await runBun(["run", "build"]);

const packages = join(defaultHome(), "packages");

// The Loopy home holds run records, so a fresh one starts private to this user.
await mkdir(packages, { recursive: true, mode: 0o700 });

const staging = await mkdtemp(join(packages, ".install-"));

try {
  const archive = join(staging, "loopy.tgz");
  await runBun(["pm", "pack", "--ignore-scripts", "--filename", archive], {
    cwd: join(root, "packages/loopy"),
  });

  const hash = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(archive).arrayBuffer())
    .digest("hex");

  const snapshot = join(packages, `loopy-${hash}.tgz`);
  await rename(archive, snapshot);
  await runBun(["add", "--global", snapshot]);
  console.log(`Installed loopy globally. Ensure the directory from 'bun pm bin -g' is on PATH.`);
  console.log(`To author workflows in another project: bun add ${snapshot}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
