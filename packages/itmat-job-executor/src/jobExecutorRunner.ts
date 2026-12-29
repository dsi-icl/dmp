// External node module imports
import { v4 as uuid } from 'uuid';
import { objStore } from './objStore/objStore';
import { Router } from './server/router';
import { Runner } from './server/server';
import { JobPoller } from '@itmat-broker/itmat-commons';
import { refreshStudySummary } from '@itmat-broker/itmat-cores';
import { JobDispatcher } from './jobDispatch/dispatcher';
import { MongoClient } from 'mongodb';
import { APIHandler } from './jobHandlers/apiJobHandler';
import { defaultSettings, enumJobType} from '@itmat-broker/itmat-types';
import { LXDJobHandler} from './jobHandlers/lxdJobHandler';
import { LXDMonitorHandler} from './jobHandlers/lxdMonitorHandler';
import {db} from './database/database';

class ITMATJobExecutorRunner extends Runner {

    private poller?: JobPoller;
    private starting?: Promise<Router>;

    public async start(): Promise<Router> {
        this.starting ??= this.startPolling().catch(async error => {
            await this.disconnect();
            this.starting = undefined;
            throw error;
        });
        return this.starting;
    }

    private async startPolling(): Promise<Router> {
        const jobDispatcher = new JobDispatcher();
        jobDispatcher.registerJobType(enumJobType.DMPAPI, APIHandler.getInstance.bind(APIHandler));
        jobDispatcher.registerJobType(enumJobType.LXD, LXDJobHandler.getInstance.bind(LXDJobHandler));
        jobDispatcher.registerJobType(enumJobType.LXD_MONITOR, LXDMonitorHandler.getInstance.bind(LXDMonitorHandler));
        jobDispatcher.registerJobType(enumJobType.STUDY_SUMMARY, async () => ({
            execute: async job => refreshStudySummary(db.collections, job)
        }));

        const types = process.env['DMP_JOB_TYPES']?.split(',').map(type => type.trim());
        if (types && !types.every(type => jobDispatcher.hasHandler(type))) {
            throw new Error('DMP_JOB_TYPES must list registered job types separated by commas');
        }
        const limit = process.env['DMP_JOB_CONCURRENCY']?.trim();
        if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)))) {
            throw new Error('DMP_JOB_CONCURRENCY must be a positive integer');
        }

        await db.connect(this.config.database, MongoClient);
        await objStore.connect(this.config.objectStore);
        const router = new Router();
        this.poller = new JobPoller({
            identity: uuid(),
            jobType: types,
            maxConcurrency: limit === undefined ? undefined : Number(limit),
            jobCollection: db.collections.jobs_collection,
            pollingInterval: this.config.pollingInterval,
            action: jobDispatcher.dispatch.bind(jobDispatcher),
            jobSchedulerConfig: defaultSettings.systemConfig.jobSchedulerConfig
        });
        this.poller.setInterval();
        return router;
    }

    public async stop(): Promise<void> {
        await this.starting;
        await this.poller?.stop();
        await this.disconnect();
        this.poller = undefined;
        this.starting = undefined;
    }

    private async disconnect(): Promise<void> {
        await objStore.disconnect();
        await db.closeConnection();
    }
}

export default ITMATJobExecutorRunner;
