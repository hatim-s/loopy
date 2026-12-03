type Worktree = { path: string; locked: boolean; lockReason?: string };

export default function registration(input: {
  worktrees: Worktree[];
  path: string;
  owner: string;
}) {
  const entry = input.worktrees.find(({ path }) => path === input.path);

  if (!entry) {
    return "absent";
  }

  return entry.locked && entry.lockReason === input.owner ? "owned" : "foreign";
}
