import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { SqlOwnerPolicy } from "./owner-policy";

// A crashed daemon's PID can belong to an unrelated process after a restart, so a live PID
// proves nothing. The nonce names this process alone, and every store it opens shares it.
const PROCESS_NONCE = randomBytes(6).toString("hex");

export function localOwnerPolicy(): SqlOwnerPolicy {
  const identity = { pid: process.pid, host: `${hostname()}#${PROCESS_NONCE}` };

  return {
    identity,
    isAlive: (owner) => owner.pid === identity.pid && owner.host === identity.host,
  };
}
