/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Mailer } from '@itmat-broker/itmat-commons';
import { enumInstanceStatus, enumJobStatus, enumJobType, enumOpeType, IInstance } from '@itmat-broker/itmat-types';
import { InstanceCore } from '../src/coreFunc/instanceCore';
import { JobCore } from '../src/coreFunc/jobCore';
import type { UserCore } from '../src/coreFunc/userCore';
import type { DBType } from '../src/database/database';
import type { IConfiguration } from '../src/utils';

test('resets an expired lifespan once but still requests a stop for a running instance at zero', async () => {
    const expired = { id: 'expired', config: {}, createAt: 0, lifeSpan: 1, status: enumInstanceStatus.STOPPED };
    const running = { ...expired, id: 'running', lifeSpan: 0, status: enumInstanceStatus.RUNNING };
    const instances = {
        find: () => ({ toArray: async () => [{ ...expired }, { ...running }] }),
        updateOne: jest.fn()
    };
    const db = { collections: { instance_collection: instances } } as unknown as DBType;
    const jobs = new JobCore(db);
    jest.spyOn(jobs, 'hasPendingMonitor').mockResolvedValue(true);
    const core = new InstanceCore(db, {} as Mailer, {} as IConfiguration, jobs, {} as UserCore);
    const stop = jest.spyOn(core, 'startStopInstance').mockResolvedValue(running as IInstance);

    expect((await core.getInstances('owner')).map(i => i.lifeSpan)).toEqual([0, 0]);
    expect(stop).toHaveBeenCalledWith('owner', 'running', enumOpeType.STOP);
    expect(instances.updateOne).toHaveBeenCalledWith({ id: 'expired' }, { $set: { lifeSpan: 0 } });
    expired.lifeSpan = 0;
    running.status = enumInstanceStatus.STOPPING;
    await core.getInstances('owner');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(instances.updateOne).toHaveBeenCalledTimes(1);
});

test('checks pending monitors without fetching histories or rescheduling claimed jobs', async () => {
    const server = await MongoMemoryServer.create();
    const client = new MongoClient(server.getUri(), { monitorCommands: true });
    try {
        await client.connect();
        const jobs = client.db().collection('jobs');
        const instances = client.db().collection('instances');
        const db = { collections: { jobs_collection: jobs, instance_collection: instances } } as unknown as DBType;
        const core = new InstanceCore(db, {} as Mailer, {} as IConfiguration, new JobCore(db), {} as UserCore);
        const userId = 'owner';
        const status = 'Update Instance Status of User: owner';
        const sync = 'Synchronize Deleted Instances for User: owner';
        const pending = { type: enumJobType.LXD_MONITOR, status: enumJobStatus.PENDING };
        const history = [{ time: 1, status: 'SUCCESS' }];
        await jobs.insertMany([
            { ...pending, name: status, claim: { id: 'worker' }, history },
            { ...pending, name: sync, status: enumJobStatus.CANCELLED },
            { ...pending, name: sync, type: enumJobType.LXD },
            { ...pending, name: 'Synchronize Deleted Instances for User: other' }
        ]);
        await instances.insertOne({ id: 'lab', userId, status: 'RUNNING', config: {}, createAt: Date.now(), lifeSpan: 3600000 });
        const reads: unknown[] = [];
        client.on('commandStarted', ({ command }) => {
            if (command['find'] === 'jobs') reads.push(command);
        });

        expect(await core.getInstances(userId)).toMatchObject([{ id: 'lab' }]);
        expect(await core.getContainerIP('lab', userId)).toBeNull();
        expect(reads).toMatchObject([status, sync, status].map(name => ({
            filter: { ...pending, name }, limit: 1, projection: { _id: 1 }
        })));
        expect(await jobs.countDocuments({ ...pending, name: sync })).toBe(1);
        expect(await jobs.find({ ...pending, name: status }).toArray()).toMatchObject([{ history }]);

        const eth0 = { addresses: [{ family: 'inet', address: '127.0.0.1' }] };
        await instances.updateOne({ id: 'lab' }, { $set: {
            instanceToken: 'omit', lxdState: { hostIp: '127.0.0.2', network: { eth0, other: {} } }, hostMapPort: 30100
        } });
        const instance = await core.getProxyInstance('lab');
        expect(instance).toEqual({
            id: 'lab', userId, status: 'RUNNING', hostMapPort: 30100,
            lxdState: { hostIp: '127.0.0.2', network: { eth0 } }
        });
        if (!instance) throw new Error('Missing routing record');
        const read = jest.spyOn(instances, 'findOne');
        expect(await core.getContainerIP(instance, userId)).toMatchObject({ ip: '127.0.0.1' });
        await expect(core.getContainerIP(instance, 'other')).rejects.toThrow('not authorized');
        expect(read).not.toHaveBeenCalled();
    } finally {
        await client.close();
        await server.stop();
    }
});
