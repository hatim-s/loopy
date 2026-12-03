import { validateInput } from "../publication";
import { sourceFiles, targetFiles } from "../sync";

export default function options({ input }: { input: Parameters<typeof validateInput>[0] }) {
  return { ...validateInput(input), sourceFiles, targetFiles };
}
