/** @jest-environment node */
import { EventEmitter } from 'node:events';

const day = 24 * 60 * 60 * 1000;

async function startServer(find: jest.Mock) {
    const server = Object.assign(new EventEmitter(), {
        listening: true,
        listen: jest.fn(function (this: EventEmitter, _port: number, ready: () => void) {
            ready();
            return this;
        })
    });
    jest.doMock('../src/interfaceRunner', () => jest.fn(() => ({
        start: async () => ({ getServer: () => server })
    })));
    jest.doMock('../src/utils/configManager', () => ({ server: { port: 0 } }));
    jest.doMock('../src/database/database', () => ({ db: { collections: { users_collection: { find } } } }));
    jest.doMock('../src/emailer/emailer', () => ({ mailer: {} }));
    await jest.isolateModulesAsync(async () => { await import('../src/index'); });
    await jest.advanceTimersByTimeAsync(0);
    return server;
}

beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

test('checks expiration once at startup and once a day until the server closes', async () => {
    const find = jest.fn(() => ({ toArray: async () => [] }));
    const server = await startServer(find);
    expect(find).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(14 * day);
    expect(find).toHaveBeenCalledTimes(15);
    server.listening = false;
    server.emit('close');
    await jest.advanceTimersByTimeAsync(day);
    expect(find).toHaveBeenCalledTimes(15);
});

test('a failed scan retries without restarting and a slow scan cannot overlap or rearm after close', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    const find = jest.fn(() => ({ toArray: async () => { await slow; return []; } }))
        .mockImplementationOnce(() => { throw new Error('Scan failed'); });
    const server = await startServer(find);
    expect(error).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3 * day);
    expect(server.listen).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledTimes(2);
    server.listening = false;
    server.emit('close');
    finish();
    await jest.advanceTimersByTimeAsync(day);
    expect(find).toHaveBeenCalledTimes(2);
});
