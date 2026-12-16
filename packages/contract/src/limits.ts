// Request body ceiling for the local HTTP daemon. Saves carry compiled bundles, so this exceeds
// the per-artifact limits it wraps.
export const LOCAL_MAX_REQUEST_BYTES = 64 * 1024 * 1024;

// Every page and snapshot list shares this cap, so a full list can be told from a truncated one.
export const PAGE_LIMIT = 200;

export const DEFAULT_PAGE_SIZE = 50;
