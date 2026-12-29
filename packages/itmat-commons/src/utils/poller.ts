import { randomUUID } from 'node:crypto';
import type * as mongodb from 'mongodb';
import { enumJobHistoryStatus, enumJobStatus, enumJobType, enumMonitorType, IJob, IJobPollerConfig, IJobSchedulerConfig, IJobActionReturn } from '@itmat-broker/itmat-types';
import { Logger } from './logger';

const CLAIM_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_POLL_MS = 10_000;
const DEFAULT_CONCURRENCY = 4;

export class JobPoller {
    private intervalObj?: NodeJS.Timeout;
    private claiming = false;
    private stopped = false;
    private readonly pending = new Set<Promise<boolean>>();

    private readonly identity: string;
    private readonly jobType: IJobPollerConfig['jobType'];
    private readonly maxConcurrency: number;
    private readonly jobCollection: mongodb.Collection<IJob>;
    private readonly pollingInterval?: number;
    private readonly action: (document: IJob) => Promise<IJobActionReturn>;
    private readonly jobScheduler: JobScheduler;
    private readonly jobSchedulerConfig: IJobSchedulerConfig;

    constructor(config: IJobPollerConfig) {
        this.identity = config.identity;
        this.jobType = config.jobType;
        this.jobCollection = config.jobCollection;
        // Node otherwise clamps missing, invalid or overflowing delays to 1 ms.
        const ms = config.pollingInterval;
        if (typeof ms === 'number' && ms >= 1 && ms <= 2_147_483_647) {
            this.pollingInterval = ms;
        }
        // Explicit intervals historically allowed a new job every tick, even during long AE operations.
        this.maxConcurrency = config.maxConcurrency ?? (this.pollingInterval ? Infinity : DEFAULT_CONCURRENCY);
        this.action = config.action;
        this.setInterval = this.setInterval.bind(this);
        this.checkForJobs = this.checkForJobs.bind(this);

        this.jobScheduler = new JobScheduler({
            ...config.jobSchedulerConfig,
            jobCollection: config.jobCollection
        });
        this.jobSchedulerConfig = config.jobSchedulerConfig;

    }

    public setInterval(): void {
        if (this.intervalObj || this.stopped) return;
        this.intervalObj = setInterval(() => this.poll(), this.pollingInterval ?? DEFAULT_POLL_MS);
        if (!this.pollingInterval) this.poll();
    }

    private poll(): void {
        void this.checkForJobs().catch(err => Logger.error(`${this.identity} Error polling jobs: ${err}`));
    }

    public async stop(): Promise<void> {
        this.stopped = true;
        clearInterval(this.intervalObj);
        await Promise.allSettled(this.pending);
    }

    public async checkForJobs(): Promise<void> {
        if (this.stopped || this.claiming || this.pending.size >= this.maxConcurrency) return;
        const task = this.claimAndRun();
        this.pending.add(task);
        let completed;
        try {
            completed = await task;
        } finally {
            this.pending.delete(task);
        }
        // A full worker pool couldn't claim ahead. Refill only when a job freed a slot, never on an empty poll.
        if (completed && this.intervalObj && !this.pollingInterval && this.pending.size === this.maxConcurrency - 1) this.poll();
    }

    private async claimAndRun(): Promise<boolean> {
        // Only serialize claims, not actions: slow monitors must not block other AE jobs.
        this.claiming = true;
        let job;
        try {
            job = await this.jobScheduler.findNextJob(this.jobType);
        } finally {
            this.claiming = false;
        }
        if (!job?.claim || job.claim.expiresAt <= Date.now()) {
            return false;
        }
        // Only the default mode drains a backlog. Explicit intervals keep their one-claim-per-tick cadence.
        if (this.intervalObj && !this.pollingInterval) this.poll();

        const { jobCollection } = this;
        const owner = { '_id': job._id, 'status': enumJobStatus.PENDING, 'claim.id': job.claim.id };
        // Keep long-running actions claimed, but allow recovery if the worker stops.
        const renewal = setInterval(() => {
            void jobCollection.updateOne(owner, {
                $max: { 'claim.expiresAt': Date.now() + CLAIM_DURATION_MS }
            }).catch(err => Logger.error(`Failed to renew job ${job.id}: ${err}`));
        }, CLAIM_DURATION_MS / 3);

        try {
            // Read-only refreshes can be repeated. Other handlers can mutate external state
            // (including sync-deletion), so persist dispatch intent before calling them.
            if (job.claim.dispatched) {
                await this.complete(job, owner, { successful: false, error: 'Executor interrupted after dispatch began; outcome unknown. Verify before retrying.' });
                return true;
            }
            const replayable = job.type === enumJobType.STUDY_SUMMARY ||
                (job.type === enumJobType.LXD_MONITOR && job.metadata?.operation === enumMonitorType.STATE);
            if (!replayable) {
                const marked = await jobCollection.updateOne(
                    { ...owner, 'claim.expiresAt': { $gt: Date.now() } },
                    { $set: { 'claim.dispatched': true } }
                );
                if (!marked.matchedCount) return false;
            }
            let result: IJobActionReturn;
            try {
                result = await this.action(job);
            } catch (error) {
                result = { successful: false, error };
            }
            await this.complete(job, owner, result);
            return true;
        } finally {
            clearInterval(renewal);
        }
    }

