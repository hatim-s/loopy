import { parseCommit } from "../publication";
import { syncMetadata } from "../sync";

export default function commitMetadata({ stdout }: { stdout: string }) {
  const { message, tree } = parseCommit(stdout);

  return { ...syncMetadata(message), tree };
}
