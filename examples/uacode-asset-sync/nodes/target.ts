import type { Request } from "../request";

export default function target({
  request,
  id,
  time,
}: {
  request: Request;
  id: string;
  time: string;
}) {
  const date = new Date(time).toISOString().slice(0, 10).replaceAll("-", "");

  return {
    branch: `${request.branchPrefix}-${date}-${id.slice(0, 8)}`,
    worktree: `${request.repository}-loopy-${id}`,
  };
}
