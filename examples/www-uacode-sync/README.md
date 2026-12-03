# Sync www agent assets to uacode

This loopy copies the three www agent prompts and nine UAC skills into uacode JSON assets. It pins GitHub source and target refs to immutable SHAs, downloads each pinned file into a private run directory, and computes changes with pure functions. Durable outputs contain paths and metadata. The workflow removes snapshot and edit files when it finishes.

Workflow Agent instructions come from `packages/uac/docs/agent-prompt.md`. Its generated block in `.claude/agents/workflow-agent.md` must match. Maintainer-only comments are stripped. Planner and AI FDE prompts come from their `.claude/agents` files; skills come from `packages/uac/skills/<name>/SKILL.md`.

The transforms preserve existing agent names, unrelated fields, export versions and JSON layout. They synchronize standalone and embedded skill bodies, add missing manifest registrations and bump each affected feature's patch release once. Mismatched standalone and embedded skill versions fail validation.

The workflow needs Git, Bun and `gh` authenticated for both private repositories, plus a local uacode checkout whose origin is `unify-apps/uacode`. It leaves local edits in that checkout alone. Git publication uses your configured Git identity and credentials.

`repository` must be absolute. Optional `sourceRef` defaults to `main`; `targetBranches` is a comma-separated list, defaulting to `main,uat`. Each branch's JSON result lists the pinned base, generated branch, changed files and PR URL. There is no standalone helper CLI or patch-directory mode.

Preview reads remote content, computes the proposed files and validates any existing generated branch. Unchanged snapshots return before PR lookup or branch verification. Preview uses temporary snapshots and skips fetches, worktrees, checkout edits, commits, pushes and PR changes.

Apply fetches the pinned commits and creates a detached sibling worktree per changed target. Each file copy, diff check, stage, commit, push and PR operation is its own command. The workflow reserves the worktree path before checkout and releases it in a `finally_` node, including when a post-checkout hook fails. The push requires exactly one effective origin push URL for unify-apps/uacode and uses that verified destination. Read commands retry nonzero exits up to three attempts with a two-minute timeout. Write commands use one attempt and a ten-minute timeout. An interrupted activation can leave its worktree until resumed; inspect the recorded path before manually cleaning up a cancelled run.

Each target has a stable generated branch and can reuse a single open sync PR across source changes. Before updating a branch, Loopy verifies the exact target in its commit metadata and recomputes the recorded source/base transformation. It compares the planned paths and blob SHAs with one GitHub comparison response, even if the branch has no open PR. Legacy PR heads without target metadata can be reused for alphanumeric targets such as `main` and `uat`. Ambiguous legacy names, manual edits, unknown metadata, duplicate PRs and incomplete comparison responses stop publication. The push requires the observed remote head to match and preserves its ancestry. Equal trees skip the commit and push, while refreshing PR text. Unchanged snapshots skip publication entirely.

`sync.ts` contains only source validation, agent/skill mapping, release updates and PR text. `json-edit.ts` patches an in-memory file snapshot while retaining JSON formatting. `publication.ts` validates input and GitHub metadata. `github.ts` owns GitHub reads. `verify.ts` verifies generated branches against planned blob hashes. The loopy owns publication. GitHub API calls are reads; publication uses Git and `gh pr create` or `gh pr edit`.

Helper tests live in `examples/_tests_/helpers.test.ts`. Run `bun test ./examples/_tests_`. Pure fixtures cover JSON preservation, registrations, release versions and generated-branch metadata. The workflow tests use disposable Git repositories and a fake GitHub CLI, SSH transport and Codex. They exercise large snapshots and edits, target ownership, push URL pinning and worktree cleanup.
