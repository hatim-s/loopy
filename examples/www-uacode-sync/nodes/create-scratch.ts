import { mkdtempSync } from "node:fs";
import { join } from "node:path";

export default function createScratch() {
  return mkdtempSync(join(process.cwd(), ".loopy-www-"));
}
