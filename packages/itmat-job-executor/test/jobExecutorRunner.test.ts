import ITMATJobExecutorRunner from '../src/jobExecutorRunner';
import type { IConfiguration } from '../src/utils/configManager';
import { db } from '../src/database/database';
import { objStore } from '../src/objStore/objStore';

jest.mock('../src/database/database', () => ({
    db: { connect: jest.fn(), closeConnection: jest.fn(), collections: { jobs_collection: { findOneAndUpdate: jest.fn() } } }
}));
jest.mock('../src/objStore/objStore', () => ({ objStore: { connect: jest.fn(), disconnect: jest.fn() } }));
jest.mock('../src/jobHandlers/apiJobHandler', () => ({ APIHandler: { getInstance: jest.fn() } }));
jest.mock('../src/jobHandlers/lxdJobHandler', () => ({ LXDJobHandler: { getInstance: jest.fn() } }));
jest.mock('../src/jobHandlers/lxdMonitorHandler', () => ({ LXDMonitorHandler: { getInstance: jest.fn() } }));

const config = { pollingInterval: 500 } as IConfiguration;

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.replaceProperty(process, 'env', { ...process.env });
    delete process.env['DMP_JOB_TYPES'];
    delete process.env['DMP_JOB_CONCURRENCY'];
});

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

test.each([
    ['DMP_JOB_TYPES', ''], ['DMP_JOB_TYPES', 'LXD,'], ['DMP_JOB_TYPES', 'AE'],
    ['DMP_JOB_TYPES', 'LXD,SYSTEMPROCESS'], ['DMP_JOB_TYPES', 'unknown'],
    ['DMP_JOB_CONCURRENCY', ''], ['DMP_JOB_CONCURRENCY', '0'], ['DMP_JOB_CONCURRENCY', '-1'],
    ['DMP_JOB_CONCURRENCY', '1.5'], ['DMP_JOB_CONCURRENCY', '2x'], ['DMP_JOB_CONCURRENCY', '9007199254740992']
])('rejects invalid %s=%s before opening connections', async (key, value) => {
    process.env[key] = value;
    const runner = new ITMATJobExecutorRunner(config);
    await expect(runner.start()).rejects.toThrow(key);
    expect(db.connect).not.toHaveBeenCalled();
    expect(objStore.connect).not.toHaveBeenCalled();
});

test('routes only the requested registered types through a single claim query', async () => {
    process.env['DMP_JOB_TYPES'] = 'LXD, LXD_MONITOR';
    const runner = new ITMATJobExecutorRunner(config);
    await runner.start();
    await jest.advanceTimersByTimeAsync(500);
    const claim = jest.mocked(db.collections.jobs_collection.findOneAndUpdate);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim.mock.calls[0][0].type).toEqual({ $in: ['LXD', 'LXD_MONITOR'] });
    await runner.stop();
});

test('repeated starts share one timer and stop drains polling before disconnecting', async () => {
    const runner = new ITMATJobExecutorRunner(config);
    const [first, second] = await Promise.all([runner.start(), runner.start()]);
    expect(first).toBe(second);
    expect(db.connect).toHaveBeenCalledTimes(1);
    const claim = jest.mocked(db.collections.jobs_collection.findOneAndUpdate);
    let release!: () => void;
    claim.mockImplementationOnce(async () => new Promise<null>(resolve => { release = () => resolve(null); }));
    await jest.advanceTimersByTimeAsync(500);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim.mock.calls[0][0]).not.toHaveProperty('type');
    const stopping = runner.stop();
    await jest.advanceTimersByTimeAsync(1500);
    expect(db.closeConnection).not.toHaveBeenCalled();
    expect(objStore.disconnect).not.toHaveBeenCalled();
    release();
    await stopping;
    expect(db.closeConnection).toHaveBeenCalledTimes(1);
    expect(objStore.disconnect).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(claim).toHaveBeenCalledTimes(1);
});

test('a failed startup releases its connections and allows retry', async () => {
    const runner = new ITMATJobExecutorRunner(config);
    jest.mocked(objStore.connect).mockRejectedValueOnce(new Error('unavailable'));
    await expect(runner.start()).rejects.toThrow('unavailable');
    expect(db.closeConnection).toHaveBeenCalledTimes(1);
    await runner.start();
    await jest.advanceTimersByTimeAsync(500);
    expect(db.collections.jobs_collection.findOneAndUpdate).toHaveBeenCalledTimes(1);
    await runner.stop();
});
