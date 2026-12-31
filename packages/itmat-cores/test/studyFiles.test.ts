/** @jest-environment node */
import { Readable } from 'node:stream';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumCacheStatus, enumConfigType, enumDataTypes, enumFileCategories, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { DataCore } from '../src/coreFunc/dataCore';
import { FileListCache, withFileListWrite } from '../src/coreFunc/fileListCache';
import { FileCore } from '../src/coreFunc/fileCore';
import { PermissionCore } from '../src/coreFunc/permissionCore';
import { DataTransformationCore } from '../src/coreFunc/transformationCore';
import { UtilsCore } from '../src/coreFunc/utilsCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: DataCore;
const requester = { id: 'reader' } as IUserWithoutToken;
const studyFile = { studyId: 'study', fileCategory: enumFileCategories.STUDY_DATA_FILE };
const reads: string[] = [];
const fileReferences: unknown[] = [];
const fileFields: unknown[] = [];
const fileProjections: unknown[] = [];
const uploaderQueries: { filter: unknown; projection: unknown }[] = [];

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const database = client.db();
    const db = { collections: {
        roles_collection: database.collection('roles'),
        studies_collection: database.collection('studies'),
        configs_collection: database.collection('configs'),
        field_dictionary_collection: database.collection('fields'),
        data_collection: database.collection('data'),
        jobs_collection: database.collection('jobs'),
        cache_collection: database.collection('cache'),
        files_collection: database.collection('files'),
        users_collection: database.collection('users')
    } } as unknown as DBType;
    const store = new ObjectStore();
    const utils = new UtilsCore();
    core = new DataCore(db, store, new FileCore(db, store), new PermissionCore(db), utils, new DataTransformationCore(utils));

    const studyId = 'study';
    const life = { createdTime: 1, createdUser: 'owner', deletedTime: null };
    await database.collection('studies').insertOne({ id: studyId, life, currentDataVersion: -1, dataVersions: [] });
    await database.collection('configs').insertOne({ key: studyId, type: enumConfigType.STUDYCONFIG });
    await database.collection('roles').insertOne({
        studyId, life, users: [requester.id],
        dataPermissions: [{ fields: ['^visible'], permission: 4, includeUnVersioned: true }]
    });
    for (const [fieldId, dataVersion, createdUser] of [
        ['visible', null, 'owner'], ['visible', 'v1', 'missing'], ['hidden', null, 'other'], ['visibleNumber', null, 'other']
    ]) {
        const id = fieldId + '-' + dataVersion;
        const dataType = fieldId === 'visibleNumber' ? enumDataTypes.INTEGER : enumDataTypes.FILE;
        await database.collection('fields').insertOne({ studyId, fieldId, dataVersion, dataType, life });
        await database.collection('data').insertOne({ studyId, fieldId, dataVersion, value: id, life });
        await database.collection('files').insertOne({ ...studyFile, id, life: { ...life, createdUser } });
    }
    await database.collection('users').insertMany([
        { id: 'owner', firstname: 'File', lastname: 'Owner' },
        { id: 'other', firstname: 'Other', lastname: 'User' }
    ]);

    client.on('commandStarted', ({ commandName, command }) => {
        if (commandName === 'find' || commandName === 'aggregate') reads.push(command[commandName]);
        if (command['find'] === 'files') fileProjections.push(command['projection']);
        if (command['find'] === 'users') uploaderQueries.push({ filter: command['filter'], projection: command['projection'] });
    });
    client.on('commandSucceeded', ({ commandName, reply }) => {
        if (commandName !== 'aggregate') return;
        const { cursor } = reply as { cursor: { ns: string; firstBatch: unknown[] } };
        if (cursor.ns === database.databaseName + '.data') fileReferences.push(...cursor.firstBatch);
        if (cursor.ns === database.databaseName + '.fields') fileFields.push(...cursor.firstBatch);
    });
});

