import { randomUUID } from 'node:crypto';
import type * as mongodb from 'mongodb';
import { enumJobHistoryStatus, enumJobStatus, IJob, IJobPollerConfig, IJobSchedulerConfig, IJobActionReturn } from '@itmat-broker/itmat-types';
import { Logger } from './logger';

const CLAIM_DURATION_MS = 5 * 60 * 1000;

export class JobPoller {
    private readonly jobScheduler: JobScheduler;

    constructor(private readonly config: IJobPollerConfig) {
        this.jobScheduler = new JobScheduler({
            ...config.jobSchedulerConfig,
            jobCollection: config.jobCollection
        });
    }

    public setInterval(): void {
        setInterval(() => {
            void this.checkForJobs().catch(err => Logger.error(`${this.config.identity} Error polling jobs: ${err}`));
        }, this.config.pollingInterval);
    }

    public async checkForJobs() {
        const job = await this.jobScheduler.findNextJob();
        if (!job?.claim) {
            return;
        }

        const { jobCollection, jobSchedulerConfig } = this.config;
        const owner = { '_id': job._id, 'status': enumJobStatus.PENDING, 'claim.id': job.claim.id };
        // Keep long-running actions claimed, but allow recovery if the worker stops.
        const renewal = setInterval(() => {
            void jobCollection.updateOne(owner, {
                $max: { 'claim.expiresAt': Date.now() + CLAIM_DURATION_MS }
            }).catch(err => Logger.error(`Failed to renew job ${job.id}: ${err}`));
        }, CLAIM_DURATION_MS / 3);

        let result: IJobActionReturn;
        try {
            result = await this.config.action(job);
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
    constructor(private readonly config: Required<IJobSchedulerConfig>) {}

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
            returnDocument: 'after'
        });
    }
}