    private async complete(job: IJob, owner: mongodb.Filter<IJob>, result: IJobActionReturn): Promise<void> {
        const { jobCollection, jobSchedulerConfig } = this;
        const time = Date.now();
        if (job.type === enumJobType.STUDY_SUMMARY) {
            // A batch written mid-scan supersedes this revision. Release only our lease
            // in that case, leaving the newer refresh pending and the old snapshot intact.
            const published = await jobCollection.updateOne({ ...owner, 'metadata.revision': job.metadata['revision'] }, {
                $set: result.successful
                    ? { 'status': enumJobStatus.FINISHED, 'metadata.counts': result.result, 'metadata.updatedAt': time }
                    : { status: enumJobStatus.ERROR },
                $unset: { claim: '' },
                $inc: { counter: 1 },
                $push: { history: { $each: [{ time, status: result.successful ? enumJobHistoryStatus.SUCCESS : enumJobHistoryStatus.FAILED }], $slice: -1 } }
            });
            if (!published.matchedCount) await jobCollection.updateOne(owner, { $unset: { claim: '' } });
            return;
        }
        const next: Partial<IJob> = {};
        if (job.period !== null) {
            next.nextExecutionTime = time + job.period;
        } else {
            next.status = result.successful ? enumJobStatus.FINISHED : enumJobStatus.ERROR;
            if (!result.successful && job.counter < jobSchedulerConfig.maxAttempts) {
                next.nextExecutionTime = time + jobSchedulerConfig.failedJobDelayTime;
            }
        }

        await jobCollection.updateOne(owner, {
            $set: next,
            $unset: { claim: '' },
            $inc: { counter: 1 },
            $push: {
                history: result.successful
                    ? { time, status: enumJobHistoryStatus.SUCCESS, result: result.result ? [result.result] : [] }
                    : { time, status: enumJobHistoryStatus.FAILED, errors: [result.error instanceof Error ? result.error.message : result.error] }
            }
        });
    }
}

export class JobScheduler {
    private config: Required<IJobSchedulerConfig>;
    constructor(config: Required<IJobSchedulerConfig>) {
        this.config = config;
    }

    public async findNextJob(jobType?: IJobPollerConfig['jobType']) {
        const now = Date.now();
        const filter: mongodb.Filter<IJob> = {
            status: enumJobStatus.PENDING,
            nextExecutionTime: { $lte: now },
            $or: [{ claim: { $exists: false } }, { 'claim.expiresAt': { $lte: now } }]
        };
        if (jobType !== undefined) {
            filter.type = typeof jobType === 'string' ? jobType as IJob['type'] : { $in: jobType };
        }
        if (this.config.reExecuteFailedJobs) {
            const failures = {
                $filter: {
                    input: { $ifNull: ['$history', []] },
                    cond: { $eq: ['$$this.status', enumJobHistoryStatus.FAILED] }
                }
            };
            filter['$expr'] = {
                $cond: [{ $eq: ['$period', null] }, { $lte: [{ $size: failures }, this.config.maxAttempts] }, true]
            };
        }

        // AE checks for PENDING jobs to avoid scheduling duplicate monitors.
        return this.config.jobCollection.findOneAndUpdate(filter, {
            // Transfer ownership without losing the previous attempt's dispatch marker.
            $set: { 'claim.id': randomUUID(), 'claim.expiresAt': now + CLAIM_DURATION_MS }
        }, {
            sort: this.config.usePriority ? { priority: -1, nextExecutionTime: 1 } : { nextExecutionTime: 1 },
            // Limit only the worker's reply. Retry checks and stored history still use all attempts.
            projection: { history: { $slice: -1 } },
            returnDocument: 'after'
        });
    }
}
