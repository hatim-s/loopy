import { syncPrompt } from "../prompt";
import type { Request } from "../request";

export default function prompt({ request, base }: { request: Request; base: string }) {
  return syncPrompt(request, base);
}
