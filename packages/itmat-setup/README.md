# itmat-setup

## MongoDB index recommendations

**Do not run `yarn setupDatabase` against an existing database.** [The initializer](src/databaseSetup/collectionsAndIndexes.ts) drops matching collections. New databases include the three [partial indexes](src/databaseSetup/queryIndexes.ts) below. Existing databases do not change on startup.

### Check each deployment separately

Use the collection names from the deployment's `database.collections` configuration. Compare the actual indexes with the defaults; databases created at different times can differ. Keep existing unique constraints.

For ordinary study reads, check the existing `studyId, fieldId, life.createdTime` prefix on `DATA_COLLECTION`, `COLDDATA_COLLECTION` and `FIELD_COLLECTION` first. Measure a single field and a typical multi-field request separately. A query that returns most of a study may still read many records even with a suitable index.

### Query indexes

These are **non-unique**. Check existing indexes and measure the workload before adding one. A query must imply the partial filter to use the index.

| Target and index | Key order | Scope and trade-off |
| --- | --- | --- |
| `jobs_collection` / `dmp_pending_jobs` | `{ status: 1, priority: -1, nextExecutionTime: 1 }` | Only pending jobs. Supports the default priority order. Without priority, expect a sort; evaluate `{ status: 1, nextExecutionTime: 1 }` instead. |
| `roles_collection` / `dmp_active_user_roles` | `{ users: 1, studyId: 1 }` | Only active roles (`life.deletedTime: null`). User-first also supports cross-study reads. Each membership adds a key; measure bulk role updates. |
| `log_collection` / `dmp_study_log_counts` | `{ "parameters.studyId": 1, event: 1, requester: 1 }` | Only logs with a study ID field. Covers per-requester study counts, not global time ranges. |

For scoped file lookups, `{ studyId: 1, value: 1, dataVersion: 1 }` remains a candidate only. Check existing prefixes first; indexing mixed values can be expensive.

### Validate before proposing a change

1. On a representative local copy, record the existing keys with `getIndexes()`. Run the same query before and after testing one candidate, without a hint. For example, in `mongosh`:

   ```js
   db.ROLE_COLLECTION.getIndexes()
   db.ROLE_COLLECTION.find({
     users: "<sample user ID>", studyId: "<sample study ID>", "life.deletedTime": null
   }).explain("executionStats")
   ```

2. Compare results, `totalDocsExamined`, `totalKeysExamined`, explicit sort stages and repeated timings. For [job selection](../itmat-commons/src/utils/poller.ts), use the scheduler filter and sort with `find(...).sort(...).limit(1)`, without claiming a job.
3. Record the database, collection, query, existing indexes, measured benefit and write/storage cost.

### Existing databases: opt-in migration

From the repository root, build once and run **only** the approved target(s), one at a time. Use the intended instance's configuration, not the sample. The command reads `database.mongo_url`, `database.database` and `database.collections[target]`.

```sh
yarn nx build itmat-setup
node dist/packages/itmat-setup/src/addQueryIndex.js /path/to/config.json jobs_collection --apply
```

Replace `jobs_collection` with the target in the table. Repeating an identical build is safe. A missing collection or conflicting index stops the command; review the existing definition rather than dropping it. Recheck the plan after each build. For rollback, use `getIndexes()` to verify the name and definition, then `db.getCollection("<configured name>").dropIndex("<index name>")` **only** for an index newly added by this rollout.

## Running unit tests

Run `nx test itmat-setup` to execute the unit tests via [Jest](https://jestjs.io).

## Running lint

Run `nx lint itmat-setup` to execute the lint via [ESLint](https://eslint.org/).
