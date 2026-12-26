# itmat-setup

## MongoDB index recommendations

**Do not run `yarn setupDatabase` against an existing database.** [The initializer](src/databaseSetup/collectionsAndIndexes.ts) drops matching collections before creating the default indexes. The candidates below are documentation only, not migrations.

### Check each deployment separately

Use the collection names from the deployment's `database.collections` configuration. Compare the actual indexes with the defaults; databases created at different times can differ. Keep existing unique constraints.

For ordinary study reads, check the existing `studyId, fieldId, life.createdTime` prefix on `DATA_COLLECTION`, `COLDDATA_COLLECTION` and `FIELD_COLLECTION` first. Measure a single field and a typical multi-field request separately. A query that returns most of a study may still read many records even with a suitable index.

### Candidates for large collections

These are **non-unique** candidates in key order. Use only the rows that match the workload.

| Collection and query | Candidate | When to evaluate |
| --- | --- | --- |
| `ROLE_COLLECTION` — active roles for a user | `{ users: 1, studyId: 1, "life.deletedTime": 1 }` | The same lookup scans many unrelated roles. User-first also serves requests without a study filter. |
| `JOB_COLLECTION` — next due job, default priority order | `{ status: 1, priority: -1, nextExecutionTime: 1 }` | Polling scans completed jobs or sorts pending jobs. Check claim expiry and retry filters too. |
| `JOB_COLLECTION` — next due job, priority disabled | `{ status: 1, nextExecutionTime: 1 }` | Use **instead of** the priority variant if scheduling only by due time. |
| `LOG_COLLECTION` — per-requester study dashboard counts | `{ "parameters.studyId": 1, event: 1, requester: 1 }` | A study summary scans unrelated studies. This does not target global time-range queries. |
| `DATA_COLLECTION` — scoped file lookup | `{ studyId: 1, value: 1, dataVersion: 1 }` | Test if file lookups scan a whole study. Only the first two keys are needed for that lookup. Check existing prefixes first; indexing mixed data values can be expensive. |

### Validate before proposing a change

1. On a representative local copy, record the existing keys with `getIndexes()`. Run the same query before and after testing one candidate, without a hint. For example, in `mongosh`:

   ```js
   db.ROLE_COLLECTION.getIndexes()
   db.ROLE_COLLECTION.find({
     users: "<sample user ID>", studyId: "<sample study ID>", "life.deletedTime": null
   }).explain("executionStats")
   ```

2. Compare results, `totalDocsExamined`, `totalKeysExamined`, explicit sort stages and repeated timings. For [job selection](../itmat-commons/src/utils/poller.ts), use the scheduler filter and sort with `find(...).sort(...).limit(1)`, without claiming a job.
3. Record the database, collection, query, existing indexes, measured benefit and write/storage cost. If justified, review a separate, non-destructive migration with a rollback plan before any production change.

## Running unit tests

Run `nx test itmat-setup` to execute the unit tests via [Jest](https://jestjs.io).

## Running lint

Run `nx lint itmat-setup` to execute the lint via [ESLint](https://eslint.org/).
