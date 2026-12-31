/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumCoreErrors, enumStudyRoles, enumUserTypes, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { FileCore } from '../src/coreFunc/fileCore';
import { PermissionCore } from '../src/coreFunc/permissionCore';
import { StudyCore } from '../src/coreFunc/studyCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let permissions: PermissionCore;
let studies: StudyCore;
const manager = { id: 'manager', type: enumUserTypes.STANDARD } as IUserWithoutToken;
const checks: unknown[] = [];

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const roles = client.db().collection('roles');
    const studyCollection = client.db().collection('studies');
    const db = { collections: { roles_collection: roles, studies_collection: studyCollection } } as unknown as DBType;
    const store = new ObjectStore();
    permissions = new PermissionCore(db);
    studies = new StudyCore(db, store, permissions, new FileCore(db, store));
    await studyCollection.insertOne({ id: 'study', name: 'Study' });
    const role = { studyId: 'study', studyRole: enumStudyRoles.STUDY_MANAGER, users: [manager.id] };
    await roles.insertMany([
        { ...role, id: 'manager-role', users: [manager.id, 'temporary'] },
        { ...role, id: 'ordinary', studyRole: enumStudyRoles.STUDY_USER, users: ['reader'], dataPermissions: [] },
        { ...role, id: 'revoked', users: ['reader'], life: { deletedTime: 1 } },
        { ...role, id: 'elsewhere', studyId: 'other', users: ['reader'] }
    ]);
    client.on('commandStarted', ({ command }) => {
        if (command['find'] === 'roles' && command['filter'].users) {
            const { filter, projection, limit } = command;
            checks.push({ filter, projection, limit });
        }
    });
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(() => { checks.length = 0; });

test.each([enumUserTypes.STANDARD, enumUserTypes.ADMIN])('checks management access for %s without limiting returned roles', async type => {
    const user = type === enumUserTypes.ADMIN ? { ...manager, id: 'admin', type } : manager;
    const roles = await permissions.getRolesOfStudy(user, 'study');
    expect(roles.map(role => role.id).sort()).toEqual(['manager-role', 'ordinary']);
    expect(roles.find(role => role.id === 'ordinary')).toMatchObject({ users: ['reader'], dataPermissions: [] });

    const created = await permissions.createStudyRole(user, 'study', 'new');
    expect(await permissions.editStudyRole(user, created.id, 'edited')).toMatchObject({ name: 'edited' });
    expect(await permissions.deleteStudyRole(user, created.id)).toMatchObject({ successful: true });
    expect(await studies.editStudy(user, 'study', undefined, 'updated')).toMatchObject({ description: 'updated' });
    expect(await studies.editStudyVisibility(user, 'study', true)).toMatchObject({ isPublic: true });

    const check = {
        filter: { 'studyId': 'study', 'users': manager.id, 'studyRole': enumStudyRoles.STUDY_MANAGER, 'life.deletedTime': null },
        projection: { _id: 1 }, limit: 1
    };
    expect(checks).toEqual(type === enumUserTypes.ADMIN ? [] : Array(6).fill(check));
});

test('a revoked manager who manages another study cannot manage this one', async () => {
    const reader = { ...manager, id: 'reader' };
    const denied = { errorCode: enumCoreErrors.NO_PERMISSION_ERROR };
    await expect(permissions.getRolesOfStudy(reader, 'study')).rejects.toMatchObject(denied);
    await expect(permissions.createStudyRole(reader, 'study', 'new')).rejects.toMatchObject(denied);
    await expect(permissions.editStudyRole(reader, 'ordinary', 'edited')).rejects.toMatchObject(denied);
    await expect(permissions.deleteStudyRole(reader, 'ordinary')).rejects.toMatchObject(denied);
    await expect(studies.editStudy(reader, 'study', 'edited')).rejects.toMatchObject(denied);
    await expect(studies.editStudyVisibility(reader, 'study', false)).rejects.toMatchObject(denied);
    await expect(permissions.createStudyRole(manager, '', 'new')).rejects.toMatchObject(denied);
});

test('checks current membership again after removal', async () => {
    const temporary = { ...manager, id: 'temporary' };
    await permissions.getRolesOfStudy(temporary, 'study');
    await client.db().collection('roles').updateOne({ id: 'manager-role' }, { $set: { users: [manager.id] } });
    await expect(permissions.getRolesOfStudy(temporary, 'study')).rejects.toMatchObject({ errorCode: enumCoreErrors.NO_PERMISSION_ERROR });
});
