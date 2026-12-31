/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { enumCoreErrors, enumUserTypes } from '@itmat-broker/itmat-types';
import { PermissionCore } from '../src/coreFunc/permissionCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: PermissionCore;

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const users = client.db().collection('users');
    await users.insertMany([
        { id: 'u1', username: 'guest', type: enumUserTypes.GUEST },
        { id: 'u2', username: 'member', type: enumUserTypes.STANDARD }
    ]);
    core = new PermissionCore({ collections: {
        users_collection: users,
        studies_collection: client.db().collection('studies'),
        roles_collection: client.db().collection('roles')
    } } as unknown as DBType);
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

test('requires a known guest account', async () => {
    await expect(core.addGuestUser('')).rejects.toMatchObject({ errorCode: enumCoreErrors.CLIENT_MALFORMED_INPUT });
    await expect(core.addGuestUser('missing')).rejects.toMatchObject({ errorCode: enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY });
    await expect(core.addGuestUser('member')).rejects.toMatchObject({ errorCode: enumCoreErrors.NO_PERMISSION_ERROR });
});

test('enrolls once per eligible role in one write and counts existing memberships on retry', async () => {
    const studies = client.db().collection('studies');
    const roles = client.db().collection('roles');
    const role = { name: 'Guest', studyId: 'public', users: [], dataPermissions: [{ permission: 4 }] };
    await studies.insertMany([
        { id: 'private', isPublic: false },
        { id: 'deleted', isPublic: true, life: { deletedTime: 1 } }
    ]);
    await expect(core.addGuestUser('guest')).resolves.toMatchObject({
        id: 'u1', successful: true, description: 'No public studies found.'
    });
    await studies.insertMany([{ id: 'public', isPublic: true }, { id: 'second', isPublic: true }]);
    await roles.insertMany([
        { ...role, id: 'private', studyId: 'private' },
        { ...role, id: 'deleted-study', studyId: 'deleted' },
        { ...role, id: 'deleted-role', life: { deletedTime: 1 } },
        { ...role, id: 'wrong-name', name: 'Manager' },
        { ...role, id: 'no-read', dataPermissions: [{ permission: 3 }] }
    ]);
    await expect(core.addGuestUser('guest')).rejects.toMatchObject({
        errorCode: enumCoreErrors.NO_PERMISSION_ERROR, message: 'No guest roles found for public studies.'
    });

    await roles.insertMany([
        { ...role, id: 'existing', users: ['u1'] },
        { ...role, id: 'new', studyId: 'second', users: ['other'], dataPermissions: [{ permission: 1 }, { permission: 5 }] }
    ]);
    const commands: string[] = [];
    client.on('commandStarted', ({ commandName, command }) => {
        if (command[commandName] === 'roles') commands.push(commandName);
    });
    const response = { id: 'u1', successful: true, description: 'User added to 2 public study roles' };
    await expect(core.addGuestUser('guest')).resolves.toMatchObject(response);
    await expect(core.addGuestUser('guest')).resolves.toMatchObject(response);
    expect(commands).toEqual(['update', 'update']);
    expect(await roles.find({ users: 'u1' }).sort({ id: 1 }).toArray()).toMatchObject([
        { id: 'existing', users: ['u1'] },
        { id: 'new', users: ['other', 'u1'] }
    ]);
});
