/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumUserTypes, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { DataCore } from '../src/coreFunc/dataCore';
import { FileCore } from '../src/coreFunc/fileCore';
import { PermissionCore } from '../src/coreFunc/permissionCore';
import { DataTransformationCore } from '../src/coreFunc/transformationCore';
import { UtilsCore } from '../src/coreFunc/utilsCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: DataCore;
const admin = { id: 'admin', type: enumUserTypes.ADMIN } as IUserWithoutToken;
const reads: string[] = [];

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const database = client.db();
    const db = { collections: {
        roles_collection: database.collection('roles'),
        studies_collection: database.collection('studies'),
        data_collection: database.collection('data'),
        field_dictionary_collection: database.collection('fields'),
        log_collection: database.collection('logs')
    } } as unknown as DBType;
    const store = new ObjectStore();
    const utils = new UtilsCore();
    core = new DataCore(db, store, new FileCore(db, store), new PermissionCore(db), utils, new DataTransformationCore(utils));
    await database.collection('studies').insertMany([{ id: 'study' }, { id: 'empty' }]);
    client.on('commandStarted', ({ commandName, command }) => {
        if (['data', 'fields', 'logs'].includes(command[commandName])) reads.push(command[commandName]);
    });
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

test('counts versions, deletes and uploaders in three data reads without mixing studies', async () => {
    const database = client.db();
    const studyId = 'study';
    const first = { studyId, life: { createdUser: 'first' }, dataVersion: 'v1' };
    const second = { studyId, life: { createdUser: 'second' }, dataVersion: null };
    await database.collection('data').insertMany([
        { ...first, value: 0 }, { ...first, value: false }, { ...first, value: null }, { ...first, value: [1, null] },
        { ...second, value: '' }, { ...second, value: [] }, { ...second, value: null },
        { ...first, value: 42 }, { ...first, value: 7 }, { ...first, value: null },
        { studyId, life: first.life },
        { ...first, studyId: 'other', value: 42 }
    ]);
    await database.collection('fields').insertMany([
        { studyId, fieldId: 'a', dataVersion: 'v1' }, { studyId, fieldId: 'a', dataVersion: null },
        { studyId, fieldId: 'b', dataVersion: 'v1' }, { studyId: 'other', fieldId: 'c' }
    ]);
    await database.collection('logs').insertMany([
        { parameters: { studyId }, requester: 'reader', event: 'GET_STUDY' },
        { parameters: { studyId }, requester: 'reader', event: 'data.getStudyData' },
        { parameters: { studyId }, requester: 'reader', event: 'other' },
        { parameters: { studyId: 'other' }, requester: 'reader', event: 'GET_STUDY' }
    ]);

    reads.length = 0;
    const summary = await core.getStudySummary(admin, studyId);
    expect(summary).toEqual({
        numberOfDataRecords: 11, numberOfDataAdds: 6, numberOfDataDeletes: 5,
        numberOfVersionedRecords: 7, numberOfVersionedAdds: 4, numberOfVersionedDeletes: 3,
        numberOfUnversionedRecords: 4, numberOfUnversionedAdds: 2, numberOfUnversionedDeletes: 2,
        numberOfFields: 2, numberOfVersionedFields: 1, numberOfUnversionedFields: 1,
        dataByUploaders: expect.arrayContaining([{ userId: 'first', count: 8 }, { userId: 'second', count: 3 }]),
        dataByUsers: [{ userId: 'reader', count: 2 }]
    });
    expect(summary.dataByUploaders).toHaveLength(2);
    expect(reads.sort()).toEqual(['data', 'data', 'data', 'fields', 'fields', 'logs']);
});

test('returns zero counts and empty lists for a study without data', async () => {
    expect(await core.getStudySummary(admin, 'empty')).toEqual({
        numberOfDataRecords: 0, numberOfDataAdds: 0, numberOfDataDeletes: 0,
        numberOfVersionedRecords: 0, numberOfVersionedAdds: 0, numberOfVersionedDeletes: 0,
        numberOfUnversionedRecords: 0, numberOfUnversionedAdds: 0, numberOfUnversionedDeletes: 0,
        numberOfFields: 0, numberOfVersionedFields: 0, numberOfUnversionedFields: 0,
        dataByUploaders: [], dataByUsers: []
    });
});
