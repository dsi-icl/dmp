/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { LogCore } from '../src/coreFunc/logCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: LogCore;
let aggregations = 0;

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    client.on('commandStarted', ({ command }) => {
        if (command['aggregate'] === 'logs') aggregations++;
    });
    core = new LogCore({ collections: { log_collection: client.db().collection('logs') } } as unknown as DBType);
});

beforeEach(async () => {
    await client.db().collection('logs').deleteMany({});
    aggregations = 0;
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

test('returns empty series when no logs qualify', async () => {
    expect(await core.getLogsSummary()).toEqual({ eventStatistics: [], requesterStatistics: [] });
});

test('summarises events and requesters in one read, preserving daily statistics and empty days', async () => {
    const now = Date.now();
    const start = now - 30 * 86400000;
    const first = { event: 'read', requester: 'read', life: { createdTime: start } };
    const last = { ...first, life: { createdTime: now - 1 } };
    await client.db().collection('logs').insertMany([
        { ...first, timeConsumed: 0 },
        { ...first, timeConsumed: 4 },
        { ...last, requester: 'alice', timeConsumed: 10 },
        { ...last, event: 'write', timeConsumed: 8 },
        { ...last, timeConsumed: null },
        last,
        { ...first, life: { createdTime: start - 1 }, timeConsumed: 99 }
    ]);

    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const summary = await core.getLogsSummary().finally(() => clock.mockRestore());
    const dailyCounts = (firstCount: number) => Array.from({ length: 30 }, (_, i) => ({
        dayIndex: i - 29, count: i === 0 ? firstCount : i === 29 ? 1 : 0
    }));
    const frequent = { count: 3, dailyCounts: dailyCounts(2), stdDevTimeConsumed: Math.sqrt(8) };
    const single = { count: 1, dailyCounts: dailyCounts(0), stdDevTimeConsumed: null };
    expect(summary).toEqual({
        eventStatistics: [
            { event: 'read', ...frequent, avgTimeConsumed: 6 },
            { event: 'write', ...single, avgTimeConsumed: 8 }
        ],
        requesterStatistics: [
            { requester: 'read', ...frequent, avgTimeConsumed: 5 },
            { requester: 'alice', ...single, avgTimeConsumed: 10 }
        ]
    });
    expect(aggregations).toBe(1);
});
