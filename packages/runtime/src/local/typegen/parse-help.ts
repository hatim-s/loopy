import { basename } from "node:path";
import type { CommandDescriptor } from "@loopy/sdk";
import { parseFlags } from "./help-flags";
import {
  parsePositionals,
  parsePositionalToken,
  USAGE_LINE,
  usageLines,
  usageTokens,
} from "./help-usage";

type ParsedHelp = {
  descriptor: CommandDescriptor;
  warnings: string[];
};

function hasMultipleUsageForms(lines: string[], prefix: string): boolean {
  const usageIndex = lines.findIndex((line) => USAGE_LINE.test(line));

  if (usageIndex < 0) {
    return false;
  }

  for (let index = usageIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? "";

    if (!line) {
      return false;
    }

    if (line.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}

function operandLayout(
  usage: string | undefined,
): Pick<CommandDescriptor, "positionalSeparator" | "revisionPaths"> {
  const separator = usage && /\[--\]\s+<(?:pathspec|path|file)>/i.exec(usage);

  if (!usage || !separator) {
    return { positionalSeparator: false };
  }

  const preceding = usageTokens(usage.slice(0, separator.index))
    .map(parsePositionalToken)
    .filter((operand) => operand !== undefined);

  if (!preceding.length) {
    return { positionalSeparator: true };
  }

  return {
    positionalSeparator: false,
    revisionPaths: preceding.every((operand) => /^revision(?:-range)?$/.test(operand.name)),
  };
}

export function parseCliHelp(binary: string, path: readonly string[], help: string): ParsedHelp {
  const normalized = help.replaceAll("\r\n", "\n").replace(/.\x08/g, "");
  const lines = normalized.split("\n");
  const warnings: string[] = [];

  if (!help.trim()) {
    throw new Error("CLI help output is empty.");
  }

  const command = [basename(binary), ...path];
  const usage = usageLines(lines);
  const positionals = parsePositionals(lines, usage);
  const flags = parseFlags(lines, warnings);

  if (hasMultipleUsageForms(lines, command.join(" "))) {
    warnings.push(
      "Multiple Usage forms found; verify positional arguments for the selected subcommand",
    );
  }

  if (!positionals.length) {
    warnings.push("No positional arguments detected; verify the generated tuple");
  }

  if (Object.values(flags).some((flag) => flag.kind !== "boolean" && !flag.repeatable)) {
    warnings.push("Help may omit which valued flags can repeat; review repeatable flag metadata");
  }

  const descriptor: CommandDescriptor = {
    key: command.join("."),
    ...operandLayout(usage.find((line) => line.trim())),
    program: binary,
    path,
    positionals,
    flags,
  };

  return { descriptor, warnings };
}
