/** @jest-environment node */
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumCoreErrors, enumDriveNodeTypes, enumUserTypes, FileUpload, IDrive, IFile, IUserWithoutToken } from '@itmat-broker/itmat-types';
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

test('creates folders and files without returning the parent child list', async () => {
    const drives = client.db().collection('drives');
    const sharedUsers = [{ iid: 'alice', ...permissions }];
    await drives.insertOne({ ...node('base', ['root']), parent: null, path: ['base'], sharedUsers });
    const upload = jest.spyOn(core.fileCore, 'uploadFile').mockResolvedValue({ id: 'upload', fileSize: 42 } as IFile);
    const file = { filename: 'new.csv' } as FileUpload;
    try {
        const folder = await core.createDriveFolder(owner, 'new', null, false);
        const [child] = await core.createRecursiveDrives(owner, folder.id, [file], [['new.csv']]);
        expect(folder).toMatchObject({ path: ['base', folder.id], sharedUsers });
        expect(child).toMatchObject({ path: ['base', folder.id, child.id], fileId: 'upload', sharedUsers });
        expect(commands.filter(command => command === 'update:drives')).toHaveLength(2);
        expect(commands).not.toContain('findAndModify:drives');
        expect(await drives.findOne({ id: 'base' })).toMatchObject({ children: ['root', folder.id] });
        expect(await drives.findOne({ id: folder.id })).toMatchObject({ children: [child.id] });
        expect(await core.createRecursiveDrives(owner, folder.id, [file], [['new.csv']])).toEqual([]);
        expect(upload).toHaveBeenCalledTimes(1);
        await expect(core.createDriveFolder({ ...owner, id: 'alice' }, 'denied', folder.id, false))
            .rejects.toMatchObject({ errorCode: enumCoreErrors.NO_PERMISSION_ERROR });
    } finally {
        upload.mockRestore();
    }
});

test('lists a single owner across cursor batches even when the combined drive exceeds 16 MiB', async () => {
    const notes = 'x'.repeat(1024 * 1024);
    const sharedUsers = ['alice', 'bob'].map(iid => ({ iid, ...permissions }));
    const files = Array.from({ length: 17 }, (_, i) => ({
        ...node('shared-' + i, [], 'private', 'file-' + i), sharedUsers, metadata: { notes }
    }));
    await client.db().collection('drives').insertMany(files);
    const drives = await core.getDrives({ ...owner, id: 'alice' });
    expect(Object.keys(drives)).toEqual([owner.id]);
    const nodes = drives[owner.id];
    expect(nodes).toHaveLength(files.length + 1);
    const listed = nodes.slice(0, -1);
    const ids = listed.map(file => file.id);
    expect(new Set(ids)).toEqual(new Set(files.map(file => file.id)));
    expect(nodes.at(-1)).toMatchObject({ id: 'shared_by_owner', children: ids });
    for (const file of listed) {
        expect(file.parent).toBe('shared_by_owner');
        expect(file.sharedUsers).toEqual([sharedUsers[0]]);
        expect(file.metadata['notes']).toHaveLength(notes.length);
    }
});

test('scopes WebDAV reads without changing the combined listing or who sees other recipients', async () => {
    const sharedUsers = ['alice', owner.id].map(iid => ({ iid, ...permissions }));
    const drives = client.db().collection('drives');
    await drives.insertMany([
        { ...node('base', ['root']), parent: null, sharedUsers },
        { ...node('shared', ['child']), managerId: 'bob', sharedUsers },
        { ...node('child', [], 'shared'), managerId: 'bob', sharedUsers },
        { ...node('private', []), managerId: 'bob' }
    ]);
    const all = await core.getDrives(owner);
    expect(all[owner.id].find(d => d.id === 'base')?.sharedUsers).toEqual(sharedUsers);
    const bob = all['bob'];
    expect(bob.map(d => d.id).sort()).toEqual(['child', 'shared', 'shared_by_bob']);
    expect(bob.find(d => d.id === 'shared')?.sharedUsers).toEqual([sharedUsers[1]]);
    expect(bob.find(d => d.id === 'child')?.parent).toBe('shared');
    expect(bob.at(-1)?.children).toEqual(['shared']);
    expect(await core.getDrives(owner, undefined, 'own')).toEqual({ owner: all[owner.id] });
    const shared = await core.getDrives(owner, undefined, 'shared');
    expect(Object.keys(shared)).toEqual(['bob']);
    expect(shared['bob'].map(d => d.id).sort()).toEqual(bob.map(d => d.id).sort());
    const admin = await core.getDrives({ ...owner, type: enumUserTypes.ADMIN });
    expect(admin['bob'].find(d => d.id === 'shared')?.sharedUsers).toEqual(sharedUsers);
});

