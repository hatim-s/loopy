export const ASSET_ROOT = "configs/platform-features/ai-agents/asset-repository";

export const MANIFEST_ROOT = "configs/platform-features/ai-agents/platform/ai-sdlc";

export const RELEASE_RECORDS = `${ASSET_ROOT}/ENTITY_TYPE/ai_sdlc_feature_release.jsonl`;

export const workflowAgentId = "e_6aa19955aeb9ea1371af57c7";

export const agents = [
  {
    source: ".claude/agents/workflow-agent.md",
    name: "Workflow Agent",
    id: workflowAgentId,
    manifest: "text-to-workflow-assets.json",
    features: ["text-to-workflow"],
  },
  {
    source: ".claude/agents/solution-planner.md",
    name: "Solution Planner",
    id: "e_6a801aea757839657bbec2a1",
    manifest: "solution-builder-assets.json",
    features: ["solution-builder"],
  },
  {
    source: ".claude/agents/ai-fde.md",
    name: "AI FDE",
    id: "e_ai_fde_agent",
    manifest: "ai-fde-assets.json",
    features: ["solution-builder", "ai-fde"],
  },
] as const;

export const skills = [
  ["external-data-inspection", "e_6ab1053b200bf5533fd0ad0b"],
  ["automation-run-debugging", "e_6aa851442b4d71304f6477b1"],
  ["resiliency", "e_6aa801afd4d5060ea2c2ae6c"],
  ["unifyapps-data", "e_6aa7bd94c5f3d07089a31e0f"],
  ["dates-and-time", "e_6aa597e7925f613bb83a93e0"],
  ["data-transforms-and-code", "e_6aa575ddf957a5242c28bb10"],
  ["node-inputs-and-pills", "e_6aa5718b925f613bb83a2a29"],
  ["files-and-attachments", "e_6a6799038166536c4740ae9f"],
  ["performance", "e_6a5f2c12f62c9924bb176689"],
] as const;

export const sourceFiles = [
  "packages/uac/docs/agent-prompt.md",
  ...agents.map((agent) => agent.source),
  ...skills.map(([name]) => `packages/uac/skills/${name}/SKILL.md`),
];

export const targetFiles = [
  ...agents.map((agent) => `${ASSET_ROOT}/ai_agent/${agent.id}.json`),
  ...skills.map(([, id]) => `${ASSET_ROOT}/e_skill_ai_agent/${id}.json`),
  ...agents.map((agent) => `${MANIFEST_ROOT}/${agent.manifest}`),
  RELEASE_RECORDS,
];
