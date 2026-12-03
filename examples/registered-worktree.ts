export default function registered(input: { worktrees: { path: string }[]; path: string }) {
  return input.worktrees.some(({ path }) => path === input.path);
}
