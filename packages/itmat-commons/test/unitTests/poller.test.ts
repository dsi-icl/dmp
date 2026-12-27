/** @jest-environment node */
import { Collection, MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { defaultSettings, enumJobHistoryStatus, enumJobStatus, enumJobType, IJob, IJobPollerConfig } from '@itmat-broker/itmat-types';
import { JobPoller, JobScheduler } from '../../src/utils/poller';

describe('Job scheduling', () => {
    let server: MongoMemoryServer;
    let client: MongoClient;
    let jobs: Collection<IJob>;
    const config = defaultSettings.systemConfig.jobSchedulerConfig;

    beforeAll(async () => {
        server = await MongoMemoryServer.create();
        client = await MongoClient.connect(server.getUri());
        jobs = client.db().collection<IJob>('jobs');
    });

    afterEach(async () => {
        await jobs.deleteMany({});
    });

    afterAll(async () => {
        await client?.close();
        await server?.stop();
    });

    function job(id: string, overrides: Partial<IJob> = {}): IJob {
        return {
            id, name: id, type: enumJobType.LXD_MONITOR, status: enumJobStatus.PENDING,
            nextExecutionTime: Date.now() - 1000, period: null, priority: 0,
            history: [], counter: 0, executor: null, data: null, parameters: null, metadata: {},
            life: { createdTime: Date.now(), createdUser: 'test', deletedTime: null, deletedUser: null },
            ...overrides
        };
    }

    function scheduler() {
        return new JobScheduler({ ...config, jobCollection: jobs });
    }

    it('leaves future periodic and one-off jobs untouched on repeated polls', async () => {
        const nextExecutionTime = Date.now() + 300000;
        await jobs.insertMany([job('periodic', { period: 300000, nextExecutionTime }), job('once', { nextExecutionTime })]);
        for (let i = 0; i < 3; i++) {
            expect(await scheduler().findNextJob()).toBeNull();
        }
        expect(await jobs.countDocuments({ nextExecutionTime })).toBe(2);
    });

    it.each([null, 60000])('allows only one worker to claim a due job with period %s', async period => {
        await jobs.insertOne(job('due', { period }));
        const claims = await Promise.all([scheduler().findNextJob(), scheduler().findNextJob()]);
        expect(claims.filter(Boolean)).toHaveLength(1);
        expect(await scheduler().findNextJob()).toBeNull();
    });

    function poller(action: IJobPollerConfig['action']) {
        return new JobPoller({ identity: 'test', jobCollection: jobs, pollingInterval: 1000, jobSchedulerConfig: config, action });
    }

    it('orders eligible jobs by priority then due time and respects the one-off failure limit', async () => {
        const failed = { time: Date.now(), status: enumJobHistoryStatus.FAILED, errors: ['failed'] };
        await jobs.insertMany([
            job('exhausted', { priority: 3, history: Array(config.maxAttempts + 1).fill(failed) }),
            job('low', { priority: 1, nextExecutionTime: 1 }),
            job('later', { priority: 2, nextExecutionTime: 3 }),
            job('first', { priority: 2, nextExecutionTime: 2 })
        ]);
        for (const id of ['first', 'later', 'low']) {
            expect((await scheduler().findNextJob())?.id).toBe(id);
        }
        expect(await scheduler().findNextJob()).toBeNull();
    });

    it('reschedules periodic jobs from completion and appends history once', async () => {
        await jobs.insertOne(job('monitor', { period: 60000 }));
        const action = jest.fn(async () => ({ successful: true }));
        const worker = poller(action);
        const start = Date.now();
        await worker.checkForJobs();
        await worker.checkForJobs();
        expect(action).toHaveBeenCalledTimes(1);
        const updated = await jobs.findOne({ id: 'monitor' });
        expect(updated).toMatchObject({ counter: 1, status: enumJobStatus.PENDING, history: [{ status: enumJobHistoryStatus.SUCCESS }] });
        expect(updated?.nextExecutionTime).toBeGreaterThanOrEqual(start + 60000);
        expect(updated?.claim).toBeUndefined();
    });

    it('returns only the last attempt to the worker but appends to the complete history', async () => {
        const history = Array.from({ length: 1000 }, (_, time) => ({ time, status: enumJobHistoryStatus.SUCCESS }));
        await jobs.insertOne(job('monitor', { period: 60000, history, counter: history.length }));
        const action = jest.fn(async () => ({ successful: true }));
        await poller(action).checkForJobs();
        expect(action).toHaveBeenCalledWith(expect.objectContaining({
            id: 'monitor', history: [history[999]], counter: 1000
        }));
        const updated = await jobs.findOne({ id: 'monitor' });
        expect(updated?.history.slice(0, -1)).toEqual(history);
        expect(updated?.history.at(-1)?.status).toBe(enumJobHistoryStatus.SUCCESS);
        expect(updated?.counter).toBe(1001);
    });

    it('recovers an expired claim and ignores completion by the previous owner', async () => {
        await jobs.insertOne(job('once'));
        const replacement = poller(async () => ({ successful: true, result: 'new' }));
        const worker = poller(async () => {
            await jobs.updateOne({ id: 'once' }, { $set: { 'claim.expiresAt': 0 } });
            await replacement.checkForJobs();
            return { successful: false, error: 'stale' };
        });
        await worker.checkForJobs();
        expect(await jobs.findOne({ id: 'once' })).toMatchObject({
            status: enumJobStatus.FINISHED, counter: 1, history: [{ result: ['new'] }]
        });
    });

    it('does not reactivate a monitor cancelled during execution', async () => {
        await jobs.insertOne(job('monitor', { period: 60000 }));
        await poller(async () => {
            await jobs.updateOne({ id: 'monitor' }, { $set: { status: enumJobStatus.CANCELLED } });
            return { successful: true };
        }).checkForJobs();
        expect(await jobs.findOne({ id: 'monitor' })).toMatchObject({ status: enumJobStatus.CANCELLED, counter: 0 });
    });
});
