import { ASSET_ROOT, agents, MANIFEST_ROOT, skills, workflowAgentId } from "./assets";
import {
  appendRegistration,
  type Files,
  isObject,
  type JsonObject,
  read,
  readJson,
  object as requireObject,
  string as requireString,
  writeJson,
} from "./json-edit";
import { mergeAgentInstructions, requiredContent, sourceContents } from "./prompts";
import { affectedFeatures, bumpReleases } from "./releases";
import { GIT_SHA_PATTERN } from "./sha";

export { sourceFiles, targetFiles } from "./assets";

export { sourceText } from "./prompts";

const sourceHeaderPattern = new RegExp(`^Loopy-www-source: (${GIT_SHA_PATTERN})$`, "m");

const baseHeaderPattern = new RegExp(`^Loopy-uacode-base: (${GIT_SHA_PATTERN})$`, "m");

export function applyAssetSync(files: Files, content: Map<string, string>, sourceSha: string) {
  const before = { ...files };

  for (const agent of agents) {
    syncAgent(files, content, agent.id);
    appendRegistration(files, `${MANIFEST_ROOT}/${agent.manifest}`, "ai_agent", {
      assetClass: "ai_agent",
      assetId: agent.id,
      assetName: agent.name,
    });
  }

  for (const [name, id] of skills) {
    syncSkill(files, content, name, id);
    appendRegistration(files, `${MANIFEST_ROOT}/text-to-workflow-assets.json`, "e_skill_ai_agent", {
      assetClass: "e_skill_ai_agent",
      assetId: id,
    });
  }

  const changed = () => Object.keys(files).filter((path) => files[path] !== before[path]);
  bumpReleases(files, affectedFeatures(changed()), sourceSha);

  return changed();
}

function syncAgent(files: Files, content: Map<string, string>, id: string) {
  const path = `${ASSET_ROOT}/ai_agent/${id}.json`;
  const asset = readJson(files, path);
  const entity = requireObject(asset.aiAgentEntity, `${path}.aiAgentEntity`);
  const properties = requireObject(entity.properties, `${path}.properties`);
  const instructions = requireString(properties.instructions, `${path}.instructions`);
  properties.instructions = mergeAgentInstructions(instructions, requiredContent(content, id));
  writeJson(files, path, asset);
}

function syncSkill(files: Files, content: Map<string, string>, name: string, id: string) {
  const path = `${ASSET_ROOT}/e_skill_ai_agent/${id}.json`;
  const asset = readJson(files, path);
  const properties = requireObject(asset.properties, `${path}.properties`);
  requireString(properties.skill, `${path}.skill`);
  properties.skill = requiredContent(content, name);
  writeJson(files, path, asset);
  syncEmbeddedSkill(files, asset, name, id, content);
}

function syncEmbeddedSkill(
  files: Files,
  standalone: JsonObject,
  name: string,
  id: string,
  content: Map<string, string>,
) {
  const path = `${ASSET_ROOT}/ai_agent/${workflowAgentId}.json`;
  const asset = readJson(files, path);

  if (!Array.isArray(asset.skills)) {
    throw new Error(
      `Workflow Agent asset has no skills array: ${path}. Restore the exported skills before retrying.`,
    );
  }

  const match = asset.skills
    .map((item) => requireObject(item, path))
    .find((item) => isObject(item.skillEntity) && item.skillEntity.id === id);

  if (!match) {
    throw new Error(
      `Workflow Agent is missing embedded skill ${id}. Restore the embedded skill before retrying.`,
    );
  }

  const entity = requireObject(match.skillEntity, path);

  if (standalone.version !== entity.version) {
    throw new Error(
      `Standalone and embedded skill versions differ for ${id}. Export matching versions before retrying.`,
    );
  }

  requireObject(entity.properties, path).skill = requiredContent(content, name);
  writeJson(files, path, asset);
}

export function planSync(source: Files, target: Files, sourceSha: string) {
  const next = { ...target };

  return applyAssetSync(next, sourceContents(source), sourceSha).map((path) => ({
    path,
    contents: read(next, path),
  }));
}

export function syncCommitMessage(sourceSha: string, baseSha: string, target?: string) {
  const legacy = `Sync www agent assets from ${sourceSha.slice(0, 12)}\n\nLoopy-www-source: ${sourceSha}\nLoopy-uacode-base: ${baseSha}`;

  return target === undefined ? legacy : `${legacy}\nLoopy-uacode-target: ${target}`;
}

export function syncMetadata(message: string) {
  const source = message.match(sourceHeaderPattern)?.[1];
  const base = message.match(baseHeaderPattern)?.[1];
  const target = message.match(/^Loopy-uacode-target: ([A-Za-z0-9][A-Za-z0-9._/-]*)$/m)?.[1];

  if (!source || !base || message.trim() !== syncCommitMessage(source, base, target)) {
    throw new Error(
      "Refusing to update an unrecognized sync branch commit. Review its edits manually.",
    );
  }

  return { source, base, target };
}

export function pullRequestBody(source: string, base: string, paths: string[]) {
  return [
    `Syncs www source commit ${source} into uacode base ${base}.`,
    "",
    "Checks: pure asset validation, git diff --check.",
    "",
    "Changed paths:",
    ...paths.map((path) => `- ${path}`),
  ].join("\n");
}
