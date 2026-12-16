# Migrate saved Loopy catalogs

Each local Loopy home has one catalog at `<home>/loopies`. A new `loopy save` registers the compiled graph there, including when its author file declares `scope: "project"`. The graph keeps its original metadata and the slug belongs to the saved canonical source path. A save from a different source needs `--replace`.

Use `loopy list` and `loopy graph <slug>` from any directory. Both read the selected home's global catalog. Use `loopy --cwd <directory> run <slug>` to choose where a run executes. Without `--cwd`, the run uses the current directory. New schedules use that same directory selection. Existing schedules keep their recorded workspace keys, which may be the project root. To manage one, pass its recorded workspace with `--cwd`. You can disable or remove a schedule even after that directory or its definition has been deleted.

## Preview and apply

Choose the same Loopy home that contains the old definitions and their bundles. The default is `~/.loopy`, with `LOOPY_HOME` or `--home` available for a different home. Start with a preview. Omit the slug to inspect every entry in the selected catalog.

```sh
loopy catalog migrate
loopy catalog migrate <slug> --apply

loopy catalog migrate --project /path/to/project
loopy catalog migrate <slug> --project /path/to/project --apply
```

Without `--project`, the command selects entries already in the global catalog. `--project` selects one project root containing `.loopy/loopies` and copies its registrations to the global catalog. Both operations default to preview. The command works offline. It verifies compiled artifacts and copies private source captures when available. Source reads still apply the home's secret redaction. It starts no daemon, evaluates no author source, and queues no runs. Stop the old daemon before switching builds. The foreground daemon acquires the home lock before opening or upgrading its database. If you want schedules paused during the change, keep the daemon stopped until you finish the import and checks.

A report gives each migration's status and its original and current revisions. `would_migrate` means validation passed. `unchanged` means the same source and revision are already registered. `would_repair` means a verified graph pin can be recreated from the saved graph. An apply may succeed for some slugs and report `blocked` or `conflict` for others. The command exits nonzero if any entry is blocked or conflicts. Read the entry messages, fix the cause, and retry by slug.

- Current version 3 entries keep their revision. The migration handles early version 3 graphs with a warnings field and version 2 graphs with older command defaults. A schedule that omitted its time zone keeps the historical UTC default. An updated graph gets a new revision, and runs pinned to the old revision still read the original graph. Migration verifies graph hashes and bundle bytes before updating a registration.
- A missing author file is fine when the saved graph and every referenced bundle can be verified. An existing captured source stays pinned. The migration also carries it forward to the updated revision when it is available. Restore missing or corrupt bundles from the original home, or port and save the source with the current SDK. Earlier registrations without a supported compiled graph need a source port. To reuse a slug held by one of these entries, back up its registration outside `<home>/loopies` before saving the port.
- A project import does not overwrite a global entry owned by another source or pointing to a different revision. An old global entry of the same slug must be upgraded first. Review the owners before choosing a new slug or explicitly saving a different revision.
- Some early bundled parsers accepted a separate input argument (`parse.input`). If the migration identifies one, port the parser and its author file together to the current single-argument parser API, then save the new definition. The report names the affected nodes.
- Legacy project files stay on disk as inputs for explicit imports.
- Secrets, schedule records, run history, and receipts stay in the selected home. A copy of only the catalog and compiled artifacts is enough for a migration rehearsal. It does not transfer secrets or database state to a different home.

After applying an import, run `loopy graph <slug>` from an unrelated directory to verify the registration. You can check the revision of an existing run with `loopy inspect <run-id>`.

## Rebind existing schedules

Schedules created before the global catalog recorded a workspace and slug. When one is next due, Loopy disables it and records a failure asking you to verify the intended global definition and save the schedule again. This also applies after a successful project import, because the old schedule contains no source identity. The schedule keeps its input, cron, time zone, and workspace.

Review existing rows in the dashboard's Schedules view. Import or save each intended definition, then save its schedule again using the recorded workspace and settings.

```sh
loopy --cwd /recorded/workspace schedule <slug> --cron '<cron>' --tz '<zone>' --input-json '<json>'
```

Saving a schedule binds it to the global registration's canonical source path. It follows new revisions from that source. If `loopy save --replace` transfers the slug to another source, firing disables the schedule until you rebind it. The enable toggle only changes whether the schedule is due to fire. Remove the legacy unbound handling once every retained local schedule has been resaved or removed.

## Roll back a slug

```sh
loopy catalog rollback <slug>
loopy catalog rollback <slug> --apply
```

Each applied migration writes a private backup under `<home>/catalog-migration` before it updates the global registration. Rollback restores the previous global file, or removes the imported global file if the slug was new. It checks the current file against the migration result and refuses to overwrite a later save. Rollback keeps graph, bundle, and source pins so runs created after migration can still read their revisions. A repeated migration is safe, including after an interrupted write. Current writers hold an operating-system lock that releases when the process exits. After an interrupted save or migration, repeat the command. When switching from the old build, stop its daemon and let its outstanding saves finish before starting the new build.
