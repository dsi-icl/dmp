# The Data Science Institute Data Management Portal

## Usage

The project is meant to be used as part of a Docker/Kubernetes container deployment.

### Docker deployment roles

A single image supports both layouts. Existing commands, config mounts and ports work unchanged.
Leave `DMP_ROLE` unset (or set it to `all`) to run the HTTP service and Job Executor together.

To split them, use the **same image version** and the same project's configuration, network,
MongoDB and MinIO. Only the server publishes the HTTP port. For example, with a local
`dmp:release` image and a configured `/opt/dmp/config/config.json` listening on port 3080:

```sh
docker run -d --name dmp-server --network dmp --restart always \
  -v /opt/dmp/config:/itmat-base/config -e DMP_ROLE=server -p 80:3080 dmp:release
docker run -d --name dmp-executor --network dmp --restart always \
  -v /opt/dmp/config:/itmat-base/config -e DMP_ROLE=executor dmp:release
```

- `server` serves the UI, API and WebSockets without polling jobs. Queued jobs wait if the executor is offline.
- `executor` polls the project's existing jobs collection without opening an HTTP listener. Set CPU and memory limits per container as needed; MongoDB load is still shared.
- Other values fail startup. For migration, stop the combined container before starting the pair. To roll back, stop the split containers and restart the original command. Allow enough stop time for in-flight jobs (for example, `docker stop -t 300 dmp-executor`); forced termination cannot guarantee completion.

#### Optional worker policy

With no extra settings, one executor handles the entire queue as before. The following variables
apply to the executor in `all` and `executor` modes, not to `server`:

- `DMP_JOB_TYPES`: comma-separated list of registered types (`LXD`, `LXD_MONITOR`, `DMPAPI`, `STUDY_SUMMARY`). Omit for no filter. Unassigned jobs stay queued.
- `DMP_JOB_CONCURRENCY`: positive integer limiting in-flight jobs **in total per executor**, including result writes. With a valid `pollingInterval`, the executor still attempts at most one claim per tick, with no concurrency cap unless set. Otherwise it fills available slots (default: 4) and polls every 10 seconds when idle.

Empty or unknown types and invalid limits fail startup. To keep slow monitors from occupying
operation slots, replace the single executor above with workers using these respective Docker flags:

```sh
-e DMP_ROLE=executor -e DMP_JOB_TYPES=LXD_MONITOR -e DMP_JOB_CONCURRENCY=1
-e DMP_ROLE=executor -e DMP_JOB_TYPES=LXD,DMPAPI -e DMP_JOB_CONCURRENCY=2
-e DMP_ROLE=executor -e DMP_JOB_TYPES=STUDY_SUMMARY -e DMP_JOB_CONCURRENCY=1
```

Use distinct container names, assign each required type to one worker, and stop the unfiltered
executor first. For AE, cover both `LXD` and `LXD_MONITOR`. Avoid overlapping replicas.

To smoke-test both modes locally, run `node scripts/test-docker-roles.cjs dmp:release` with Docker access.
The script uses the local image and the two fixture images pinned in the script (pull those first).
It creates an internal network, temporary MongoDB and MinIO, and removes the test containers on exit.
It also checks worker isolation and concurrency using an HTTP stub, not a live LXD cluster.

#### Study dashboard

The default executor handles summaries automatically. If you filter job types, assign
`STUDY_SUMMARY` to a worker or dashboards will stay pending. A dedicated worker with a
limit of one avoids occupying AE slots. This does not limit the load on MongoDB.

The first visit queues a refresh if needed. Upload batches, deletes and version publication
request a refresh on the same job per study. During a refresh the dashboard shows the last
successful record counts and timestamp, or a preparing message, and checks again every
five seconds. Fields and access statistics are read live with each available snapshot.
Use **Refresh summary** after out-of-band writes or a logged enqueue failure; use **Retry**
after a failed scan. The original synchronous `getStudyDataSummary` API is unchanged.

#### Recovery and safe upgrades

A worker atomically claims a due job for five minutes and renews every 100 seconds through
result persistence. Other workers skip active claims. After expiry, only the new claim owner
can record a result for that job. Recovery depends on what was interrupted:

- An unstarted job, `LXD_MONITOR/state` or `STUDY_SUMMARY` refresh can run again.
- Before entering any other handler (including LXD mutations, `sync-deletion` and DMPAPI),
  the worker records dispatch intent on the claim. If the worker disappears after that point,
  its replacement records **outcome unknown**, without automatically dispatching that attempt
  again. One-off jobs become `ERROR`; periodic jobs record the failure and retain their next cycle.

Intent is not proof that LXD received a request. Before retrying, stop the old worker and check
the actual operation and instance state. This protects job dispatch and job history, not
exactly-once effects across MongoDB and external services. It does not deduplicate separate jobs.

For upgrade **and** rollback, stop and drain all executors (including combined containers)
and reconcile outstanding claims before switching images. Do not mix versions: older workers
do not preserve dispatch intent. Keep the existing topology unless separately validated.

Additional isolated checks using the same local fixtures:

