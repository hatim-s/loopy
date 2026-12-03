import { resolve } from "node:path";

export default function checkRoot({ repository, top }: { repository: string; top: string }) {
  if (resolve(top) !== resolve(repository)) {
    throw new Error(
      "Repository must be the checkout root. Supply the path returned by git rev-parse --show-toplevel.",
    );
  }

  return null;
}
