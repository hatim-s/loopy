export const readRetry = { attempts: 3, retryOnExit: true } as const;

export const readTimeout = "2m";

export const writeRetry = { attempts: 1 } as const;

export const writeTimeout = "10m";
