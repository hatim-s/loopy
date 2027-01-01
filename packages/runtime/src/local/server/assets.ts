import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

import { acceptsGzip, gzipStream } from "../../http";

type Asset = { body: Blob; type: string; cache: string; gzip?: Promise<Blob> };

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

/** Reads every regular file once so later builds cannot swap code under a running viewer. */
export function snapshotAssets(directory: string): Map<string, Asset> {
  const files = new Map<string, Asset>();

  const visit = (path: string, prefix: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) {
        continue;
      }

      const filename = join(path, entry.name);
      const key = `${prefix}${entry.name}`;

      if (entry.isDirectory()) {
        visit(filename, `${key}/`);
      } else if (entry.isFile()) {
        files.set(key, {
          body: new Blob([readFileSync(filename)]),
          cache: /^assets\/.+-[\w-]{8}\.[\w]+$/.test(key)
            ? "private, max-age=31536000, immutable"
            : "no-cache",
          type: Bun.file(filename).type,
        });
      }
    }
  };

  if (existsSync(directory)) {
    visit(directory, "");
  }

  return files;
}

export async function serveAsset(assets: Map<string, Asset>, request: Request, path: string) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const file =
    assets.get(path === "/" ? "index.html" : path.replace(/^\/+/, "")) ??
    (extname(path) === "" ? assets.get("index.html") : undefined);

  if (!file) {
    return new Response("Viewer assets are missing. Run bun run build first.", { status: 404 });
  }

  // Compress each pinned asset once, on demand.
  const gzip = file.body.size >= 1024 && /\.(js|css|svg|html)$/i.test(path) && acceptsGzip(request);

  let body = file.body;

  if (gzip) {
    file.gzip ??= new Response(gzipStream(file.body)).blob();
    body = await file.gzip;
  }

  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      ...(gzip && { "Content-Encoding": "gzip" }),
      "Content-Length": String(body.size),
      Vary: "Accept-Encoding",
      "Content-Type": file.type,
      "Cache-Control": file.cache,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    },
  });
}
