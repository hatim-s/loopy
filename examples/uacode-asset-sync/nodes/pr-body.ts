import { pullRequestBody } from "../prompt";
import type { Request } from "../request";

export default function prBody({ request, files }: { request: Request; files: string[] }) {
  return pullRequestBody(request, files);
}
