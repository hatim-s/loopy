export default function refPath({ branchName }: { branchName: string }) {
  return encodeURIComponent(branchName);
}
