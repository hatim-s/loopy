export function uacodePrUrl(url: string) {
  if (!/^https:\/\/github\.com\/unify-apps\/uacode\/pull\/\d+$/.test(url)) {
    throw new Error(
      "Could not verify the uacode pull request URL. Inspect the generated branch on GitHub.",
    );
  }

  return url;
}

export default function checkUacodePrUrl({ stdout }: { stdout: string }) {
  return uacodePrUrl(stdout.trim());
}
