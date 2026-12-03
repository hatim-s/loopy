# @loopy/runtime

Private implementation package for OS adapters, the HTTP edge, hosts, stores, executors, the portable service and local adapters. See [AGENTS.md](../../AGENTS.md) for layer rules and ownership.

## Retained data

Local homes created before `meta.schema_version` became the only schema marker record their version in `PRAGMA user_version`. `store/schema/legacy.ts` upgrades schema 13 and 14 homes to schema 15 without dropping records or changing the epoch, adds the schedule overview index to schema 15 homes that predate it, and then resets `user_version` to 0. The frozen schema 13 and 14 fixtures under `_tests_/fixtures/sqlite/` keep that path tested.

Remove `upgradeLegacyHome` and its fixtures once no supported local home still has a non-zero `user_version`. Opening such a home after removal must keep rejecting it without resetting it.

Schema 15 stores, local homes and cloud workspace objects alike, gain the `schedule_failures` and `run_turns` tables, drop the unused `runs.next_retry_at` column and rewrite retained run and schedule event records to the schema 16 event shapes through the frozen step in `store/schema/upgrade.ts` when they open. Remove that step once no supported store still records schema 15. Opening such a store after removal must keep rejecting it without resetting it.

Schema 17 adds the schedule's source binding. Stores at schema 15 or 16 gain the nullable column on open. Existing local schedules keep their settings and workspace. See the [catalog migration guide](CATALOG-MIGRATION.md#rebind-existing-schedules) for rebinding and the exit condition.
