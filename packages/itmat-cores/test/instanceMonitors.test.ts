/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Mailer } from '@itmat-broker/itmat-commons';
import { enumJobStatus, enumJobType } from '@itmat-broker/itmat-types';
import { InstanceCore } from '../src/coreFunc/instanceCore';
import { JobCore } from '../src/coreFunc/jobCore';
import type { UserCore } from '../src/coreFunc/userCore';
import type { DBType } from '../src/database/database';
import type { IConfiguration } from '../src/utils';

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
    } finally {
        await client.close();
        await server.stop();
    }
});
