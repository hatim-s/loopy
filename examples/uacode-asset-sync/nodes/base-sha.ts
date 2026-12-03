export default function baseSha({ stdout }: { stdout: string }) {
  const sha = stdout.trim().split(/\s+/)[0] ?? "";

  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    throw new Error("Origin returned an invalid base SHA. Verify the selected remote branch.");
  }

  return sha;
}
