import { agents, skills, workflowAgentId } from "./assets";
import { type Files, read } from "./json-edit";

export function requiredContent(content: Map<string, string>, key: string) {
  const value = content.get(key);

  if (value === undefined) {
    throw new Error(`Source content is missing ${key}. Restore the source file before retrying.`);
  }

  return value;
}

export function sourceText(text: string, stripMaintainerComment = false): string {
  const normalized = text.replace(/\r\n/g, "\n");

  if (!stripMaintainerComment) {
    return normalized;
  }

  const marker = "\n\n<!--\nMAINTAINER NOTE";
  const start = normalized.indexOf(marker);

  if (start < 0) {
    return normalized;
  }

  const close = normalized.indexOf("-->", start);

  if (close < 0) {
    throw new Error(
      "Canonical prompt is missing its maintainer-note block. Restore the closing comment before retrying.",
    );
  }

  const end = close + 3;

  return `${normalized.slice(0, start)}${normalized.slice(end).replace(/^\n+/, "\n\n")}`;
}

export function mergeAgentInstructions(existing: string, source: string): string {
  const frontmatter = /^---\n[\s\S]*?\n---\n/;
  const sourceHeader = source.match(frontmatter)?.[0] ?? "";

  if (!sourceHeader) {
    return source;
  }

  const existingHeader = existing.match(frontmatter)?.[0] ?? sourceHeader;
  const sourceName = sourceHeader.match(/^name:\s*(.+)$/m)?.[1];
  const existingName = existingHeader.match(/^name:\s*(.+)$/m)?.[1];

  if (!sourceName || !existingName) {
    throw new Error(
      "Agent frontmatter must include a name field. Restore the source and asset names before retrying.",
    );
  }

  const mergedHeader = sourceHeader.replace(/^name:\s*.+$/m, `name: ${existingName}`);

  return `${mergedHeader}${source.slice(sourceHeader.length)}`;
}

export function sourceContents(files: Files) {
  const result = new Map<string, string>();
  const rawCanonical = sourceText(read(files, "packages/uac/docs/agent-prompt.md"));
  const canonical = sourceText(rawCanonical, true);
  const generatedAgent = read(files, ".claude/agents/workflow-agent.md");
  const begin = "<!-- BEGIN agent-prompt.md \u2014 generated, do not edit below this line -->";
  const end = "<!-- END agent-prompt.md -->";
  const beginIndex = generatedAgent.indexOf(begin);
  const endIndex = generatedAgent.indexOf(end, beginIndex + begin.length);

  if (
    beginIndex < 0 ||
    endIndex < 0 ||
    generatedAgent.slice(beginIndex + begin.length, endIndex).trim() !== rawCanonical.trim()
  ) {
    throw new Error(
      ".claude/agents/workflow-agent.md is out of sync with packages/uac/docs/agent-prompt.md. Regenerate the agent prompt before retrying.",
    );
  }

  result.set(workflowAgentId, canonical);

  for (const agent of agents.slice(1)) {
    result.set(agent.id, sourceText(read(files, agent.source)));
  }

  for (const [name] of skills) {
    result.set(name, sourceText(read(files, `packages/uac/skills/${name}/SKILL.md`)));
  }

  return result;
}
