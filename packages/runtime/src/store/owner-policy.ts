import type { RunRecord } from "@loopy/core";

type OwnerIdentity = Pick<NonNullable<RunRecord["owner"]>, "pid" | "host">;

export interface SqlOwnerPolicy {
  readonly identity: OwnerIdentity;
  // An owner this process knows to be live keeps its lease however late its heartbeat.
  // The local policy recognizes only itself. Lease-only owners use () => false.
  isAlive(owner: OwnerIdentity): boolean;
}

export type SqlStoreOptions = { owner: SqlOwnerPolicy; leaseMs?: number };

/** The first millisecond at which an owner that is not alive has lost its lease. */
export function leaseExpiresAt(heartbeatAt: string, leaseMs: number): number {
  return Date.parse(heartbeatAt) + leaseMs + 1;
}
