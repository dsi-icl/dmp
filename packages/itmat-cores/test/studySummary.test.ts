/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JobPoller, ObjectStore } from '@itmat-broker/itmat-commons';
import { defaultSettings, enumJobType, enumStudyRoles, enumUserTypes, IJobPollerConfig, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { refreshStudySummary, scheduleStudySummary } from '../src/coreFunc/studySummary';
import { DataCore } from '../src/coreFunc/dataCore';
import { StudyCore } from '../src/coreFunc/studyCore';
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
    await database.collection('jobs').createIndex({ id: 1 }, { unique: true });
    const db = { collections: {
        jobs_collection: database.collection('jobs'),
        cache_collection: database.collection('cache'),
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

beforeEach(async () => {
    await client.db().collection('jobs').deleteMany({});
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
        { parameters: { studyId }, requester: 'reader', event: 'data.getStudyFilesPage' },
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
        dataByUsers: [{ userId: 'reader', count: 3 }]
    });
    expect(summary.dataByUploaders).toHaveLength(2);
    expect(reads.sort()).toEqual(['data', 'data', 'data', 'fields', 'fields', 'logs']);
});

test('coalesces concurrent dashboard misses and serves an exact summary without a data scan', async () => {
    const initial = await Promise.all(Array.from({ length: 10 }, async () => core.getStudyDashboardSummary(admin, 'study')));
    expect(initial.every(row => row.status === 'PENDING' && row.summary === null)).toBe(true);
    expect(await client.db().collection('jobs').countDocuments()).toBe(1);
    await worker().checkForJobs();
    const expected = await core.getStudySummary(admin, 'study');
    reads.length = 0;
    const cached = await core.getStudyDashboardSummary(admin, 'study');
    expect(cached).toMatchObject({ status: 'FINISHED', updatedAt: expect.any(Number) });
    expect(cached.summary).toEqual({ ...expected, dataByUploaders: expect.arrayContaining(expected.dataByUploaders) });
    expect(cached.summary?.dataByUploaders).toHaveLength(expected.dataByUploaders.length);
    expect(reads.sort()).toEqual(['fields', 'fields', 'logs']);
});

function worker(action: IJobPollerConfig['action'] = async job => refreshStudySummary(core.db.collections, job)) {
    return new JobPoller({
        identity: 'summary', jobType: enumJobType.STUDY_SUMMARY,
        jobCollection: core.db.collections.jobs_collection, jobSchedulerConfig: defaultSettings.systemConfig.jobSchedulerConfig,
        action
    });
}

test('denies unauthorized or deleted-study requests before reading or scheduling summaries', async () => {
    const stranger = { id: 'stranger' } as IUserWithoutToken;
    await expect(core.getStudyDashboardSummary(undefined, 'study')).rejects.toThrow();
    await expect(core.getStudyDashboardSummary(stranger, 'study')).rejects.toThrow();
    await expect(core.refreshStudyDashboardSummary(stranger, 'study')).rejects.toThrow();
    await client.db().collection('studies').insertOne({ id: 'deleted', life: { deletedTime: 1 } });
    await expect(core.getStudyDashboardSummary(admin, 'deleted')).rejects.toThrow();
    await expect(core.refreshStudyDashboardSummary(admin, 'deleted')).rejects.toThrow();
    expect(await client.db().collection('jobs').countDocuments()).toBe(0);
});

test('a write during refresh leaves the latest revision pending, preserving the last good result even on failure', async () => {
    const db = client.db();
    const studyId = 'concurrent';
    await db.collection('studies').insertOne({ id: studyId });
    const read = async () => core.getStudyDashboardSummary(admin, studyId);
    const insert = async () => {
        await db.collection('data').insertOne({ studyId, value: 7, life: { createdUser: 'new' } });
        await scheduleStudySummary(core.db.collections.jobs_collection, studyId, admin.id);
    };
    await insert();
    await worker().checkForJobs();
    const original = await read();
    expect(original.summary?.numberOfDataRecords).toBe(1);
    await insert();
    await worker(async job => {
        const old = await refreshStudySummary(core.db.collections, job);
        await insert();
        return old;
    }).checkForJobs();
    expect(await read()).toEqual({ ...original, status: 'PENDING' });
    await worker(async () => ({ successful: false, error: 'fixture' })).checkForJobs();
    expect(await read()).toEqual({ ...original, status: 'ERROR' });
    await core.refreshStudyDashboardSummary(admin, studyId);
    await worker().checkForJobs();
    expect(await read()).toMatchObject({ status: 'FINISHED', summary: { numberOfDataRecords: 3 } });
    const finished = await core.db.collections.jobs_collection.findOne({ 'metadata.studyId': studyId });
    expect(finished?.history).toHaveLength(1);
    expect(finished?.claim).toBeUndefined();
});

test('deleting data and publishing a version refresh the same job without a dashboard visit', async () => {
    const db = client.db();
    const studyId = 'mutations';
    await db.collection('studies').insertOne({ id: studyId, dataVersions: [], currentDataVersion: -1 });
    await db.collection('roles').insertOne({
        studyId, users: [admin.id], life: { deletedTime: null }, studyRole: enumStudyRoles.STUDY_MANAGER,
        dataPermissions: [{ permission: 7, fields: ['^field$'], includeUnVersioned: true }]
    });
    const study = new StudyCore(core.db, core.objStore, core.permissionCore, core.fileCore);
    await core.deleteData(admin, studyId, 'field', {});
    await worker().checkForJobs();
    const job = await core.db.collections.jobs_collection.findOne({ 'metadata.studyId': studyId });
    expect(job?.metadata['counts']).toMatchObject({ numberOfUnversionedDeletes: 1, numberOfVersionedDeletes: 0 });
    await study.createDataVersion(admin, studyId, 'release', '1');
    await worker().checkForJobs();
    const updated = await core.db.collections.jobs_collection.findOne({ id: job?.id });
    expect(updated?.metadata['counts']).toMatchObject({ numberOfUnversionedDeletes: 0, numberOfVersionedDeletes: 1 });
    expect(updated?.counter).toBe(2);
});

test('matches indexed and fallback counts for missing uploaders, nulls and array deletes; fields and logs stay live', async () => {
    const db = client.db();
    const studyId = 'indexed';
    await db.collection('studies').insertOne({ id: studyId });
    await db.collection('data').createIndex({ 'studyId': 1, 'life.createdUser': 1 });
    await db.collection('data').insertMany([
        { studyId, value: 3, life: {} }, { studyId, value: null, life: { createdUser: null } },
        { studyId, dataVersion: 'v1', value: [null], life: { createdUser: 'user' } }
    ]);
    for (const extra of [0, 4]) {
        if (extra) await db.collection('data').insertMany(Array.from({ length: extra }, (_, i) => ({
            studyId, value: i, life: { createdUser: 'u' + i }
        })));
        await core.refreshStudyDashboardSummary(admin, studyId);
        await worker().checkForJobs();
        await db.collection('fields').insertOne({ studyId, fieldId: 'new-' + extra });
        await db.collection('logs').insertOne({ parameters: { studyId }, requester: 'reader', event: 'GET_STUDY' });
        const expected = await core.getStudySummary(admin, studyId);
        const { summary } = await core.getStudyDashboardSummary(admin, studyId);
        expect(summary).toEqual({ ...expected, dataByUploaders: expect.arrayContaining(expected.dataByUploaders) });
        expect(summary?.dataByUploaders).toHaveLength(expected.dataByUploaders.length);
    }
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
