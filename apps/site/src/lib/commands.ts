// Every command the page shows. Each name must match a command in packages/cli/src/commands.
type Command = { name: `loopy ${string}`; args?: string };

export const INSTALL = "bun add -g loopy";

export const WORKFLOW_SLUG = "cve-patch";

export const WORKFLOW_FILE = `${WORKFLOW_SLUG}.loopy.ts`;

export const COMMANDS = {
  save: { name: "loopy save", args: WORKFLOW_FILE },
  graph: { name: "loopy graph", args: WORKFLOW_SLUG },
  run: { name: "loopy run", args: WORKFLOW_SLUG },
  ui: { name: "loopy ui" },
} as const satisfies Record<string, Command>;

export const example = ({ name, args }: Command) => (args ? `${name} ${args}` : name);