test('keeps WebDAV paths and shared roots without loading file details or recipient lists', async () => {
    const sharedUsers = [owner.id, 'other'].map(iid => ({ iid, ...permissions }));
    const drives = client.db().collection('drives');
    await drives.insertMany([
        { ...node('base', ['root']), parent: null, sharedUsers },
        { ...node('shared', [], 'hidden-parent', 'f4'), managerId: 'bob', sharedUsers },
        { ...node('private', []), managerId: 'bob' }
    ]);
    const mine = await core.getDrivePaths(owner, 'own');
    expect(Object.keys(mine)).toEqual([owner.id]);
    expect(mine[owner.id].find(d => d.id === 'left')).toEqual({
        id: 'left', name: 'left', path: ['base', 'root', 'a', 'left'], type: enumDriveNodeTypes.FILE,
        fileId: 'f1', managerId: owner.id, parent: 'a'
    });
    expect(mine[owner.id].some(d => d.id === 'deleted')).toBe(false);
    const shared = await core.getDrivePaths(owner, 'shared');
    expect(Object.keys(shared)).toEqual(['bob']);
    expect(shared['bob'].map(d => d.id)).toEqual(['shared', 'shared_by_bob']);
    expect(shared['bob'][0]).not.toHaveProperty('sharedUsers');
    expect(shared['bob'][0]).not.toHaveProperty('metadata');
    expect(shared['bob'][1].name).toBe('Shared');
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
    const drives = client.db().collection('drives');
    const details = { description: 'Sample file', metadata: { visit: 3 } };
    await drives.updateOne({ id: 'left' }, { $set: details });
    const copy = jest.spyOn(store, 'copyObject').mockImplementation(async () => undefined);
    try {
        await core.copyDrive(owner, 'root', 'target');
        expect(copy.mock.calls.map(call => call[1]).sort()).toEqual(['f1', 'f2']);
        expect(commands.filter(c => c === 'find:files')).toHaveLength(1);
        expect(commands.filter(c => c === 'find:drives')).toHaveLength(4);
        const copied = await drives.findOne({ name: 'left', id: { $ne: 'left' } });
        expect(copied).toMatchObject({ ...details, managerId: owner.id, type: enumDriveNodeTypes.FILE });
        expect(copied?.['path']).toEqual(['base', 'target', expect.any(String), copied?.['parent'], copied?.['id']]);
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

test('walks descendants without loading descriptions, metadata or sharing lists', async () => {
    const drives = core.db.collections.drives_collection;
    const find = jest.spyOn(drives, 'find');
    const ids: string[] = [];
    const files: string[] = [];
    try {
        await core.recursiveFindDrives(node('root', ['z', 'a']), files, ids);
        expect(ids).toEqual(['root', 'z', 'right', 'a', 'left']);
        expect(files).toEqual(['f2', 'f1']);
        expect(find).toHaveBeenCalledTimes(2);
        for (const [, options] of find.mock.calls) {
            expect(options?.projection).toEqual({ _id: 0, id: 1, type: 1, children: 1, managerId: 1, path: 1, fileId: 1 });
        }
    } finally {
        find.mockRestore();
    }
});

test('deletes only reachable active drives and their files with one read per level', async () => {
    await core.deleteDrive(owner, 'root');
    expect(commands.filter(c => c === 'find:drives')).toHaveLength(3);
    const db = client.db();
    expect((await db.collection('drives').distinct('id', { 'life.deletedTime': null })).sort()).toEqual(['hidden', 'target']);
    expect(await db.collection('files').distinct('id', { 'life.deletedTime': null })).toEqual(['f3']);
});
