export default function greet({ input }: { input: { name: string; enthusiastic?: boolean } }) {
  return `Hello, ${input.name}${input.enthusiastic ? "!" : "."}`;
}
