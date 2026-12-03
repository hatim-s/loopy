import type { Json } from "loopy";

type Snapshot = { diff: string; status: Json };

export default function checkPreview({ before, after }: { before: Snapshot; after: Snapshot }) {
  if (
    before.diff !== after.diff ||
    JSON.stringify(before.status) !== JSON.stringify(after.status)
  ) {
    throw new Error("Preview changed the source checkout. Inspect it before continuing.");
  }

  return null;
}
