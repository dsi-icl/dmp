# DMP 3.2.0

This release moves study summary calculations out of dashboard requests, pages large file lists on the server, and lets operators run background jobs separately from the web portal.

## Before upgrading from 3.1.0

- **API clients:** The legacy `/graphql` endpoint and GraphQL subscriptions have been removed. Check external clients and migrate any remaining GraphQL calls to the [tRPC procedures](packages/itmat-apis/src/trpc) before switching versions. Changing the URL alone is not sufficient.
- **Dataset administrators:** The Files tab hides the Download button unless `showDownloadButton` is explicitly `true`. To display it, enable **Show Download button** in the dataset configuration. This controls the UI, not download permissions.
- **Operators:** Stop and drain all executors, including combined containers, and reconcile outstanding claims before upgrading or rolling back. Do not mix worker versions. See [recovery and safe upgrades](README.md#recovery-and-safe-upgrades).
- **Existing databases:** Startup does not install the new indexes. **Do not run `yarn setupDatabase` on an existing database**: it drops matching collections. Review the [optional indexes for jobs, roles and logs](packages/itmat-setup/README.md#mongodb-index-recommendations) for each deployment.

## What's changed

- **Study dashboard:** The first visit queues a summary if needed. During refresh, the dashboard shows the last successful counts and timestamp. Upload batches, deletions and version publication request a refresh. The synchronous `getStudyDataSummary` API remains available.
- **Files and data:** Files opens with 20 rows per page. Search and sorting run on the server, including for custom properties. Subsequent pages can reuse the file count and total size while rechecking access. The original `getStudyFiles` API remains available alongside `getStudyFilesPage`.
- **Study access and branding:** Public studies support a Guest role. Administrators can upload, crop or remove the browser tab icon under **Admin → Settings**.
- **Jupyter:** The proxy waits for the upstream WebSocket handshake before accepting a kernel connection. It preserves upstream HTTP errors and cancels pending handshakes when the browser disconnects.
- **Storage and queries:** Field dictionary reads avoid an unnecessary sort. WebDAV uploads stream to storage, cancelled downloads release their streams, and the admin log view loads statistics on demand.
- **Dependencies:** Updated runtime and build tooling, including the MongoDB Node.js driver, WebAuthn, WebSocket and SVG processing dependencies. The workspace now uses Nx 24 and Jest 30.

## Running background jobs

The default Docker command still runs the portal and Job Executor together. To isolate their CPU and memory limits, run the same image with `DMP_ROLE=server` and `DMP_ROLE=executor`. Both roles still share the database and object store.

Use `DMP_JOB_CONCURRENCY` to limit jobs per executor. If filtering with `DMP_JOB_TYPES`, assign every required job type, including `STUDY_SUMMARY` for dashboards and both `LXD` and `LXD_MONITOR` for analysis environments. See [deployment examples](README.md#docker-deployment-roles).

Workers renew their claims while jobs run. If a worker exits after dispatching a potentially mutating operation, the replacement records **outcome unknown** rather than automatically repeating it. Check the operation and instance state before retrying.

## Local performance measurements

These are backend measurements on synthetic data from the linked changes, not browser timings or production guarantees.

| Operation | Before | After |
| --- | ---: | ---: |
| [Study summary](https://github.com/dsi-icl/dmp/pull/1328), 300 million records overall | 179.36 s synchronous request | 30.39–30.52 s first background run; 6.41 ms median snapshot read |
| [Files](https://github.com/dsi-icl/dmp/pull/1330), 100,000 visible files | 1,464 ms median page change | 7.77 ms median cached page change |
| [Full field dictionary](https://github.com/dsi-icl/dmp/pull/1322), 159,309 field revisions | 669.39 ms median | 255.49 ms median |

The first summary still requires worker scheduling and computation. The first unfiltered Files request still processes all candidates (1,441 ms before, 1,485 ms after in the same recheck). The file listing improvement applies to subsequent pages.
