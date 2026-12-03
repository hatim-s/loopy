import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.FIXTURE;

if (!root) {
  throw new Error("Missing offline GitHub fixture.");
}

const args = process.argv.slice(2);

const remote = join(root, "origin.git");

const source = join(root, "www");

const prsPath = join(root, "prs.json");

const prWritesPath = join(root, "pr-writes");

type PullRequest = { headRefName: string; url: string; isCrossRepository: boolean };

function git(cwd: string, ...argv: string[]) {
  return Bun.spawnSync(["/usr/bin/git", ...argv], { cwd, env: process.env });
}

function output(cwd: string, ...argv: string[]) {
  const result = git(cwd, ...argv);

  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString();
}

function missing() {
  process.stderr.write("gh: not found (HTTP 404)\n");
  process.exit(1);
}

function api() {
  const request = args.find((arg) => arg.startsWith("repos/unify-apps/"));
  const match = request?.match(/^repos\/unify-apps\/(www|uacode)\/(.*)$/);
  const path = match?.[2];

  if (!path) {
    throw new Error("Unexpected GitHub API request.");
  }

  const repo = match[1] === "www" ? source : remote;

  if (path.startsWith("git/ref/heads/")) {
    const ref = decodeURIComponent(path.slice("git/ref/heads/".length));
    const result = git(repo, "rev-parse", "--verify", `refs/heads/${ref}`);

    if (result.exitCode !== 0) {
      missing();
    }

    return result.stdout.toString();
  }

  if (path.startsWith("contents/")) {
    const [file, sha] = path.slice("contents/".length).split("?ref=");

    return output(repo, "show", `${sha}:${file}`);
  }

  if (path.startsWith("git/commits/")) {
    const sha = path.slice("git/commits/".length);
    const tree = output(repo, "rev-parse", `${sha}^{tree}`).trim();
    const message = output(repo, "show", "-s", "--format=%B", sha);

    return JSON.stringify({ tree: { sha: tree }, message });
  }

  if (path.startsWith("compare/")) {
    const revisions = path.slice("compare/".length);
    const [base = "", observed = ""] = revisions.split("...");
    const names = output(repo, "diff", "--name-only", base, observed).trim().split("\n");

    const files = names.map((filename) => ({
      filename,
      status: "modified",
      sha: output(repo, "rev-parse", `${observed}:${filename}`).trim(),
    }));

    if (args.includes("--jq")) {
      if (args[args.indexOf("--jq") + 1] !== "{files: [.files[] | {filename, status, sha}]}") {
        throw new Error("Unexpected comparison field selection.");
      }

      return JSON.stringify({ files });
    }

    return JSON.stringify({
      files: files.map((file) => ({
        ...file,
        patch: output(repo, "diff", base, observed, "--", file.filename),
      })),
    });
  }

  throw new Error(`Unexpected fixture API ${path}.`);
}

async function pullRequest() {
  const option = (name: string) => args[args.indexOf(`--${name}`) + 1] ?? "";
  const base = option("base");
  const headRefName = option("head");
  const prs: Record<string, PullRequest[]> = JSON.parse(readFileSync(prsPath, "utf8"));

  if (args[1] === "list") {
    return JSON.stringify(prs[base] ?? []);
  }

  if (args[1] === "create" || args[1] === "edit") {
    appendFileSync(prWritesPath, `${JSON.stringify(args)}\n`);
  }

  if (args[1] === "create") {
    output(remote, "rev-parse", "--verify", `refs/heads/${headRefName}`);
    const number = Object.values(prs).flat().length + 1;
    const url = `https://github.com/unify-apps/uacode/pull/${number}`;
    prs[base] = [...(prs[base] ?? []), { headRefName, url, isCrossRepository: false }];
    await Bun.write(prsPath, JSON.stringify(prs));

    return url;
  }

  if (
    args[1] === "edit" &&
    Object.values(prs)
      .flat()
      .some(({ url }) => url === args[2])
  ) {
    return "";
  }

  throw new Error("Unexpected fixture PR request.");
}

switch (args[0]) {
  case "api":
    process.stdout.write(api());
    break;
  case "pr":
    process.stdout.write(await pullRequest());
    break;
  case "auth":
    break;
  default:
    throw new Error("Unexpected fixture gh command.");
}
