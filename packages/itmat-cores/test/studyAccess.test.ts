/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumUserTypes, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { FileCore } from '../src/coreFunc/fileCore';
import { PermissionCore } from '../src/coreFunc/permissionCore';
import { StudyCore } from '../src/coreFunc/studyCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: StudyCore;
const reader = { id: 'reader', type: enumUserTypes.STANDARD } as IUserWithoutToken;
const reads: string[] = [];
const studyReads: unknown[] = [];

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const studies = client.db().collection('studies');
    const roles = client.db().collection('roles');
    const db = { collections: { studies_collection: studies, roles_collection: roles } } as unknown as DBType;
    const store = new ObjectStore();
    core = new StudyCore(db, store, new PermissionCore(db), new FileCore(db, store));
    await studies.insertMany(['visible', 'private', 'revoked', 'deleted'].map(id => ({
        id, name: id, life: { deletedTime: id === 'deleted' ? 1 : null }
    })));
    await roles.insertMany([
        { studyId: 'visible', users: [reader.id] },
        { studyId: 'visible', users: [reader.id, 'temporary'] },
        { studyId: 'private', users: ['other'] },
        { studyId: 'revoked', users: [reader.id], life: { deletedTime: 1 } },
        { studyId: 'deleted', users: [reader.id] }
    ]);
    client.on('commandStarted', ({ commandName, command }) => {
        if (commandName === 'find' || commandName === 'distinct') reads.push(commandName + ':' + command[commandName]);
        if (command['find'] === 'studies') studyReads.push(command);
    });
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(() => {
    reads.length = 0;
    studyReads.length = 0;
});

test('lists only live studies with active memberships and skips the study read for an empty list', async () => {
    expect(await core.getStudies(reader)).toMatchObject([{ id: 'visible', name: 'visible' }]);
    expect(await core.getStudies({ ...reader, id: 'unknown' })).toEqual([]);
    expect(reads).toEqual(['distinct:roles', 'find:studies', 'distinct:roles']);
});

test('projects visible study paths and resolves a single exact name in MongoDB', async () => {
    const visible = [{ id: 'visible', name: 'visible' }];
    expect(await core.getStudyPaths(reader)).toEqual(visible);
    expect(await core.getStudyPaths(reader, 'visible')).toEqual(visible);
    expect(await core.getStudyPaths({ ...reader, id: 'unknown' }, 'visible')).toEqual([]);
    const projection = { _id: 0, id: 1, name: 1 };
    expect(studyReads).toMatchObject([
        { projection },
        { projection, filter: { name: 'visible' }, limit: 1 }
    ]);
    for (const name of ['Visible', 'private', 'revoked', 'deleted', 'missing']) {
        expect(await core.getStudyPaths(reader, name)).toEqual([]);
    }
});

test('admin study paths keep listing order and skip membership reads', async () => {
    const admin = { ...reader, type: enumUserTypes.ADMIN };
    const studies = await core.getStudies(admin);
    expect(await core.getStudyPaths(admin)).toEqual(studies.map(({ id, name }) => ({ id, name })));
    expect(await core.getStudyPaths(admin, 'private')).toEqual([{ id: 'private', name: 'private' }]);
    expect(await core.getStudyPaths(admin, 'deleted')).toEqual([]);
    expect(reads).not.toContain('distinct:roles');
});

test('checks membership again for each detail request and rejects inaccessible studies', async () => {
    const user = { ...reader, id: 'temporary' };
    expect(await core.getStudies(user, 'visible')).toMatchObject([{ id: 'visible', name: 'visible' }]);
    await client.db().collection('roles').updateOne({ users: user.id }, { $set: { users: [reader.id] } });
    await expect(core.getStudies(user, 'visible')).rejects.toThrow('No permission');
    expect(reads).toEqual(['find:roles', 'find:studies', 'find:roles']);
    for (const id of ['private', 'revoked', 'deleted']) {
        await expect(core.getStudies(reader, id)).rejects.toThrow('No permission');
    }
});

test('admins see all live studies without membership reads', async () => {
    const admin = { ...reader, type: enumUserTypes.ADMIN };
    expect((await core.getStudies(admin)).map(s => s.id).sort()).toEqual(['private', 'revoked', 'visible']);
    expect(await core.getStudies(admin, 'private')).toMatchObject([{ id: 'private' }]);
    await expect(core.getStudies(admin, 'deleted')).rejects.toThrow('No permission');
    expect(reads).toEqual(['find:studies', 'find:studies', 'find:studies']);
});
