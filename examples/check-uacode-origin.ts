export default function checkUacodeOrigin({ origin }: { origin: string }) {
  if (
    !/^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)unify-apps\/uacode(?:\.git)?$/.test(
      origin.trim(),
    )
  ) {
    throw new Error("Origin must be unify-apps/uacode on github.com. Use the correct checkout.");
  }

  return null;
}
