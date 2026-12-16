import { resolve } from "node:path";
import { Schema } from "effect";

// Read as a file: the runtime may not import the public package, whose version the CLI reports.
const manifest = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }))(
  await Bun.file(resolve(import.meta.dir, "../../../loopy/package.json")).json(),
);

/** Fixture daemons publish the workspace's package version, which the CLI under test also reads. */
export const TEST_VERSION = manifest.version;
