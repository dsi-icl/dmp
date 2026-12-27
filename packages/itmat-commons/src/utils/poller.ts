import { randomUUID } from 'node:crypto';
import type * as mongodb from 'mongodb';
import { enumJobHistoryStatus, enumJobStatus, IJob, IJobPollerConfig, IJobSchedulerConfig, IJobActionReturn } from '@itmat-broker/itmat-types';
import { Logger } from './logger';

const CLAIM_DURATION_MS = 5 * 60 * 1000;

export class JobPoller {
    private intervalObj?: NodeJS.Timer;
    private readonly matchObj: unknown;

    private readonly identity: string;
    private readonly jobType?: string;
    private readonly jobCollection: mongodb.Collection<IJob>;
    private readonly pollingInterval: number;
    private readonly action: (document: IJob) => Promise<IJobActionReturn>;
    private readonly jobScheduler: JobScheduler;
    private readonly jobSchedulerConfig: IJobSchedulerConfig;

    constructor(config: IJobPollerConfig) {
        this.identity = config.identity;
        this.jobType = config.jobType;
        this.jobCollection = config.jobCollection;
        this.pollingInterval = config.pollingInterval;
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
        this.intervalObj = setInterval(() => {
            void this.checkForJobs().catch(err => Logger.error(`${this.identity} Error polling jobs: ${err}`));
        }, this.pollingInterval);
    }

    public async checkForJobs() {
        const job = await this.jobScheduler.findNextJob();
        if (!job?.claim) {
            return;
        }

        const { jobCollection, jobSchedulerConfig } = this;
        const owner = { '_id': job._id, 'status': enumJobStatus.PENDING, 'claim.id': job.claim.id };
        // Keep long-running actions claimed, but allow recovery if the worker stops.
        const renewal = setInterval(() => {
            void jobCollection.updateOne(owner, {
                $max: { 'claim.expiresAt': Date.now() + CLAIM_DURATION_MS }
            }).catch(err => Logger.error(`Failed to renew job ${job.id}: ${err}`));
        }, CLAIM_DURATION_MS / 3);

        let result: IJobActionReturn;
        try {
            result = await this.action(job);
        } catch (error) {
            result = { successful: false, error };
        } finally {
            clearInterval(renewal);
        }

        const time = Date.now();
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
                    : { time, status: enumJobHistoryStatus.FAILED, errors: [result.error] }
            }
        });
    }
}

export class JobScheduler {
    private config: Required<IJobSchedulerConfig>;
    constructor(config: Required<IJobSchedulerConfig>) {
        this.config = config;
    }

    public async findNextJob() {
        const now = Date.now();
        const filter: mongodb.Filter<IJob> = {
            status: enumJobStatus.PENDING,
            nextExecutionTime: { $lte: now },
            $or: [{ claim: { $exists: false } }, { 'claim.expiresAt': { $lte: now } }]
        };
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
            $set: { claim: { id: randomUUID(), expiresAt: now + CLAIM_DURATION_MS } }
        }, {
            sort: this.config.usePriority ? { priority: -1, nextExecutionTime: 1 } : { nextExecutionTime: 1 },
            // Limit only the worker's reply. Retry checks and stored history still use all attempts.
            projection: { history: { $slice: -1 } },
            returnDocument: 'after'
        });
    }
}