```sh
node scripts/test-docker-roles.cjs dmp:release recovery  # SIGKILL, forced fixture expiry, contention and stale result
node scripts/test-docker-roles.cjs dmp:release renewal   # real 100-second heartbeat, roughly two minutes
```

## Local development

### Requirements

First things first, there's always something before you can start.

To make our life easier, we use [Yarn](https://yarnpkg.com/) a lot. Make sure you have it installed.

This software requires both MongoDB and MinIO to be available. Follow the installation guidelines for these software directly from their respective websites:

- [https://docs.mongodb.com](https://docs.mongodb.com/manual/installation/)
- [https://docs.min.io](https://docs.min.io/docs/minio-quickstart-guide.html)

### Install dependencies and build the project

Building the library is easy. First run `yarn install && yarn build`, to build the application. The current application is built ontop of a system called ICL-ITMAT-Broker comprised of multiple components including :

- itmat-commons
- itmat-docker
- itmat-interface
- itmat-job-executor
- itmat-setup
- itmat-types
- itmat-ui-react

### Requirements bootstrap (quick treatment)

Using Docker to quickly setup a development environment for the DMP is easy.

_Note: The IP addresses, ranges, paths and container names used below serve as examples only, those should be adjusted to match you environment settings and requirements._

First create an environment file for the MinIO server:

```
$> cat /opt/dmp/env/minio
MINIO_ACCESS_KEY=jdu3Dr4Wjd4E
MINIO_SECRET_KEY=9Deu2ER25Fvc
```

You will need to create a Docker network (see <https://docs.docker.com/network/>) on which a MongoDB and a MinIO instance are present:

`docker network create --attachable --subnet=10.34.0.0/24 dmp`

Run the MinIO server (optionally mount a container volume for the data to be saved externally):

`docker run -d --net=dmp --ip=10.34.0.10 --restart always --env-file /opt/dmp/env/minio -v /data/minio:/data -p 9000:9000 --name minio quay.io/minio/minio server /data`

Run the MongoDB server (insure to prepare optionally mount a container volume for the data to be saved externally):

`docker run -d --net=dmp --ip=10.34.0.11 --restart always -v /data/mongo:/data/db -p 27017:27017 --name mongodb mongo --replSet rs0`

You will need to initialize the replica set manually for this to function. You can do so my connecting to the MongoDB container and issue the following command:

```
$> docker exec -it mongodb mongosh
Connecting to:          mongodb://127.0.0.1:27017/?directConnection=true&serverSelectionTimeoutMS=2000&appName=mongosh+1.6.0
Using MongoDB:          6.0.2
Using Mongosh:          1.6.0

For mongosh info see: https://docs.mongodb.com/mongodb-shell/

rs0 test> use admin
rs0 admin> rs.initiate()
rs0 [direct: primary] admin> rs.status().ok
1
```

Depending on your DNS configuration you may need to add the container hostname map to IP (MongoDB listening) to your `/etc/hosts` file.
`127.0.0.1  [hostname of MongoDB container]`
(If your dmp service is running on the host machine, you need to add this line to the hosts file on your host machine, because the MongoDB client in the host machine will try to connect to the MongoDB server by its hostname of the container)

You can figure the hostname out using the following command

`docker exec -it mongodb hostname`

Finally you will need configure to setup the configuration of the various pacakges for development (see below).

### Configuration

You will need to provide database and object store connection details and will have the ability to customised other paramters. We typically recommend that you configure your secrets.

```
cp packages/itmat-interface/config/config.sample.json packages/itmat-interface/config/config.json
cp packages/itmat-job-executor/config/config.sample.json packages/itmat-job-executor/config/config.json
```

These config files need to be editted accordingly for Mongodb database (`database{ }`) and MinIO (`objectStore{ }`).

`nodemailer{ }` in `packages/itmat-interface/config/config.json` is also required to configure for email service.

Admins can upload or remove the browser tab icon in **Admin → Settings**.
Choose a PNG or JPEG up to 10 MB, then drag and zoom to crop it to a square.
The portal saves a 64×64 PNG in `SYSTEMCONFIG.properties.logoLink` in MongoDB.
Existing image URLs still work. An empty setting displays no branded icon.

### Database setup

Use the following setup steps **only for an empty database**. The setup script drops and recreates matching collections.
For an existing deployment, see [MongoDB index recommendations](packages/itmat-setup/README.md#mongodb-index-recommendations) instead.

Copy your configuration file you setup in last step to root directory. Only database configuration is required.

```bash
cp packages/itmat-interface/config/config.json ./
```

Then run the following command to setup the database. This will create the database and its collections with indexes for you.

```bash
yarn setupDatabase
```

### Start developing

Once all that is done, you only need to use `yarn dev` to start the software in development mode.

## Credits

Big shout out goes to all the members of the Data Science Institute team at Imperial College London with special thanks to [@sou-chon](https://github.com/sou-chon) for laying the ground work this portal it built on.

## Contributing

Pull requests are welcome!
See the [list of open issues](https://github.com/dsi-icl/dmp/issues) to get an idea of what you could work on.
Or, if you have an awesome idea, please [create a new issue](https://github.com/dsi-icl/dmp/issues/new).
