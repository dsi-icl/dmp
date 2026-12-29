/** @jest-environment node */
import { Collection, MongoClient, ObjectId } from 'mongodb';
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
            history: [], counter: 0, executor: null, data: null, parameters: null, metadata: { operation: 'state' },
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

    function poller(action: IJobPollerConfig['action'], jobType?: enumJobType) {
        return new JobPoller({ identity: 'test', jobCollection: jobs, pollingInterval: 1000, jobSchedulerConfig: config, action, jobType });
    }

    it.each([undefined, 0, -1, NaN, Infinity, 2147483648])('uses a 10s fallback for pollingInterval %s', async pollingInterval => {
        jest.useFakeTimers();
        const worker = new JobPoller({
            identity: 'test', jobCollection: jobs, pollingInterval, jobSchedulerConfig: config, action: jest.fn()
        });
        const timer = jest.spyOn(global, 'setInterval');
        try {
            worker.setInterval();
            worker.setInterval();
            expect(timer).toHaveBeenCalledWith(expect.any(Function), 10000);
            expect(timer).toHaveBeenCalledTimes(1);
        } finally {
            timer.mockRestore();
            jest.useRealTimers();
            await worker.stop();
        }
    });

    it.each([[undefined, 4], [1, 1], [2, 2]])('refills the default polling pool with concurrency %s', async (maxConcurrency, limit) => {
        await jobs.insertMany(Array.from({ length: limit + 1 }, (_, i) => job(String(i))));
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let filled!: () => void;
        const full = new Promise<void>(resolve => { filled = resolve; });
        let drained!: () => void;
        const drainedQueue = new Promise<void>(resolve => { drained = resolve; });
        let started = 0;
        const action = async () => {
            started++;
            if (started === limit) filled();
            if (started === limit + 1) drained();
            await gate;
            return { successful: true };
        };
        const worker = new JobPoller({ identity: 'default', jobCollection: jobs, jobSchedulerConfig: config, action, maxConcurrency });
        const claim = jest.spyOn(jobs, 'findOneAndUpdate');
        try {
            worker.setInterval();
            await full;
            expect(claim).toHaveBeenCalledTimes(limit);
            expect(await jobs.countDocuments({ claim: { $exists: true } })).toBe(limit);
            release();
            await drainedQueue;
        } finally {
            release();
            await worker.stop();
            claim.mockRestore();
        }
        expect(await jobs.countDocuments({ counter: 1, status: enumJobStatus.FINISHED })).toBe(limit + 1);
    });

    it('waits for the next tick after an empty claim with three actions still running', async () => {
        jest.useFakeTimers();
        const claim = jest.spyOn(jobs, 'findOneAndUpdate');
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const worker = new JobPoller({
            identity: 'default', jobCollection: jobs, jobSchedulerConfig: config,
            action: async () => { await gate; return { successful: true }; }
        });
        try {
            const due = { ...job('monitor'), _id: new ObjectId(), claim: { id: 'lease', expiresAt: Date.now() + 300000 } };
            claim.mockResolvedValueOnce(due).mockResolvedValueOnce(due).mockResolvedValueOnce(due)
                .mockResolvedValueOnce(null).mockResolvedValueOnce(null);
            worker.setInterval();
            await jest.advanceTimersByTimeAsync(9999);
            expect(claim).toHaveBeenCalledTimes(4);
            await jest.advanceTimersByTimeAsync(1);
            expect(claim).toHaveBeenCalledTimes(5);
        } finally {
            jest.useRealTimers();
            claim.mockRestore();
            release();
            await worker.stop();
        }
    });

    it('counts unfinished writes against the fixed-interval limit and waits for a new tick to refill', async () => {
        jest.useFakeTimers();
        const claim = jest.spyOn(jobs, 'findOneAndUpdate');
        const write = jest.spyOn(jobs, 'updateOne');
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const worker = new JobPoller({
            identity: 'fixed', jobCollection: jobs, jobSchedulerConfig: config,
            pollingInterval: 200, maxConcurrency: 1, action: async () => ({ successful: true })
        });
        try {
            const due = { ...job('start'), _id: new ObjectId(), claim: { id: 'lease', expiresAt: Date.now() + 300000 } };
            claim.mockResolvedValueOnce(due).mockResolvedValue(null);
            write.mockImplementationOnce(async () => {
                await gate;
                return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
            });
            worker.setInterval();
            await jest.advanceTimersByTimeAsync(1000);
            expect(write).toHaveBeenCalledTimes(1);
            expect(claim).toHaveBeenCalledTimes(1);
            release();
            await jest.advanceTimersByTimeAsync(199);
            expect(claim).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(1);
            expect(claim).toHaveBeenCalledTimes(2);
        } finally {
            release();
            await worker.stop();
            write.mockRestore();
            claim.mockRestore();
            jest.useRealTimers();
        }
    });

    it('does not overlap claims while MongoDB is slow, and recovers after a failed claim', async () => {
        const worker = poller(jest.fn());
        const claim = jest.spyOn(jobs, 'findOneAndUpdate').mockRejectedValueOnce(new Error('unavailable'));
        try {
            const first = worker.checkForJobs();
            const duplicate = worker.checkForJobs();
            await expect(first).rejects.toThrow('unavailable');
            await duplicate;
            expect(claim).toHaveBeenCalledTimes(1);
            await worker.checkForJobs();
            expect(claim).toHaveBeenCalledTimes(2);
        } finally {
            claim.mockRestore();
        }
    });

    it('orders eligible types together and never claims a higher priority job outside the allowlist', async () => {
        await jobs.insertMany([
            job('other', { type: enumJobType.DMPAPI, priority: 100 }),
            job('monitor', { priority: 1 }), job('start', { type: enumJobType.LXD, priority: 5 })
        ]);
        const types = [enumJobType.LXD_MONITOR, enumJobType.LXD];
        expect((await scheduler().findNextJob(types))?.id).toBe('start');
        expect((await scheduler().findNextJob(types))?.id).toBe('monitor');
        expect(await scheduler().findNextJob(types)).toBeNull();
        expect((await scheduler().findNextJob())?.id).toBe('other');
    });

    it('claims only the selected type and leaves higher priority AE jobs for other workers', async () => {
        await jobs.insertMany([job('start', { type: enumJobType.LXD, priority: 5 }), job('monitor', { period: 60000 })]);
        const action = jest.fn(async () => ({ successful: true }));
        await poller(action, enumJobType.LXD_MONITOR).checkForJobs();
        expect(action).toHaveBeenCalledWith(expect.objectContaining({ id: 'monitor' }));
        expect((await scheduler().findNextJob())?.id).toBe('start');
    });

    it('allows another AE job during a slow monitor and drains claimed jobs on stop', async () => {
        await jobs.insertOne(job('monitor', { period: 60000 }));
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        const worker = poller(async current => {
            if (current.id === 'monitor') {
                entered();
                await gate;
            }
            return { successful: true };
        });
        const running = worker.checkForJobs();
        await started;
        try {
            await jobs.insertOne(job('start', { type: enumJobType.LXD }));
            await worker.checkForJobs();
            expect((await jobs.findOne({ id: 'start' }))?.status).toBe(enumJobStatus.FINISHED);
            const stopped = jest.fn();
            const stopping = worker.stop().then(stopped);
            await jobs.insertOne(job('later'));
            await worker.checkForJobs();
            expect(stopped).not.toHaveBeenCalled();
            release();
            await stopping;
            expect(await jobs.findOne({ id: 'monitor' })).toMatchObject({ counter: 1, status: enumJobStatus.PENDING });
            expect((await scheduler().findNextJob())?.id).toBe('later');
        } finally {
            release();
            await running;
        }
    });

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

    it('keeps the rejection message in history and processes the next job', async () => {
        await jobs.insertMany([job('first', { priority: 1 }), job('second')]);
        const worker = poller(async ({ id }) => {
            if (id === 'first') throw new Error('Not Found');
            return { successful: true };
        });
        await worker.checkForJobs();
        await worker.checkForJobs();

        expect(await jobs.findOne({ id: 'first' })).toMatchObject({
            status: enumJobStatus.ERROR, counter: 1,
            history: [{ status: enumJobHistoryStatus.FAILED, errors: ['Not Found'] }]
        });
        expect(await jobs.findOne({ id: 'second' })).toMatchObject({ status: enumJobStatus.FINISHED, counter: 1 });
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

    it('does not dispatch when a delayed claim response has already expired', async () => {
        const claim = jest.spyOn(jobs, 'findOneAndUpdate');
        const action = jest.fn();
        try {
            claim.mockResolvedValueOnce({ ...job('late'), _id: new ObjectId(), claim: { id: 'lost', expiresAt: 0 } });
            await poller(action).checkForJobs();
            expect(action).not.toHaveBeenCalled();
        } finally {
            claim.mockRestore();
        }
    });

    it('does not dispatch a mutation after losing the claim before marking it', async () => {
        const claim = jest.spyOn(jobs, 'findOneAndUpdate');
        const action = jest.fn();
        try {
            const due = { ...job('lost', { type: enumJobType.LXD }), _id: new ObjectId() };
            const expiresAt = Date.now() + 300000;
            await jobs.insertOne({ ...due, claim: { id: 'new', expiresAt } });
            claim.mockResolvedValueOnce({ ...due, claim: { id: 'old', expiresAt } });
            await poller(action).checkForJobs();
            expect(action).not.toHaveBeenCalled();
            expect((await jobs.findOne({ id: 'lost' }))?.claim).toEqual({ id: 'new', expiresAt });
        } finally {
            claim.mockRestore();
        }
    });

    it.each([enumJobType.LXD, enumJobType.DMPAPI])('recovers %s before dispatch, but never replays a dispatched mutation', async type => {
        await jobs.insertOne(job('once', { type }));
        await scheduler().findNextJob();
        await jobs.updateOne({ id: 'once' }, { $set: { 'claim.expiresAt': 0 } });
        const action = jest.fn(async () => ({ successful: true }));
        const replacement = poller(action);
        const first = poller(async () => {
            await jobs.updateOne({ id: 'once' }, { $set: { 'claim.expiresAt': 0 } });
            await replacement.checkForJobs();
            return { successful: true };
        });
        await first.checkForJobs();
        expect(action).not.toHaveBeenCalled();
        expect(await jobs.findOne({ id: 'once' })).toMatchObject({
            status: enumJobStatus.ERROR, counter: 1,
            history: [{ status: enumJobHistoryStatus.FAILED, errors: [expect.stringMatching(/outcome unknown/i)] }]
        });
    });

    it('reschedules an interrupted sync-deletion without repeating the last attempt', async () => {
        await jobs.insertOne(job('sync', {
            period: 60000, metadata: { operation: 'sync-deletion' },
            claim: { id: 'old', expiresAt: 0, dispatched: true }
        }));
        const action = jest.fn(async () => ({ successful: true }));
        await poller(action).checkForJobs();
        expect(action).not.toHaveBeenCalled();
        const saved = await jobs.findOne({ id: 'sync' });
        expect(saved).toMatchObject({ status: enumJobStatus.PENDING, counter: 1, history: [{ status: enumJobHistoryStatus.FAILED }] });
        expect(saved?.nextExecutionTime).toBeGreaterThan(Date.now());
        expect(saved?.claim).toBeUndefined();
    });

    it('keeps renewing during a slow result write and stops when it settles', async () => {
        jest.useFakeTimers();
        const claim = jest.spyOn(jobs, 'findOneAndUpdate');
        const write = jest.spyOn(jobs, 'updateOne');
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const result = { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        try {
            const expiresAt = Date.now() + 300000;
            const due = { ...job('read', { metadata: { operation: 'state' } }), _id: new ObjectId(), claim: { id: 'lease', expiresAt } };
            claim.mockResolvedValueOnce(due);
            write.mockImplementationOnce(async () => { await gate; return result; }).mockResolvedValue(result);
            const work = poller(async () => ({ successful: true })).checkForJobs();
            await jest.advanceTimersByTimeAsync(300000);
            expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ 'claim.id': 'lease' }), {
                $max: { 'claim.expiresAt': expiresAt + 300000 }
            });
            release();
            await work;
            await jest.advanceTimersByTimeAsync(100000);
            expect(write).toHaveBeenCalledTimes(4);
        } finally {
            release();
            write.mockRestore();
            claim.mockRestore();
            jest.useRealTimers();
        }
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
