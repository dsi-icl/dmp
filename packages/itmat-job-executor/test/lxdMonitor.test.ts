import { enumInstanceStatus, enumMonitorType, enumOpeType, IJob } from '@itmat-broker/itmat-types';
import { db } from '../src/database/database';
import { LXDJobHandler } from '../src/jobHandlers/lxdJobHandler';
import { LXDMonitorHandler } from '../src/jobHandlers/lxdMonitorHandler';

jest.mock('../src/jobHandlers/apiJobHandler', () => ({ APIHandler: class {} }));
jest.mock('../src/database/database', () => ({ db: { collections: {} } }));
jest.mock('@itmat-broker/itmat-commons', () => ({
    LogThrottler: { throttledLog: jest.fn(), resetTracking: jest.fn() }
}));

const userId = 'owner';
const instances = [
    { id: '1', name: 'first', project: 'lab' },
    { id: '2', name: 'second' },
    { id: '3', name: 'third', project: 'lab' }
];

function setup(rows = instances) {
    const find = jest.fn(() => ({ toArray: async () => rows }));
    const updateOne = jest.fn();
    Object.assign(db.collections, { instance_collection: { find, updateOne } });
    const lxdManager = {
        getInstanceLocation: jest.fn().mockResolvedValue('node-a'),
        getInstanceHostIp: jest.fn().mockResolvedValue('10.0.0.1'),
        getInstanceState: jest.fn().mockImplementation(async () => ({ data: { status: 'Running' } })),
        deleteInstance: jest.fn()
    };
    const handler = new LXDMonitorHandler();
    Object.assign(handler, { lxdManager });
    const run = async (operation = enumMonitorType.STATE) => {
        const metadata: IJob['metadata'] = { userId, operation };
        return handler.execute({ metadata } as IJob);
    };
    return { run, find, updateOne, ...lxdManager };
}

test('both LXD handlers use the current collection after an executor restart', async () => {
    const { run, find } = setup([]);
    const handler = await LXDJobHandler.getInstance();
    const current = { find: jest.fn(() => ({ toArray: async () => [] })), findOne: jest.fn().mockResolvedValue(null) };
    Object.assign(db.collections, { instance_collection: current });
    await run();
    const metadata: IJob['metadata'] = { operation: enumOpeType.START, instanceId: 'missing' };
    await handler.execute({ metadata } as IJob);
    expect(find).not.toHaveBeenCalled();
    expect(current.find).toHaveBeenCalledTimes(1);
    expect(current.findOne).toHaveBeenCalledWith({ id: 'missing' });
});

test('resolves each node once per run but reads placement and writes state for every instance', async () => {
    const { run, find, updateOne, getInstanceLocation, getInstanceHostIp, getInstanceState } = setup();
    getInstanceLocation.mockResolvedValueOnce('node-b');
    getInstanceHostIp.mockResolvedValueOnce('10.0.0.2');
    getInstanceState.mockResolvedValueOnce({ data: { status: 'Stopped' } });
    expect(await run()).toEqual({ successful: true });
    expect(find).toHaveBeenCalledWith(
        { userId, status: { $ne: enumInstanceStatus.DELETED } },
        { projection: { _id: 0, id: 1, name: 1, project: 1 } }
    );
    const targets = [['first', 'lab'], ['second', 'default'], ['third', 'lab']];
    expect(getInstanceLocation.mock.calls).toEqual(targets);
    expect(getInstanceState.mock.calls).toEqual(targets);
    expect(getInstanceHostIp.mock.calls).toEqual([['node-b'], ['node-a']]);
    expect(updateOne.mock.calls).toEqual([
        [{ id: '1' }, { $set: { lxdState: { status: 'Stopped', hostIp: '10.0.0.2' }, status: enumInstanceStatus.STOPPED } }],
        [{ id: '2' }, { $set: { lxdState: { status: 'Running', hostIp: '10.0.0.1' }, status: enumInstanceStatus.RUNNING } }],
        [{ id: '3' }, { $set: { lxdState: { status: 'Running', hostIp: '10.0.0.1' }, status: enumInstanceStatus.RUNNING } }]
    ]);

    getInstanceHostIp.mockResolvedValue('10.0.0.3');
    await run();
    expect(getInstanceHostIp).toHaveBeenCalledTimes(3);
    expect(updateOne).toHaveBeenLastCalledWith({ id: '3' }, {
        $set: { lxdState: { status: 'Running', hostIp: '10.0.0.3' }, status: enumInstanceStatus.RUNNING }
    });
});

test('retries a failed host lookup for the next instance on the same node', async () => {
    const { run, getInstanceHostIp, getInstanceState, updateOne } = setup();
    getInstanceHostIp.mockRejectedValueOnce(new Error('Unavailable'));
    await run();
    expect(getInstanceHostIp.mock.calls).toEqual([['node-a'], ['node-a']]);
    expect(getInstanceState.mock.calls).toEqual([['second', 'default'], ['third', 'lab']]);
    expect(updateOne.mock.calls.map(([filter]) => filter.id)).toEqual(['2', '3']);
});

test('reads status for deletion sync and reconciles missing and previously deleted instances', async () => {
    const { run, find, updateOne, getInstanceState, deleteInstance } = setup(instances.map((instance, index) => ({
        ...instance, status: index === 0 ? enumInstanceStatus.DELETED : enumInstanceStatus.RUNNING
    })));
    getInstanceState.mockResolvedValueOnce({ data: { status: 'Running' } }).mockRejectedValueOnce(new Error('404'));
    expect(await run(enumMonitorType.SYNC_DELETION)).toEqual({
        successful: true, result: 'Synchronized deletion status for 2 instances'
    });
    expect(find).toHaveBeenCalledWith({ userId }, { projection: { _id: 0, id: 1, name: 1, project: 1, status: 1 } });
    expect(deleteInstance.mock.calls).toEqual([['first', 'lab']]);
    expect(updateOne.mock.calls).toEqual([[{ id: '2' }, { $set: { status: enumInstanceStatus.DELETED } }]]);
});