beforeEach(() => {
    reads.length = 0;
    fileReferences.length = 0;
    fileFields.length = 0;
    fileProjections.length = 0;
    uploaderQueries.length = 0;
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

test('rejects missing or non-string study IDs before marking a writer', async () => {
    const write = jest.fn();
    for (const invalid of ['', null, { id: 'study' }]) {
        await expect(withFileListWrite(core.db.collections, invalid as string, write)).rejects.toThrow('Invalid study ID');
    }
    expect(write).not.toHaveBeenCalled();
    expect(await client.db().collection('studies').findOne({ id: 'study' })).not.toHaveProperty('metadata');
});

test('only reuses full-list entries scoped by requester, roles, version and format', async () => {
    const roles = await core.permissionCore.getRolesOfUser(requester, requester.id, 'study');
    const key = { query: 'getStudyFiles', studyId: 'study', roles, fieldIds: ['visible'] };
    const keyHash = core.utilsCore.computeHash({ ...key, requesterId: requester.id, dataVersion: null, readable: false });
    await client.db().collection('cache').insertOne({ keyHash: core.utilsCore.computeHash(key), uri: 'old', status: enumCacheStatus.INUSE });
    await client.db().collection('cache').insertOne({ keyHash, uri: 'existing', status: enumCacheStatus.INUSE });
    const download = jest.spyOn(core.objStore, 'downloadFile').mockResolvedValue(Readable.from(['{"files":[{"id":"cached"}]}']));
    try {
        expect(await core.getStudyFiles(requester, 'study', ['visible'], null, false, true)).toEqual([{ id: 'cached' }]);
        expect(download).toHaveBeenCalledWith('cache', 'existing');
        expect(download).toHaveBeenCalledTimes(1);
        expect(reads).not.toContain('data');
    } finally {
        download.mockRestore();
    }
});

test('reads metadata once and looks up only the visible file uploader', async () => {
    const files = await core.getStudyFiles(requester, 'study', undefined, undefined, true);
    expect(fileFields).toEqual([{ fieldId: 'visible' }]);
    expect(fileReferences).toEqual([{ fieldId: 'visible', value: 'visible-null' }]);
    expect(files).toMatchObject([{ id: 'visible-null', life: { createdUser: 'File Owner' } }]);
    expect(reads.sort()).toEqual(['configs', 'data', 'fields', 'files', 'roles', 'studies', 'users']);
    expect(uploaderQueries).toEqual([{
        filter: { id: { $in: ['owner'] } },
        projection: { _id: 0, id: 1, firstname: 1, lastname: 1 }
    }]);
});

test('reads only visible names for a listing and keeps full metadata for standard requests', async () => {
    const files = client.db().collection('files');
    expect(await core.getStudyFileNames(requester, 'study')).toEqual(['']);
    await files.updateOne({ id: 'visible-null' }, { $set: { fileName: 'data.csv', metadata: { visit: 1 } } });
    try {
        expect(await core.getStudyFileNames(requester, 'study')).toEqual(['data.csv']);
        await expect(core.getStudyFileNames({ ...requester, id: 'other' }, 'study')).rejects.toThrow();
        expect(fileProjections).toEqual([{ _id: 0, fileName: 1 }, { _id: 0, fileName: 1 }]);
        expect(reads).not.toContain('users');
        expect(await core.getStudyFiles(requester, 'study')).toMatchObject([
            { id: 'visible-null', fileName: 'data.csv', metadata: { visit: 1 } }
        ]);
    } finally {
        await files.updateOne({ id: 'visible-null' }, { $unset: { fileName: '', metadata: '' } });
    }
});

test('bounds concurrent file reads across lists and preserves batch order', async () => {
    const { data_collection: data, files_collection: files } = core.db.collections;
    const references = Array.from({ length: 90001 }, (_, i) => ({ fieldId: 'visible', value: i }));
    const aggregate = jest.spyOn(data, 'aggregate').mockReturnValue({
        toArray: async () => references
    } as unknown as ReturnType<typeof data.aggregate>);
    let active = 0;
    let peak = 0;
    const find = jest.spyOn(files, 'find').mockImplementation((filter, options) => {
        const ids = (filter as { id: { $in: string[] } }).id.$in;
        expect(options?.batchSize).toBe(ids.length + 1);
        return {
            project: () => ({
                toArray: async () => {
                    peak = Math.max(peak, ++active);
                    await new Promise(resolve => setImmediate(resolve));
                    if (ids[0] === '0') await new Promise(resolve => setImmediate(resolve));
                    active--;
                    return [{ id: ids[0] }];
                }
            })
        } as unknown as ReturnType<typeof files.find>;
    });
    try {
        const read = async () => core.getStudyFiles(requester, 'study', ['visible'], null);
        const results = await Promise.all([read(), read()]);
        expect(peak).toBe(8);
        expect(find).toHaveBeenCalledTimes(20);
        const expected = Array.from({ length: 10 }, (_, i) => ({ id: String(i * 10000) }));
        expect(results).toEqual([expected, expected]);
    } finally {
        aggregate.mockRestore();
        find.mockRestore();
    }
});

test('filters file fields after resolving the latest definition, including type changes and deletions', async () => {
    const db = client.db();
    const field = { studyId: 'study', dataVersion: 'history', dataType: enumDataTypes.FILE };
    const life = { createdTime: 1, deletedTime: null };
    const ids = ['visibleChanged', 'visibleRemoved', 'visibleMissingDeletionTime'];
    await db.collection('fields').insertMany([
        ...ids.map(fieldId => ({ ...field, fieldId, life })),
        { ...field, fieldId: ids[0], dataType: enumDataTypes.INTEGER, life: { ...life, createdTime: 2 } },
        { ...field, fieldId: ids[1], life: { createdTime: 2, deletedTime: 2 } },
        { ...field, fieldId: ids[2], life: { createdTime: 2 } }
    ]);
    expect(await core.getStudyFiles(requester, 'study', ids, 'history')).toEqual([]);
    expect(await core.getStudyFiles(requester, 'study', undefined, 'history')).toEqual([]);
    expect(fileFields).toEqual([]);
    expect(reads).not.toContain('data');
    expect((await core.getStudyFields(requester, 'study', 'history', ids)).map(f => f.fieldId)).toEqual([ids[0]]);
});

test('returns only the latest live file reference per property group', async () => {
    const db = client.db();
    const field = { studyId: 'study', fieldId: 'visibleVisits', dataVersion: 'v2' };
    const life = { createdTime: 1, createdUser: 'owner', deletedTime: null };
    await db.collection('fields').insertOne({ ...field, life, dataType: enumDataTypes.FILE, properties: [{ name: 'visit' }] });
    await db.collection('data').insertMany([
        { ...field, properties: { visit: 1 }, value: 'old', life },
        { ...field, properties: { visit: 1 }, value: 'current', life: { ...life, createdTime: 2 } },
        { ...field, properties: { visit: 2 }, value: 'removed', life },
        { ...field, properties: { visit: 2 }, value: null, life: { ...life, createdTime: 2, deletedTime: 2 } }
    ]);
    await db.collection('files').insertMany(['old', 'current', 'removed'].map(id => ({ ...studyFile, id, life })));

    const files = await core.getStudyFiles(requester, 'study', [field.fieldId], 'v2');
    expect(fileFields).toEqual([{ fieldId: field.fieldId, properties: [{ name: 'visit' }] }]);
    expect(files.map(file => file.id)).toEqual(['current']);
    expect(fileReferences).toEqual([{ fieldId: field.fieldId, value: 'current' }]);
});

test('keeps version and field restrictions, falling back to the ID for a missing uploader', async () => {
    const files = await core.getStudyFiles(requester, 'study', ['visible', 'hidden'], 'v1', true);
    expect(files).toMatchObject([{ id: 'visible-v1', life: { createdUser: 'missing' } }]);
});

test('does not load files or uploaders if no selected file field is visible', async () => {
    expect(await core.getStudyFiles(requester, 'study', ['hidden', 'visibleNumber'], null, true)).toEqual([]);
    expect(reads.sort()).toEqual(['configs', 'fields', 'roles', 'studies']);
});

test('skips the dictionary when a file block selects no fields', async () => {
    expect(await core.getStudyFiles(requester, 'study', [])).toEqual([]);
    expect(reads.sort()).toEqual(['configs', 'roles', 'studies']);
});

test('skips user lookups for raw files and checks roles again for the next request', async () => {
    const files = await core.getStudyFiles(requester, 'study');
    expect(files).toMatchObject([{ id: 'visible-null', life: { createdUser: 'owner' } }]);
    expect(uploaderQueries).toHaveLength(0);
    await expect(core.getStudyFiles({ ...requester, id: 'other' }, 'study')).rejects.toThrow();
});

test('bounds the ID cache, evicts the least recently used key and does not renew stale entries', () => {
    const cache = new FileListCache();
    const list = { ids: ['a'], totalSize: 1 };
    const time = jest.spyOn(Date, 'now').mockReturnValue(0);
    try {
        for (let i = 0; i < 128; i++) cache.set(String(i), list);
        time.mockReturnValue(30_000);
        expect(cache.get('0')).toBe(list);
        cache.set('new', list);
        expect(cache.get('1')).toBeUndefined();
        expect(cache.get('0')).toBe(list);
        cache.set('oversized', { ids: Array(20_000).fill('x'.repeat(1000)), totalSize: 1 });
        expect(cache.get('oversized')).toBeUndefined();
        time.mockReturnValue(60_000);
        expect(cache.get('0')).toBeUndefined();
        expect(cache.get('new')).toBe(list);
    } finally {
        time.mockRestore();
    }
});

describe('study file pages', () => {
    const reader = { ...requester, id: 'page-reader' };
    const input = { studyId: 'study', fieldIds: ['visits', 'hidden'], skip: 0, limit: 1 };

    beforeAll(async () => {
        const db = client.db();
        const field = { studyId: input.studyId, fieldId: 'visits', dataVersion: null };
        const life = { createdTime: 1, createdUser: 'owner', deletedTime: null };
        await db.collection('roles').insertOne({
            studyId: field.studyId, life, users: [reader.id],
            dataPermissions: [{ fields: ['^visits$'], permission: 4, includeUnVersioned: true, dataProperties: { site: ['^A$'] } }]
        });
        await db.collection('fields').insertOne({ ...field, life, dataType: enumDataTypes.FILE, properties: [{ name: 'visit' }] });
        const row = (visit: number, value: string, site = 'A') => ({ ...field, life, properties: { visit, site }, value });
        await db.collection('data').insertMany([
            row(1, 'superseded'), { ...row(1, 'a'), life: { ...life, createdTime: 2 } },
            { ...row(1, 'private', 'B'), life: { ...life, createdTime: 3 } },
            row(2, 'b'), row(3, 'c'), row(4, 'b'), row(5, 'deleted'),
            { ...row(5, 'deleted'), life: { ...life, createdTime: 2, deletedTime: 2 } },
            { ...row(6, 'future'), dataVersion: 'v1' }, row(7, 'private', 'B')
        ]);
        const recent = { ...life, createdTime: Date.UTC(2025, 1, 1, 1) };
        await db.collection('files').insertMany([
            { ...studyFile, id: 'b', fileName: 'Alpha.csv', fileSize: 32, life: { ...recent, createdUser: 'missing' }, properties: { code: 'Gamma', visitDate: 20250201, localDate: '31/01/2025' } },
            { ...studyFile, id: 'a', fileName: 'z[1].csv', fileSize: 11, life: recent, properties: { code: 'Beta', visitDate: '2025-02-02', localDate: '2025-02-01' } },
            { ...studyFile, id: 'c', fileName: 'middle.csv', fileSize: 23, life: { ...life, createdTime: Date.UTC(2025, 0, 3) }, properties: { code: 'alpha', visitDate: recent.createdTime, localDate: '2025-02-01 01:00:00+00:00' } },
            ...['private', 'superseded', 'deleted', 'future'].map(id => ({ ...studyFile, id, fileName: id, fileSize: 99, life }))
        ]);
    });

    test('pages unique, latest visible files with stable ties and totals even beyond the last page', async () => {
        const first = await core.getStudyFilesPage(reader, { ...input, limit: 2 });
        expect(first).toMatchObject({ total: 3, totalSize: 66, files: [{ id: 'a' }, { id: 'b', life: { createdUser: 'missing' } }] });
        expect(await core.getStudyFilesPage(reader, { ...input, skip: 2 })).toMatchObject({ files: [{ id: 'c' }] });
        expect(await core.getStudyFilesPage(reader, { ...input, skip: 3 })).toMatchObject({ files: [], total: 3, totalSize: 66 });
        await expect(core.getStudyFilesPage({ ...reader, id: 'other' }, input)).rejects.toThrow();
    });

    test('ranks the second batch before slicing the first page and reuses that order', async () => {
        const { data_collection: data, files_collection: files } = core.db.collections;
        const references = Array.from({ length: 10001 }, (_, i) => ({ fieldId: 'visits', value: String(i) }));
        const aggregate = jest.spyOn(data, 'aggregate').mockReturnValue({
            toArray: async () => references
        } as unknown as ReturnType<typeof data.aggregate>);
        const find = jest.spyOn(files, 'find').mockImplementation(filter => {
            const ids = (filter as { id: { $in: string[] } }).id.$in;
            return { toArray: async () => ids.map(id => ({ ...studyFile, id, fileSize: Number(id) })) } as unknown as ReturnType<typeof files.find>;
        });
        try {
            const query = { ...input, fieldIds: ['visits', 'visits'], sortBy: 'fileSize' as const, descending: true };
            expect(await core.getStudyFilesPage(reader, query)).toMatchObject({
                total: 10001, totalSize: 50005000, files: [{ id: '10000' }]
            });
            expect(await core.getStudyFilesPage(reader, { ...query, fieldIds: ['visits'], skip: 1 })).toMatchObject({ files: [{ id: '9999' }] });
            expect(aggregate).toHaveBeenCalledTimes(1);
            expect(find).toHaveBeenCalledTimes(4);
        } finally {
            find.mockRestore();
            aggregate.mockRestore();
        }
    });

    test('reuses the global ranking across page sizes but always checks access', async () => {
        const request = { ...input, sortBy: 'fileSize' as const };
        await core.getStudyFilesPage(reader, request);
        reads.length = 0;
        expect(await core.getStudyFilesPage(reader, { ...request, skip: 1, limit: 2 })).toMatchObject({
            total: 3, totalSize: 66, files: [{ id: 'c' }, { id: 'b' }]
        });
        expect(reads).toContain('roles');
        expect(reads).not.toContain('data');
        expect(reads.filter(name => name === 'files')).toHaveLength(1);
        expect((await core.getStudyFilesPage(reader, { ...request, statistics: true })).byUser).toHaveLength(2);
        expect(reads).toContain('data');
    });

    test('reuses only the unfiltered candidate IDs and expires derived rankings with them', async () => {
        const scoped = { ...input, fieldIds: ['visits', 'no-access'] };
        const time = jest.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            // Matches one filename and one custom property.
            expect((await core.getStudyFilesPage(reader, { ...scoped, search: 'alpha' })).total).toBe(2);
            expect((await core.getStudyFilesPage(reader, scoped)).total).toBe(3);
            time.mockReturnValue(59000);
            reads.length = 0;
            const byName = await core.getStudyFilesPage(reader, { ...scoped, sortBy: 'fileName', limit: 3 });
            expect(byName.files.map(file => file.id)).toEqual(['b', 'c', 'a']);
            const search = { ...scoped, search: 'beta' };
            expect(await core.getStudyFilesPage(reader, search)).toMatchObject({ files: [{ id: 'a' }], total: 1, totalSize: 11 });
            expect(reads).not.toContain('data');
            expect(reads).toContain('files');
            expect(reads).toContain('roles');
            time.mockReturnValue(61000);
            expect((await core.getStudyFilesPage(reader, search)).total).toBe(1);
            expect(reads).toContain('data');
        } finally {
            time.mockRestore();
        }
    });

    test('isolates identical roles by creator, rechecks property restrictions and rejects revoked access', async () => {
        const roles = client.db().collection('roles');
        const role = { users: reader.id };
        const owner = { ...reader, id: 'owner' };
        try {
            await roles.updateOne(role, { $set: { users: [reader.id, owner.id] } });
            expect(await core.getStudyFilesPage(reader, input)).toMatchObject({ totalSize: 66 });
            expect(await core.getStudyFilesPage(owner, input)).toMatchObject({ totalSize: 154 });
            await roles.updateOne(role, { $set: { 'dataPermissions.0.dataProperties.site': ['^B$'] } });
            expect(await core.getStudyFilesPage(reader, input)).toMatchObject({ total: 1, totalSize: 99, files: [{ id: 'private' }] });
            await roles.updateOne(role, { $set: { 'life.deletedTime': 1 } });
            await expect(core.getStudyFilesPage(reader, input)).rejects.toThrow('NO_PERMISSION_ERROR');
        } finally {
            await roles.updateOne(role, { $set: { 'users': [reader.id], 'life.deletedTime': null, 'dataPermissions.0.dataProperties.site': ['^A$'] } });
        }
    });

    test.each([false, true])('checks access again before returning a page (statistics: %s)', async statistics => {
        await core.getStudyFilesPage(reader, { ...input, statistics });
        const roles = await core.permissionCore.getDataRoles(reader, input.studyId);
        const access = jest.spyOn(core.permissionCore, 'getDataRoles')
            .mockResolvedValueOnce(roles).mockResolvedValueOnce([]);
        try {
            reads.length = 0;
            await expect(core.getStudyFilesPage(reader, { ...input, statistics })).rejects.toThrow('NO_PERMISSION_ERROR');
            expect(reads.includes('data')).toBe(statistics);
        } finally {
            access.mockRestore();
        }
    });

    test('revalidates all candidate uploader names, field definitions and data versions', async () => {
        const db = client.db();
        const search = { ...input, search: 'renamed' };
        const study = { id: input.studyId };
        const field = { fieldId: 'visits' };
        try {
            expect((await core.getStudyFilesPage(reader, search)).total).toBe(0);
            await db.collection('users').updateOne({ id: 'owner' }, { $set: { firstname: 'Renamed' } });
            expect((await core.getStudyFilesPage(reader, search)).total).toBe(2);
            expect((await core.getStudyFilesPage(reader, input)).total).toBe(3);
            await db.collection('studies').updateOne(study, { $set: { currentDataVersion: 0, dataVersions: [{ id: 'v1' }] } });
            expect(await core.getStudyFilesPage(reader, input)).toMatchObject({ total: 4, totalSize: 165 });
            await db.collection('fields').updateOne(field, { $set: { dataType: enumDataTypes.INTEGER } });
            expect((await core.getStudyFilesPage(reader, input)).total).toBe(0);
        } finally {
            await db.collection('users').updateOne({ id: 'owner' }, { $set: { firstname: 'File' } });
            await db.collection('fields').updateOne(field, { $set: { dataType: enumDataTypes.FILE } });
            await db.collection('studies').updateOne(study, { $set: { currentDataVersion: -1, dataVersions: [] } });
        }
    });

    test('keeps foreign, non-data and deleted files out of pages, totals, statistics and listings', async () => {
        const db = client.db();
        const ids = ['foreign', 'profile', 'removed-file', 'legacy-removed'];
        const base = { ...studyFile, fileName: 'excluded.csv', fileSize: 50 };
        try {
            await db.collection('data').insertMany(ids.map((value, i) => ({
                studyId: input.studyId, fieldId: 'visits', dataVersion: null, value,
                properties: { site: 'A', visit: 200 + i }, life: { createdTime: 1, deletedTime: null }
            })));
            await db.collection('files').insertMany([
                { ...base, id: ids[0], studyId: 'other' },
                { ...base, id: ids[1], fileCategory: enumFileCategories.PROFILE_FILE },
                { ...base, id: ids[2], life: { deletedTime: 1 } },
                { ...base, id: ids[3], deleted: 1 }
            ]);
            const request = { ...input, search: 'excluded' };
            expect(await core.getStudyFilesPage(reader, request)).toMatchObject({ total: 0, totalSize: 0, files: [] });
            expect(await core.getStudyFilesPage(reader, { ...request, statistics: true })).toMatchObject({ total: 0, byUser: [], byMonth: [] });
            expect(await core.getStudyFileNames(reader, input.studyId)).not.toContain('excluded.csv');
        } finally {
            await db.collection('data').deleteMany({ value: { $in: ids } });
            await db.collection('files').deleteMany({ id: { $in: ids } });
        }
    });

    test('rechecks missing references without reranking until an upload completes', async () => {
        const db = client.db();
        const ref = { studyId: input.studyId, fieldId: 'visits', value: 'pending-file', properties: { site: 'A', visit: 100 }, life: { createdTime: 1 } };
        const query = { ...input, search: 'incomplete' };
        try {
            // The REST upload writes the reference under the batch guard, then publishes the file.
            await core.getStudyFilesPage(reader, input);
            await withFileListWrite(core.db.collections, input.studyId, async () => db.collection('data').insertOne(ref));
            expect((await core.getStudyFilesPage(reader, input)).total).toBe(3);
            reads.length = 0;
            expect((await core.getStudyFilesPage(reader, query)).total).toBe(0);
            expect(reads).not.toContain('data');
            reads.length = 0;
            expect((await core.getStudyFilesPage(reader, query)).total).toBe(0);
            expect(reads).not.toContain('data');
            await db.collection('files').insertOne({ ...studyFile, id: ref.value, fileName: 'incomplete', fileSize: 20 });
            expect(await core.getStudyFilesPage(reader, query)).toMatchObject({ total: 1, totalSize: 20 });
        } finally {
            await withFileListWrite(core.db.collections, input.studyId, async () => db.collection('data').deleteOne({ value: ref.value }));
            await db.collection('files').deleteOne({ id: ref.value });
        }
    });

    test('invalidates other instances on same-count replacements and deletion', async () => {
        const db = client.db();
        const writer = { ...reader, id: 'writer' };
        const writeCore = new DataCore(core.db, core.objStore, core.fileCore, core.permissionCore, core.utilsCore, core.dataTransformationCore);
        const properties = { site: 'A', visit: 1 };
        await db.collection('roles').insertOne({
            studyId: input.studyId, users: [writer.id], studyRole: 'STUDY_MANAGER',
            dataPermissions: [{ fields: ['^visits$'], permission: 7, includeUnVersioned: true }]
        });
        try {
            expect((await core.getStudyFilesPage(reader, input)).totalSize).toBe(66);
            await writeCore.uploadData(writer, input.studyId, [{ fieldId: 'visits', value: 'future', properties }]);
            expect(await core.getStudyFilesPage(reader, input)).toMatchObject({ total: 3, totalSize: 154 });
            await writeCore.deleteData(writer, input.studyId, 'visits', properties);
            expect(await core.getStudyFilesPage(reader, input)).toMatchObject({ total: 2, totalSize: 55 });
        } finally {
            await db.collection('roles').deleteOne({ users: writer.id });
            await withFileListWrite(core.db.collections, input.studyId, async () =>
                db.collection('data').deleteMany({ 'life.createdUser': writer.id }));
        }
    });

    test('bypasses overlapping writers and invalidates an off-page size even after partial failure', async () => {
        const files = client.db().collection('files');
        const write = async (size: number) => files.updateOne({ id: 'c' }, { $set: { fileSize: size } });
        const total = async () => (await core.getStudyFilesPage(reader, input)).totalSize;
        const guarded = async (op: () => Promise<unknown>) => withFileListWrite(core.db.collections, input.studyId, op);
        try {
            expect(await total()).toBe(66);
            await expect(guarded(async () => {
                await guarded(async () => write(123));
                expect(await total()).toBe(166);
                await write(223);
                throw new Error('partial write');
            })).rejects.toThrow('partial write');
            expect(await total()).toBe(266);
            reads.length = 0;
            expect(await total()).toBe(266);
            expect(reads).not.toContain('data');
        } finally {
            await guarded(async () => write(23));
        }
    });

    test('sorts globally and searches literal text in names and arbitrary property values before paging', async () => {
        const name = await core.getStudyFilesPage(reader, { ...input, sortBy: 'fileName', descending: false, skip: 1 });
        expect(name.files.map(f => f.id)).toEqual(['c']);
        const property = await core.getStudyFilesPage(reader, { ...input, sortBy: 'property', property: 'code', propertyType: 'STRING', descending: false });
        expect(property.files.map(f => f.id)).toEqual(['c']);
        expect(await core.getStudyFilesPage(reader, { ...input, search: '[1]' })).toMatchObject({ total: 1, files: [{ id: 'a' }] });
        expect(await core.getStudyFilesPage(reader, { ...input, search: 'GAMM' })).toMatchObject({ total: 1, files: [{ id: 'b' }] });
    });

    test('sorts custom calendar dates and timestamps in the viewer time zone', async () => {
        const page = await core.getStudyFilesPage(reader, {
            ...input, limit: 3, sortBy: 'property', property: 'visitDate', propertyType: 'TIME', timeZone: 'America/New_York'
        });
        expect(page.files.map(file => file.id)).toEqual(['c', 'b', 'a']);
        const mixed = await core.getStudyFilesPage(reader, {
            ...input, limit: 3, sortBy: 'property', property: 'localDate', propertyType: 'TIME', timeZone: 'America/New_York'
        });
        expect(mixed.files.map(file => file.id)).toEqual(['b', 'c', 'a']);
    });

    test('computes statistics over all uploader matches in the requested time zone, not just the returned row', async () => {
        const page = await core.getStudyFilesPage(reader, { ...input, search: 'file OWNER', statistics: true, timeZone: 'America/New_York' });
        expect(page).toMatchObject({
            total: 2, totalSize: 34, files: [{ id: 'a' }],
            byMonth: [{ x: '2025-01', y: 2 }], byUser: [{ userFullName: 'File Owner', files: 2 }]
        });
    });
});
