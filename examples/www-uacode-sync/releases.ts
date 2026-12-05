import { ASSET_ROOT, agents, RELEASE_RECORDS, skills } from "./assets";
import {
  type Files,
  isObject,
  parse,
  read,
  object as requireObject,
  string as requireString,
} from "./json-edit";

export function affectedFeatures(paths: string[]) {
  const features = new Set<string>();

  for (const path of paths) {
    const manifest = path.match(/platform\/ai-sdlc\/([\w-]+)-assets\.json$/)?.[1];

    if (manifest) {
      features.add(manifest);
    }

    for (const agent of agents) {
      if (path === `${ASSET_ROOT}/ai_agent/${agent.id}.json`) {
        for (const feature of agent.features) {
          features.add(feature);
        }
      }
    }

    if (skills.some(([, id]) => path === `${ASSET_ROOT}/e_skill_ai_agent/${id}.json`)) {
      features.add("text-to-workflow");
    }
  }

  return features;
}

export function bumpReleases(files: Files, features: Set<string>, sourceSha: string) {
  if (!features.size) {
    return;
  }

  const found = new Set<string>();

  const next = read(files, RELEASE_RECORDS)
    .split("\n")
    .map((line) => bumpRelease(line, features, found, sourceSha));

  const missing = [...features].filter((feature) => !found.has(feature));

  if (missing.length) {
    throw new Error(
      `Missing ai-sdlc release record(s): ${missing.join(", ")}. Restore the release records before retrying.`,
    );
  }

  files[RELEASE_RECORDS] = next.join("\n");
}

// BOUNDARY: Release JSONL fields are validated before selecting features and bumping versions.
function bumpRelease(line: string, features: Set<string>, found: Set<string>, sourceSha: string) {
  if (!line.trim()) {
    return line;
  }

  const record = requireObject(parse(line), "release record");
  const properties = isObject(record.properties) ? record.properties : null;
  const feature = properties?.featureId;

  if (typeof feature !== "string" || !features.has(feature) || !properties) {
    return line;
  }

  if (found.has(feature)) {
    throw new Error(
      `Duplicate ai-sdlc release record for ${feature}. Remove duplicate records before retrying.`,
    );
  }

  found.add(feature);
  const current = requireString(properties.version, feature);
  const version = current.match(/^(\d+)\.(\d+)\.(\d+)$/);

  if (!version) {
    throw new Error(
      `Expected semver release version for ${feature}, got ${current}. Correct the release version before retrying.`,
    );
  }

  properties.version = `${version[1]}.${version[2]}.${Number(version[3]) + 1}`;
  properties.message = `Sync www agent prompts and skills from ${sourceSha.slice(0, 12)}`;

  return JSON.stringify(record);
}
