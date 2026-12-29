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
});

afterEach(() => {
    jest.useRealTimers();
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
