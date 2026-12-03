import { parseSummary } from "../prompt";
import type { Request } from "../request";

export default function summary({ stdout, request }: { stdout: string; request: Request }) {
  return parseSummary(stdout, request);
}
