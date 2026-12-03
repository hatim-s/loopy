export default function reviewPrompt({
  diff,
  input,
}: {
  diff: string;
  input: { instructions?: string };
}) {
  return `Review these changes without editing files.\n${diff}\n${input.instructions ?? "Report actionable findings."}`;
}
