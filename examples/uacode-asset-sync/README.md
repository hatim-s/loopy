# Uacode asset sync

This loopy asks Codex to preview or synchronize requested exported assets. Loopy checks the repository, pins the selected remote base, inspects the diff, then stages, commits, pushes and opens one PR. Codex never owns Git publication.

Require Bun, Git, Codex and authenticated `gh`. Merge [uacode#40724](https://github.com/unify-apps/uacode/pull/40724) first; the selected base must contain `scripts/platform-feature-assets/sync-t2w-assets.mjs`. Never run Gradle or Spotless for this automation.

Inputs are non-secret. `repository` and `exportDirectory` must be absolute. Each asset needs a nonempty `assetClass` and `assetId`; `assetVersion` is optional. The export directory must contain exactly one root with `CHANGESET`.

Preview checks the latest remote SHA without fetching or creating a worktree. Fetch the selected base into your checkout first and check it out before previewing. Preview uses Codex's read-only sandbox, verifies that HEAD, status and tracked diff remain unchanged, and logs the skipped writes. An extracted `exportDirectory` is required for preview. Both modes return validated `proposedFiles` and performed `checks` from Codex's final JSON message. The `files` list contains actual changes and is empty for preview.

Apply with `"dryRun":false` in the JSON input. Loopy fetches the exact selected SHA, creates a uniquely named detached sibling worktree, asks Codex to run preview/apply/check and dedicated Node tests when present, then verifies the same detached HEAD, unstaged changes, allowed paths and `git diff --check`. It publishes only changes within the selected asset repository and exact index. The push requires exactly one effective origin push URL for unify-apps/uacode. Git URL rewrites are resolved and the push uses that verified destination. Checks performed inside Codex remain agent-reported. No diff means no commit or PR. Loopy never merges, approves or closes PRs.

Export-directory mode needs no webhook secret. Webhook mode checks that the daemon's environment contains `UA_ASSET_EXPORT_WEBHOOK_URL` before creating a worktree. Apply can omit `exportDirectory` to request a fresh UAT export through `UA_ASSET_EXPORT_WEBHOOK_URL` in Codex's inherited environment. The prompt requires safe archive paths and deletion of temporary downloads. Do not put the webhook or signed download URL in input. Command output and stdin are retained; Codex must keep credentials and URLs out of its output and files.

Optional inputs default to:

| Input | Default |
| --- | --- |
| `feature` | `ai-agents` |
| `indexPath` | `configs/platform-features/ai-agents/platform/ai-sdlc/text-to-workflow-assets.json` |
| `base` | `main` |
| `branchPrefix` | `loopy/uacode-asset-sync` |
| `prTitle` | `Sync exported T2W assets` |

The workflow creates the detached worktree with a run-specific Git lock reason and removes only a matching registration, including when a post-checkout hook fails. Read commands retry nonzero exits up to three attempts with a two-minute timeout. Write commands use one attempt and a ten-minute timeout; Codex has a one-hour timeout. An interrupted activation can leave its worktree until resumed. Inspect the recorded path before removing a cancelled run's worktree manually.

`request.ts` validates asset identities and paths and applies defaults before repository access. The graph declares the public input fields. `prompt.ts` contains prompt text, allowed-path checks and PR body formatting. Neither spawns commands or reads files.

Helper tests live in `examples/_tests_/summary.test.ts` and `helpers.test.ts`. Run `bun test ./examples/_tests_`. They cover request validation and summary parsing. They never touch UAT or publish a real PR.
