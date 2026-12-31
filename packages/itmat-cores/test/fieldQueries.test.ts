/** @jest-environment node */
import { AggregationCursor, MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumConfigType, enumCoreErrors, enumDataTypes, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { DataCore } from '../src/coreFunc/dataCore';
import { FileCore } from '../src/coreFunc/fileCore';
import { PermissionCore } from '../src/coreFunc/permissionCore';
import { DataTransformationCore } from '../src/coreFunc/transformationCore';
import { UtilsCore } from '../src/coreFunc/utilsCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: DataCore;
const requester = { id: 'reader' } as IUserWithoutToken;
const reads: string[] = [];
const metadataReads: string[] = [];
const roleProjections: unknown[] = [];
const metadataProjections: unknown[] = [];
const fieldQueries: unknown[] = [];
const fieldSorts: unknown[] = [];
const fieldLimits: unknown[] = [];
const fieldProjections: unknown[] = [];
const fieldResults: unknown[] = [];
const dataPipelines: Record<string, unknown>[][] = [];

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const database = client.db();
    const db = { collections: {
        jobs_collection: database.collection('jobs'),
        roles_collection: database.collection('roles'),
        studies_collection: database.collection('studies'),
        configs_collection: database.collection('configs'),
        field_dictionary_collection: database.collection('fields'),
        data_collection: database.collection('data'),
        colddata_collection: database.collection('cold')
    } } as unknown as DBType;
    const store = new ObjectStore();
    const utils = new UtilsCore();
    core = new DataCore(db, store, new FileCore(db, store), new PermissionCore(db), utils, new DataTransformationCore(utils));

    const studyId = 'study';
    const life = { createdTime: 1, createdUser: 'owner', deletedTime: null };
    await database.collection('studies').insertOne({ id: studyId, life, currentDataVersion: 0, dataVersions: [{ id: 'v1' }] });
    await database.collection('configs').insertOne({ key: studyId, type: enumConfigType.STUDYCONFIG });
    await database.collection('roles').insertOne({
        studyId, life, users: [requester.id],
        dataPermissions: [{ fields: ['^visible'], permission: 4, dataProperties: { site: ['^A$'] }, includeUnVersioned: true }]
    });

    const fieldIds = Array.from({ length: 100 }, (_, i) => 'visible' + i);
    const fields = [...fieldIds, 'hidden', 'visibleByVisit', 'visibleDeleted', 'visibleSecondVisit', 'visibleOwned'].map(fieldId => ({
        studyId, fieldId, life, dataVersion: 'v1', dataType: enumDataTypes.INTEGER,
        properties: fieldId.endsWith('Visit') ? [{ name: 'visit' }] : []
    }));
    await database.collection('fields').insertMany(fields);
    const rows = fields.map(({ fieldId }) => ({
        studyId, fieldId, life, dataVersion: 'v1', value: 1, properties: { subject: 's', visit: 1, site: 'A' }
    }));
    const data = [
        ...rows,
        { ...rows[0], fieldId: 'visibleOwned', value: 4, properties: { subject: 's', site: 'B' }, life: { ...life, createdTime: 2, createdUser: requester.id } },
        { ...rows[0], dataVersion: 'v2', value: 2, life: { ...life, createdTime: 2 } },
        { ...rows[1], properties: { subject: 's', site: 'B' }, value: 3, life: { ...life, createdTime: 3 } },
        { ...rows[0], fieldId: 'visibleByVisit', properties: { subject: 's', visit: 2, site: 'A' } },
        { ...rows[0], fieldId: 'visibleByVisit', properties: { subject: 's', visit: 3, site: 'A' } },
        {
            ...rows[0], fieldId: 'visibleByVisit', properties: { subject: 's', visit: 3, site: 'A' },
            id: 'removed', metadata: { note: 'obsolete' }, value: null, life: { ...life, createdTime: 2, deletedTime: 2 }
        },
        { ...rows[0], fieldId: 'visibleDeleted', value: null, life: { ...life, createdTime: 4, deletedTime: 4 } }
    ];
    await database.collection('data').insertMany(data);
    await database.collection('cold').insertMany(data);
    client.on('commandStarted', ({ command }) => {
        if (['roles', 'studies'].includes(command['find'])) metadataReads.push(command['find']);
        if (command['find'] === 'roles') roleProjections.push(command['projection']);
        if (['studies', 'configs'].includes(command['find'])) metadataProjections.push(command['projection']);
        if (['data', 'cold'].includes(command['aggregate'])) {
            reads.push(command['aggregate']);
            dataPipelines.push(command['pipeline']);
        }
        if (command['aggregate'] === 'fields') {
            fieldQueries.push(command['pipeline'][0].$match);
            fieldSorts.push(command['pipeline'].find((stage: Record<string, unknown>) => '$sort' in stage)?.$sort);
            fieldProjections.push(command['pipeline'][1].$project);
            fieldLimits.push(command['pipeline'][2].$limit);
        }
    });
    client.on('commandSucceeded', ({ commandName, reply }) => {
        if (commandName !== 'aggregate' && commandName !== 'getMore') return;
        const { cursor } = reply as { cursor: { ns: string; firstBatch?: unknown[]; nextBatch?: unknown[] } };
        if (cursor.ns === database.databaseName + '.fields') fieldResults.push(...(cursor.firstBatch ?? cursor.nextBatch ?? []));
    });
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(() => {
    reads.length = 0;
    metadataReads.length = 0;
    roleProjections.length = 0;
    metadataProjections.length = 0;
    fieldQueries.length = 0;
    fieldSorts.length = 0;
    fieldLimits.length = 0;
    fieldProjections.length = 0;
    fieldResults.length = 0;
    dataPipelines.length = 0;
});

test('loads version IDs only when needed and checks config existence without reading file blocks', async () => {
    const fields = ['visible0'];
    const byVersion = await core.getStudyData(requester, 'study', fields, 'v1');
    expect(byVersion).toMatchObject([{ fieldId: 'visible0', value: 1 }]);
    expect(await core.getStudyData(requester, 'study', fields)).toEqual(byVersion);
    expect(await core.getStudyFiles(requester, 'study', [], null)).toEqual([]);
    expect(metadataProjections).toEqual([
        { _id: 1 }, { _id: 1 },
        { '_id': 0, 'id': 1, 'currentDataVersion': 1, 'dataVersions.id': 1 }, { _id: 1 },
        { _id: 1 }, { _id: 1 }
    ]);
});

test('still rejects a missing configuration and a deleted study before reading data', async () => {
    const db = client.db();
    const studyId = 'no-config';
    await db.collection('roles').insertOne({ studyId, users: [requester.id], life: { deletedTime: null } });
    await db.collection('studies').insertOne({ id: studyId, life: { deletedTime: null } });
    try {
        await expect(core.getDataLatest(requester, studyId)).rejects.toThrow('Study config not found.');
        await db.collection('studies').updateOne({ id: studyId }, { $set: { 'life.deletedTime': 1 } });
        await expect(core.getStudyData(requester, studyId, [], 'v1')).rejects.toThrow('Study does not exist.');
        expect(fieldQueries).toEqual([]);
        expect(reads).toEqual([]);
    } finally {
        await db.collection('roles').deleteOne({ studyId });
        await db.collection('studies').deleteOne({ id: studyId });
    }
});

test('limits dictionary reads to the requested IDs without granting access to hidden fields', async () => {
    const ids = ['visible1', 'hidden', 'visible0'];
    const fields = await core.getStudyFields(requester, 'study', 'v1', ids);
    expect(fields[0]).toMatchObject({ studyId: 'study', dataVersion: 'v1', dataType: enumDataTypes.INTEGER, life: { deletedTime: null } });
    expect(fields.map(field => field.fieldId).sort()).toEqual(['visible0', 'visible1']);
    const rows = await core.getDataLatest(requester, 'study', ids);
    expect(rows.map(row => row.fieldId)).toEqual(['visible1', 'visible0']);
    expect(fieldProjections).toEqual([undefined, undefined]);
    expect(fieldSorts).toEqual([{ 'life.createdTime': -1 }, { 'life.createdTime': -1 }]);
    expect(fieldQueries).toHaveLength(2);
    for (const match of fieldQueries) {
        expect(match).toMatchObject({ $and: expect.arrayContaining([{ fieldId: { $in: ids } }]) });
    }
});

test('keeps upload options and role restrictions separate across fields, rows and requests', async () => {
    const writer = { ...requester, id: 'category-writer' };
    const db = client.db();
    const studyId = 'study';
    const life = { deletedTime: null };
    const field = { studyId, life, dataVersion: 'v1', dataType: enumDataTypes.CATEGORICAL };
    const role = { studyId, life, users: [writer.id] };
    const siteA = { permission: 6, fields: ['^choice'], dataProperties: { site: ['^A$'] } };
    const siteB = { permission: 6, fields: ['^choice2$'], dataProperties: { site: ['^B$'] } };
    const clip = { fieldId: 'choice1', value: '01', properties: { site: 'A' } };
    const second = { fieldId: 'choice2', value: '1', properties: { site: 'B' } };
    const siteVerifier = [[{ formula: { type: 'SELF' }, condition: 'string:=', value: 'A' }]];
    try {
        await db.collection('fields').insertMany([
            {
                ...field, fieldId: 'choice1', description: 'Category', verifier: [],
                properties: [{ name: 'site', description: 'Study site', required: true, verifier: siteVerifier }],
                categoricalOptions: [{ code: '01', description: 'First option', life, metadata: {} }]
            },
            { ...field, fieldId: 'choice2', categoricalOptions: [{ code: '1' }] }
        ]);
        await db.collection('roles').insertMany([
            { ...role, dataPermissions: [siteA, { ...siteA, fields: ['^choice1$'] }] },
            { ...role, dataPermissions: [siteB] }
        ]);
        const results = await core.uploadData(writer, studyId, [
            clip, { ...clip, properties: second.properties }, { ...clip, value: '1' },
            second, { ...second, properties: clip.properties }, { ...second, value: '99999' }
        ]);
        expect(await db.collection('jobs').findOne({ id: 'study-summary:study' })).toMatchObject({
            status: 'PENDING', metadata: { revision: 1 }
        });
        expect(results).toMatchObject([
            { id: '0', successful: true },
            { id: '1', successful: false, code: enumCoreErrors.NO_PERMISSION_ERROR },
            { id: '2', successful: false, code: enumCoreErrors.CLIENT_MALFORMED_INPUT },
            { id: '3', successful: true },
            { id: '4', successful: false, code: enumCoreErrors.NO_PERMISSION_ERROR },
            { id: '5', successful: true }
        ]);
        expect(fieldResults).toContainEqual({
            fieldId: 'choice1', dataType: enumDataTypes.CATEGORICAL, verifier: [],
            properties: [{ name: 'site', required: true, verifier: siteVerifier }],
            categoricalOptions: [{ code: '01' }]
        });
        const [definition] = await core.getStudyFields(writer, studyId, 'v1', [clip.fieldId]);
        expect(definition.categoricalOptions?.[0].description).toBe('First option');
        await db.collection('fields').updateOne({ studyId, fieldId: clip.fieldId }, { $set: { categoricalOptions: [{ code: '2' }] } });
        expect(await core.uploadData(writer, studyId, [clip, { ...clip, value: '2' }])).toMatchObject([
            { successful: false, code: enumCoreErrors.CLIENT_MALFORMED_INPUT }, { successful: true }
        ]);
        expect((await db.collection('data').distinct('value', { 'life.createdUser': writer.id })).sort()).toEqual(['01', '1', '2', '99999']);
    } finally {
        await db.collection('roles').deleteMany({ users: writer.id });
        await db.collection('fields').deleteMany({ studyId, fieldId: { $in: [clip.fieldId, second.fieldId] } });
        await db.collection('data').deleteMany({ 'life.createdUser': writer.id });
    }
});

test('reuses upload metadata, checks permissions per row and reloads roles on the next request', async () => {
    const writer = { ...requester, id: 'writer' };
    const db = client.db();
    const role = await db.collection('roles').insertOne({
        studyId: 'study', users: [writer.id], life: { deletedTime: null },
        dataPermissions: [{ fields: ['^visible'], permission: 6, dataProperties: { site: ['^A$'] } }]
    });
    const clip = { fieldId: 'visible0', value: '42', properties: { site: 'A' } };
    try {
        const results = await core.uploadData(writer, 'study', [
            clip, { ...clip, properties: { site: 'B' } }, { ...clip, fieldId: 'hidden' }, { ...clip, fieldId: 'visible1' }
        ]);
        expect(results).toMatchObject([
            { id: '0', successful: true },
            { id: '1', successful: false, code: enumCoreErrors.NO_PERMISSION_ERROR },
            { id: '2', successful: false, code: enumCoreErrors.NO_PERMISSION_ERROR },
            { id: '3', successful: true }
        ]);
        expect(metadataReads.sort()).toEqual(['roles', 'studies']);
        expect(fieldQueries).toMatchObject([{ $and: expect.arrayContaining([{ fieldId: { $in: ['visible0', 'hidden', 'visible1'] } }]) }]);
        await db.collection('roles').updateOne({ _id: role.insertedId }, { $set: { 'dataPermissions.0.permission': 4 } });
        expect(await core.uploadData(writer, 'study', [clip])).toMatchObject([{ successful: false, code: enumCoreErrors.NO_PERMISSION_ERROR }]);
        expect(await db.collection('data').countDocuments({ 'life.createdUser': writer.id })).toBe(2);
    } finally {
        await db.collection('roles').deleteOne({ _id: role.insertedId });
        await db.collection('data').deleteMany({ 'life.createdUser': writer.id });
    }
});

test.each(['data', 'cold', 'latest'])('reads roles and study once for selected fields (%s)', async mode => {
    const ids = ['visible1', 'hidden', 'visible0'];
    const rows = mode === 'latest'
        ? await core.getDataLatest(requester, 'study', ids)
        : await core.getStudyData(requester, 'study', ids, 'v1', undefined, false, false, mode === 'cold');
    expect(rows).toMatchObject([{ fieldId: 'visible1', value: 1 }, { fieldId: 'visible0', value: mode === 'latest' ? 2 : 1 }]);
    expect(metadataReads.sort()).toEqual(['roles', 'studies']);
    expect(roleProjections).toEqual([{ _id: 0, dataPermissions: 1 }]);
    expect(fieldQueries).toHaveLength(1);
    expect(fieldResults).toHaveLength(2);
    expect(fieldResults).toEqual(expect.arrayContaining([
        { fieldId: 'visible0', properties: [] }, { fieldId: 'visible1', properties: [] }
    ]));
    expect(reads).toEqual([mode === 'data' ? 'data' : 'cold']);
});

test('checks only active membership for the requested user and study on every call', async () => {
    const roles = client.db().collection('roles');
    const user = { ...requester, id: 'file-user' };
    const role = await roles.insertOne({ users: [user.id], studyId: 'study', life: { deletedTime: null } });
    try {
        expect(await core.permissionCore.hasStudyRole(user, 'study')).toBe(true);
        expect(await core.permissionCore.hasStudyRole(user, 'other')).toBe(false);
        expect(await core.permissionCore.hasStudyRole({ ...user, id: 'stranger' }, 'study')).toBe(false);
        await roles.updateOne({ _id: role.insertedId }, { $set: { 'life.deletedTime': 1 } });
        expect(await core.permissionCore.hasStudyRole(user, 'study')).toBe(false);
    } finally {
        await roles.deleteOne({ _id: role.insertedId });
    }
});

test('a direct role-based read still checks the requester against the study', async () => {
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const other = { ...requester, id: 'other' };
    await expect(core.getDataByRoles(other, roles, 'study', ['v1'], ['visible0'])).rejects.toThrow(enumCoreErrors.NO_PERMISSION_ERROR);
    expect(reads).toEqual([]);
});

test('trims definitions before sorting only for unbounded query reads', async () => {
    await core.getStudyData(requester, 'study');
    expect(fieldResults).toHaveLength(104);
    expect(fieldResults).toContainEqual({ fieldId: 'visibleByVisit', properties: [{ name: 'visit' }] });
    expect(fieldQueries).toHaveLength(1);
    expect(fieldProjections).toEqual([{ _id: 0, fieldId: 1, dataType: 1, properties: 1, life: 1 }]);
    const fields = await core.getStudyFields(requester, 'study');
    expect(fields[0]).toMatchObject({ studyId: 'study', dataVersion: 'v1' });
    expect(fieldProjections[1]).toBeUndefined();
    expect(fieldSorts).toEqual([{ 'life.createdTime': -1 }, { 'fieldId': 1, 'life.createdTime': -1 }]);
});

test('skips dictionary and data reads for an empty selection', async () => {
    expect(await core.getDataLatest(requester, 'study', [])).toEqual([]);
    expect(fieldQueries).toEqual([]);
    expect(reads).toEqual([]);
});

test.each([false, true])('batches 100 compatible fields and restores requested order (cold: %s)', async cold => {
    const ids = Array.from({ length: 100 }, (_, i) => 'visible' + (99 - i));
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const rows = await core.getDataByRoles(requester, roles, 'study', ['v1'], ids, cold);
    expect(rows.map(row => row.fieldId)).toEqual(ids);
    expect(fieldQueries).toMatchObject([{ $and: expect.arrayContaining([{ fieldId: { $in: ids } }]) }]);
    expect(rows.every(row => row.value === 1 && row.dataVersion === 'v1')).toBe(true);
    expect(reads).toEqual(Array(5).fill(cold ? 'cold' : 'data'));
});

test('returns a single multi-row result without copying the cursor array', async () => {
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const fetch = jest.spyOn(AggregationCursor.prototype, 'toArray');
    try {
        const rows = await core.getDataByRoles(requester, roles, 'study', ['v1'], ['visibleByVisit']);
        expect(rows).toHaveLength(2);
        expect(rows).toBe(await fetch.mock.results.at(-1)?.value);
    } finally {
        fetch.mockRestore();
    }
});

test('repeats the entire visit group in order without reading it twice', async () => {
    const ids = ['visibleByVisit', 'hidden', 'visible0', 'visibleDeleted', 'visibleByVisit'];
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const rows = await core.getDataByRoles(requester, roles, 'study', ['v1'], ids);
    expect(rows.map(row => row.fieldId)).toEqual(['visibleByVisit', 'visibleByVisit', 'visible0', 'visibleByVisit', 'visibleByVisit']);
    expect(rows.slice(3)).toEqual(rows.slice(0, 2));
    expect(reads).toEqual(['data', 'data']);
});

test('keeps property groups, field restrictions, duplicates and deletion semantics', async () => {
    const ids = ['visible1', 'hidden', 'visibleSecondVisit', 'visibleByVisit', 'visibleDeleted', 'visible0', 'visible1'];
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const rows = await core.getDataByRoles(requester, roles, 'study', ['v1'], ids);
    expect(rows.map(row => row.fieldId)).toEqual(['visible1', 'visibleSecondVisit', 'visibleByVisit', 'visibleByVisit', 'visible0', 'visible1']);
    expect(rows.filter(row => row.fieldId === 'visibleByVisit').map(row => row.properties['visit']).sort()).toEqual([1, 2]);
    expect(reads).toEqual(['data', 'data', 'data']);
});

test.each(['data', 'cold', 'latest'])('drops unused metadata before grouping multi-row fields (%s)', async mode => {
    const fieldId = 'visibleByVisit';
    const ids = [fieldId];
    const rows = mode === 'latest'
        ? await core.getDataLatest(requester, 'study', ids)
        : await core.getStudyData(requester, 'study', ids, 'v1', undefined, false, false, mode === 'cold');
    const visits = mode === 'latest' ? [1, 2, 3] : [1, 2];
    const expected = visits.map(visit => ({
        studyId: 'study', fieldId, properties: { subject: 's', visit, site: 'A' }, value: visit === 3 ? null : 1,
        ...(mode === 'latest' ? {} : { dataVersion: 'v1' })
    }));
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
    const pipeline = dataPipelines[0];
    const group = pipeline.findIndex(stage => '$group' in stage);
    expect(pipeline[group - 1]).toMatchObject({ $project: { _id: 0, id: 0, metadata: 0 } });
});

test('single-field and full dictionary reads do not fall back to an older live definition', async () => {
    const fields = client.db().collection('fields');
    const field = { studyId: 'study', fieldId: 'visibleRetired', dataVersion: 'v1' };
    await fields.insertMany([
        { ...field, life: { createdTime: 1, deletedTime: null } },
        { ...field, life: { createdTime: 2, deletedTime: 2 } }
    ]);
    try {
        expect(await core.getStudyFields(requester, 'study', 'v1', [field.fieldId])).toEqual([]);
        const dictionary = await core.getStudyFields(requester, 'study', 'v1');
        expect(dictionary).toHaveLength(104);
        expect(dictionary.map(entry => entry.fieldId)).not.toContain(field.fieldId);
        expect(fieldLimits).toEqual([1, undefined]);
        expect(fieldSorts).toEqual([{ 'life.createdTime': -1 }, { 'fieldId': 1, 'life.createdTime': -1 }]);
    } finally {
        await fields.deleteMany(field);
    }
});

test.each(['data', 'cold', 'latest'])('stops at the newest permitted row only for a single scalar field (%s)', async mode => {
    const read = async (ids: string[]) => mode === 'latest'
        ? core.getDataLatest(requester, 'study', ids)
        : core.getStudyData(requester, 'study', ids, 'v1', undefined, false, false, mode === 'cold');
    expect(await read(['visible1'])).toMatchObject([{ value: 1 }]); // Newer row belongs to another site.
    expect(await read(['visible0'])).toMatchObject([{ value: mode === 'latest' ? 2 : 1 }]);
    expect(await read(['visibleDeleted'])).toMatchObject(mode === 'latest' ? [{ value: null }] : []);
    for (const pipeline of dataPipelines) {
        expect(pipeline.slice(1, 3)).toEqual([{ $sort: { 'life.createdTime': -1 } }, { $limit: 1 }]);
    }

    expect(await read(['visible0', 'visible1'])).toHaveLength(2);
    expect(await read(['visibleByVisit'])).toHaveLength(mode === 'latest' ? 3 : 2);
    expect(fieldLimits).toEqual([1, 1, 1, undefined, 1]);
    for (const pipeline of dataPipelines.slice(3)) {
        expect(pipeline).not.toContainEqual({ $limit: 1 });
    }
});

test('latest reads keep the latest record and omit version information', async () => {
    const rows = await core.getDataLatest(requester, 'study', ['visible1', 'visibleDeleted', 'visible0', 'hidden', 'visibleOwned']);
    expect(rows.map(row => row.value)).toEqual([1, null, 2, 4]);
    expect(rows.every(row => !('dataVersion' in row))).toBe(true);
    expect(reads).toEqual(['cold']);
});

async function groupedReads() {
    const ids = Array.from({ length: 20 }, (_, i) => 'visible' + i);
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const fields = await core.getStudyFields(requester, 'study', 'v1', ids);
    const dictionary = jest.spyOn(core, 'getStudyFields').mockResolvedValue(fields.map(field => ({
        ...field, properties: [{ name: field.fieldId, required: true }]
    })));
    const read = async (cold = false) => core.getDataByRoles(requester, roles, 'study', ['v1'], ids, cold);
    return { ids, read, dictionary };
}

test('starts later fields while a slow field is still running and restores request order', async () => {
    const { ids, read, dictionary } = await groupedReads();
    let started = 0;
    let beforeFirstFinished = 0;
    const fetch = jest.spyOn(AggregationCursor.prototype, 'toArray').mockImplementation(async () => {
        const index = started++;
        if (index === 0) {
            await new Promise(resolve => setImmediate(resolve));
            beforeFirstFinished = started;
        }
        return [{ fieldId: ids[index] }];
    });
    try {
        const rows = await read();
        expect(beforeFirstFinished).toBe(ids.length);
        expect(rows.map(row => row.fieldId)).toEqual(ids);
    } finally {
        fetch.mockRestore();
        dictionary.mockRestore();
    }
});

test('stops scheduling pending field batches after a failed read', async () => {
    const { read, dictionary } = await groupedReads();
    const fetch = jest.spyOn(AggregationCursor.prototype, 'toArray').mockImplementation(async () => {
        await new Promise(resolve => setImmediate(resolve));
        return [];
    }).mockRejectedValueOnce(new Error('read failed'));
    try {
        await expect(read()).rejects.toThrow('read failed');
        await new Promise(resolve => setImmediate(resolve));
        expect(fetch).toHaveBeenCalledTimes(8);
    } finally {
        fetch.mockRestore();
        dictionary.mockRestore();
    }
});

test('shares the eight-query limit across simultaneous normal and cold reads', async () => {
    const { ids, read, dictionary } = await groupedReads();
    let active = 0;
    let peak = 0;
    const fetch = jest.spyOn(AggregationCursor.prototype, 'toArray').mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return [];
    });
    try {
        await Promise.all([read(), read(true)]);
        expect(fetch).toHaveBeenCalledTimes(2 * ids.length);
        expect(peak).toBe(8);
    } finally {
        fetch.mockRestore();
        dictionary.mockRestore();
    }
});
