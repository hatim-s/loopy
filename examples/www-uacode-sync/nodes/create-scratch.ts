import { lstatSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

export default function createScratch() {
  const workspace = process.cwd();
  const gitDirectory = join(workspace, ".git");

  const parent = lstatSync(gitDirectory, { throwIfNoEntry: false })?.isDirectory()
    ? gitDirectory
    : workspace;

  return mkdtempSync(join(parent, ".loopy-www-"));
}
