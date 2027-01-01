const catalog = new Map([
  ["pencil", "A pencil costs 30 cents."],
  ["notebook", "A notebook costs 200 cents."],
  ["eraser", "An eraser costs 50 cents."],
]);

export default function lookup({ context, key }: { context: string; key: string }) {
  return `${context}\n${catalog.get(key) ?? "Unknown item. Choose pencil, notebook or eraser."}`;
}
