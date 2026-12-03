import { type Snapshot, snapshotFiles } from "../snapshot";
import { planSync } from "../sync";

export default function plan(input: {
  branchName: string;
  sourceSha: string;
  source: Snapshot;
  target: Snapshot;
}) {
  const { branchName, sourceSha, source, target } = input;
  const changes = planSync(snapshotFiles(source), snapshotFiles(target), sourceSha);

  return {
    branchName: `chore/www-agent-assets-${sourceSha.slice(0, 8)}-${branchName.replaceAll(/[^a-zA-Z0-9-]/g, "-")}`,
    changed: changes.map(({ path }) => path),
    changes,
  };
}
