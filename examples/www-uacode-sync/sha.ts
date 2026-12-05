export const GIT_SHA_PATTERN = "[0-9a-f]{40}";

const gitShaPattern = new RegExp(`^${GIT_SHA_PATTERN}$`);

export function isGitSha(value: string): boolean {
  return gitShaPattern.test(value);
}
