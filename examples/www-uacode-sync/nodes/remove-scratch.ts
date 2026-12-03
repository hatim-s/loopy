import { rmSync } from "node:fs";

export default function removeScratch({ scratch }: { scratch: string }) {
  rmSync(scratch, { recursive: true, force: true });

  return null;
}
