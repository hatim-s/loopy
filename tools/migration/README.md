# Export a retired local cloud catalog

Stop the old Wrangler stack and take a copy of its persistence directory. From this Loopy checkout with its dependencies installed, pass the copied `--persist-to` directory (normally `.loopy/cloud/wrangler`) and a new output path. The output's parent must already exist.

```sh
bun --no-env-file tools/migration/export-cloud.ts /path/to/old/wrangler /path/to/export
```

The exporter reads the Wrangler `v3` persistence layout used at `473dc9b6` with Miniflare `4.20260730.0`. It reads local SQLite snapshots and the artifact bucket's blob files without starting the old Worker or contacting a service. Each workspace gets its own private Loopy home under `export/workspaces/<workspace>`. Keeping these homes separate preserves the original slug, revision and source owner even when different workspaces used the same slug. The exporter publishes the output after every workspace passes the current offline catalog migration preview.

Use the current Loopy CLI to check one home.

```sh
loopy --home /path/to/export/workspaces/my-workspace catalog migrate
```

The export includes the published definitions and their pinned graphs, code and parser bundles, and any source captures. Runs can use valid bundles even when the author checkout is gone. Use `--cwd` to select the local run workspace, and provide any files and executables the workflow expects. Captured source is for display and has flattened paths. Recovery from the old display-only source export or from missing or corrupt required artifacts needs the original artifacts or a manual port.

Each home's `schedules-export.json` keeps the old settings and enabled flag for reference. Loopy starts with an empty schedule store. Review the schedules before recreating any of them. Run history, receipts, credentials, and artifacts unreferenced by the published definitions stay in the old state.
