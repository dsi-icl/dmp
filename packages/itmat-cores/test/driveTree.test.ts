/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumCoreErrors, enumDriveNodeTypes, enumUserTypes, IDrive, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { DriveCore } from '../src/coreFunc/driveCore';
import { FileCore } from '../src/coreFunc/fileCore';
import type { DBType } from '../src/database/database';

let server: MongoMemoryServer;
let client: MongoClient;
let core: DriveCore;
const owner = { id: 'owner', type: enumUserTypes.STANDARD } as IUserWithoutToken;
const permissions = { read: true, write: false, delete: false };
const store = new ObjectStore();
const commands: string[] = [];
const life = { createdTime: 1, createdUser: owner.id, deletedTime: null, deletedUser: null };

function node(id: string, children: string[], parent = 'base', fileId: string | null = null): IDrive {
    return {
        id, parent, children, fileId, life, name: id, managerId: owner.id, restricted: false,
        sharedUsers: [], path: fileId ? ['base', 'root', parent, id] : parent === 'base' ? [parent, id] : ['base', parent, id], metadata: {},
        type: fileId ? enumDriveNodeTypes.FILE : enumDriveNodeTypes.FOLDER
    };
}

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    const db = client.db();
    const database = { collections: {
        drives_collection: db.collection('drives'),
        files_collection: db.collection('files'),
        configs_collection: db.collection('configs'),
        users_collection: db.collection('users')
    } } as unknown as DBType;
    core = new DriveCore(database, new FileCore(database, store), store);
    await db.collection('users').insertMany([
        { id: 'alice', email: 'a@example.test', life },
        { id: 'bob', email: 'b@example.test', life },
        { id: 'old', email: 'old@example.test', life: { deletedTime: 1 } }
    ]);
    client.on('commandStarted', ({ commandName, command }) => {
        if (['find', 'update', 'findAndModify'].includes(commandName)) commands.push(commandName + ':' + command[commandName]);
    });
});

beforeEach(async () => {
    const db = client.db();
    await db.collection('drives').deleteMany({});
    await db.collection('files').deleteMany({});
    await db.collection('drives').insertMany([
        node('root', ['z', 'missing', 'deleted', 'a']),
        node('a', ['left'], 'root'),
        node('left', [], 'a', 'f1'),
        node('z', ['right'], 'root'),
        node('right', [], 'z', 'f2'),
        { ...node('deleted', ['hidden'], 'root'), life: { deletedTime: 1 } },
        node('hidden', [], 'deleted', 'f3'),
        node('target', [])
    ]);
    await db.collection('files').insertMany(['f1', 'f2', 'f3'].map(id => ({ id, uri: id, fileSize: 1, life })));
    commands.length = 0;
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

test('shares one tree in depth-first order without updating each subtree again', async () => {
    const ids = await core.shareDriveToUserViaEmail(owner, ['b@example.test', 'old@example.test', 'a@example.test', 'b@example.test'], 'root', permissions);
    expect(ids).toEqual(['root', 'z', 'right', 'a', 'left']);
    expect(commands.filter(c => c === 'find:drives')).toHaveLength(3);
    expect(commands.filter(c => c === 'find:users')).toHaveLength(1);
    expect(commands.filter(c => c !== 'find:drives' && c !== 'find:users')).toEqual(['update:drives']);
    const drives = await client.db().collection('drives').find().toArray();
    for (const drive of drives) {
        const recipients = ids.includes(drive['id']) ? ['bob', 'alice', 'bob'] : [];
        expect(drive['sharedUsers']).toEqual(recipients.map(iid => ({ iid, ...permissions })));
    }
});

test('rejects a tree with a different owner before writing any permissions', async () => {
    const drives = client.db().collection('drives');
    await drives.updateOne({ id: 'left' }, { $set: { managerId: 'other' } });
    await expect(core.shareDriveToUserViaEmail(owner, ['a@example.test'], 'root', permissions))
        .rejects.toThrow(enumCoreErrors.NO_PERMISSION_ERROR);
    expect(await drives.countDocuments({ 'sharedUsers.0': { $exists: true } })).toBe(0);
});

test('copies files from the metadata already read for the quota check', async () => {
    const copy = jest.spyOn(store, 'copyObject').mockImplementation(async () => undefined);
    try {
        await core.copyDrive(owner, 'root', 'target');
        expect(copy.mock.calls.map(call => call[1]).sort()).toEqual(['f1', 'f2']);
        expect(commands.filter(c => c === 'find:files')).toHaveLength(1);
        expect(commands.filter(c => c === 'find:drives')).toHaveLength(4);
    } finally {
        copy.mockRestore();
    }
});

test('reuses the same tree for a move and shared-user update', async () => {
    const recipients = [{ iid: 'alice', ...permissions }, { iid: 'alice', ...permissions }];
    const result = await core.editDrive(owner, 'root', undefined, undefined, undefined, 'target', undefined, recipients);
    expect(result.driveIds).toEqual(['root', 'z', 'right', 'a', 'left']);
    expect(commands.filter(c => c === 'find:drives')).toHaveLength(4);
    expect(commands.filter(c => c === 'update:drives')).toHaveLength(3);
    const db = client.db();
    expect(await db.collection('drives').findOne({ id: 'left' })).toMatchObject({
        path: ['base', 'target', 'root', 'a', 'left'], sharedUsers: recipients
    });
    expect(await db.collection('drives').findOne({ id: 'target' })).toMatchObject({ children: ['root'] });
});

test('deletes only reachable active drives and their files with one read per level', async () => {
    await core.deleteDrive(owner, 'root');
    expect(commands.filter(c => c === 'find:drives')).toHaveLength(3);
    const db = client.db();
    expect((await db.collection('drives').distinct('id', { 'life.deletedTime': null })).sort()).toEqual(['hidden', 'target']);
    expect(await db.collection('files').distinct('id', { 'life.deletedTime': null })).toEqual(['f3']);
});
