/** @jest-environment node */
import { v2 as webdav } from 'webdav-server';
import request from 'supertest';
import type { FileUpload, IUserWithoutToken } from '@itmat-broker/itmat-types';
import { EventEmitter, once } from 'node:events';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { DMPFileSystem } from '../src/webdav/dmpWebDAV';

const user = { id: 'me' } as IUserWithoutToken;
const context = { user, headers: {} } as webdav.RequestContext & webdav.ReadDirInfo['context'];
const path = (name: string) => new webdav.Path(name);
const info = { context };
const node = (id: string, name: string, ...parents: string[]) => ({ id, name, path: [...parents, id], type: name.endsWith('.csv') ? 'FILE' : 'FOLDER' });

function setup() {
    const mine = [
        node('root', 'My Drive'), node('src', 'From', 'root'), node('dest', 'To', 'root'),
        node('other', 'same.csv', 'root', 'dest'), node('source', 'same.csv', 'root', 'src'),
        node('out', 'Out', 'root', 'dest')
    ];
    const shared = [
        node('src', 'Public', 'hidden'), node('file', 'results.csv', 'hidden', 'src')
    ];
    const drive = {
        getDrivePaths: jest.fn(async (_user, scope): Promise<Record<string, typeof mine>> => scope === 'own' ? { me: mine } : { alice: shared }),
        copyDrive: jest.fn(), editDrive: jest.fn(), deleteDrive: jest.fn(), createDriveFolder: jest.fn(), createDriveFile: jest.fn()
    };
    const find = jest.fn().mockReturnValue({
        toArray: async () => [{ id: 'alice', firstname: 'Alice', lastname: 'Smith' }]
    });
    const db = { collections: { users_collection: { find } } };
    const fs = new DMPFileSystem(...[db, {}, drive, {}, {}] as unknown as ConstructorParameters<typeof DMPFileSystem>);
    return { fs, drive, find, shared, mine };
}

async function propfind(fs: DMPFileSystem) {
    const users = new webdav.SimpleUserManager();
    users.getDefaultUser = done => done({ ...user, uid: user.id });
    const server = new webdav.WebDAVServer({ httpAuthentication: new webdav.HTTPBasicAuthentication(users) });
    // The local webdav.d.ts describes only the DMP overrides of FileSystem.
    await server.setFileSystemAsync('/DMP', fs as unknown as Parameters<typeof server.setFileSystemAsync>[1]);
    const client = request((req, res) => server.executeRequest(req, res));
    return (dir: string) => client.propfind('/DMP/' + dir).set('Depth', '1').expect(207);
}

test('reuses visible paths for PROPFIND properties and refreshes the next listing', async () => {
    const { fs, drive, mine, find } = setup();
    const list = await propfind(fs);
    const first = await list('My%20Drive');
    expect(first.text).toContain('From');
    expect(first.text).toContain('To');
    expect(first.text).not.toContain('same.csv');
    expect(drive.getDrivePaths).toHaveBeenCalledTimes(2);

    mine.splice(1);
    const next = await list('My%20Drive');
    expect(next.text).not.toContain('From');
    expect(drive.getDrivePaths).toHaveBeenCalledTimes(4);

    const shared = await list('Shared/Alice%20Smith');
    expect(shared.text).toContain('Public');
    expect(drive.getDrivePaths).toHaveBeenCalledTimes(6);
    expect(find).toHaveBeenCalledTimes(2);
});

test('does not reuse PROPFIND results for another request, unlisted paths or writes', async () => {
    const { fs, mine } = setup();
    const http = (method: string) => Object.assign(Object.create(webdav.HTTPRequestContext.prototype), context, { request: { method } });
    const propfind = http('PROPFIND');
    const put = http('PUT');
    const exists = jest.fn();
    const folder = path('/My Drive/From');
    await fs._fastExistCheck(propfind, folder, exists);
    await fs._fastExistCheck(put, folder, exists);
    await fs._readDir(folder, { context: propfind }, jest.fn());
    mine.splice(1);
    await fs._fastExistCheck(propfind, path('/My Drive/From/same.csv'), exists);
    await fs._fastExistCheck(propfind, path('/My Drive/From/missing.csv'), exists);
    await fs._fastExistCheck(http('PROPFIND'), folder, exists);
    await fs._fastExistCheck(put, folder, exists);
    expect(exists.mock.calls).toEqual([[true], [true], [true], [false], [false], [false]]);
});

test('checks study membership and fetches permitted filenames independently for PROPFIND', async () => {
    const getStudyPaths = jest.fn(async () => [{ id: 'trial', name: 'Trial' }]);
    const getStudyFileNames = jest.fn(async () => ['one.csv', 'two.csv']);
    const fs = new DMPFileSystem(...[{}, {}, {}, { getStudyPaths }, { getStudyFileNames }] as unknown as ConstructorParameters<typeof DMPFileSystem>);
    const list = await propfind(fs);
    const result = await list('Study/Trial');
    expect(result.text).toContain('one.csv');
    expect(result.text).toContain('two.csv');
    expect(getStudyPaths).toHaveBeenCalledTimes(2);
    expect(getStudyFileNames).toHaveBeenCalledTimes(1);
    expect(getStudyFileNames).toHaveBeenCalledWith(expect.objectContaining(user), 'trial');
});

test('resolves names once per drive, preserves child order and matches complete path segments', async () => {
    const { fs, mine } = setup();
    let reads = 0;
    for (let i = 0; i < 100; i++) {
        const id = 'item-' + i;
        const child = node(id, 'data-' + i, 'root', 'src');
        Object.defineProperty(child, 'id', { get: () => { reads++; return id; } });
        mine.push(child);
    }
    const cb = jest.fn();
    await fs._readDir(path('/My Drive'), info, cb);
    expect(cb).toHaveBeenCalledWith(undefined, ['From', 'To']);
    expect(reads).toBeLessThan(2 * mine.length);
    const exists = jest.fn();
    await fs._fastExistCheck(context, path('/My Drive/From/same.csv'), exists);
    await fs._fastExistCheck(context, path('/My Drive/Fro'), exists);
    expect(exists.mock.calls).toEqual([[true], [false]]);
});

test('lists study paths in order and resolves only named study directories', async () => {
    const paths = [{ id: 'study', name: 'Trial' }, { id: 'alpha', name: 'Alpha' }];
    const getStudyPaths = jest.fn(async (_user, name?: string) => name === undefined ? paths : paths.filter(study => study.name === name));
    const fs = new DMPFileSystem(...[{}, {}, {}, { getStudyPaths }, {}] as unknown as ConstructorParameters<typeof DMPFileSystem>);
    const exists = jest.fn();
    await fs._fastExistCheck(context, path('/Study'), exists);
    await fs._fastExistCheck(context, path('/Unknown'), exists);
    await fs._fastExistCheck(context, path('/Unknown/Trial'), exists);
    expect(getStudyPaths).not.toHaveBeenCalled();
    await fs._fastExistCheck(context, path('/Study/Trial'), exists);
    await fs._fastExistCheck(context, path('/Study/Missing'), exists);
    expect(exists.mock.calls).toEqual([[true], [false], [false], [true], [false]]);
    const cb = jest.fn();
    await fs._readDir(path('/Study'), info, cb);
    await fs._readDir(path('/Study/Missing'), info, cb);
    expect(cb.mock.calls).toEqual([[undefined, ['Trial', 'Alpha']], [new Error('Path not found.')]]);
    expect(getStudyPaths.mock.calls).toEqual([[user, 'Trial'], [user, 'Missing'], [user, undefined], [user, 'Missing']]);
});

test('requests only file names for a study directory and preserves duplicate names', async () => {
    const studies = { getStudyPaths: jest.fn(async () => [{ id: 'study', name: 'Trial' }]) };
    const data = { getStudyFileNames: jest.fn(async () => ['b.csv', '', 'b.csv', 'a.csv']) };
    const fs = new DMPFileSystem(...[{}, {}, {}, studies, data] as unknown as ConstructorParameters<typeof DMPFileSystem>);
    const cb = jest.fn();
    await fs._readDir(path('/Study/Trial'), info, cb);
    expect(studies.getStudyPaths).toHaveBeenCalledWith(user, 'Trial');
    expect(data.getStudyFileNames).toHaveBeenCalledWith(user, 'study');
    expect(cb).toHaveBeenCalledWith(undefined, ['b.csv', '', 'b.csv', 'a.csv']);
});

test('lists only visible shared paths, without mutating path IDs or fetching unrelated users', async () => {
    const { fs, find, shared } = setup();
    const cb = jest.fn();
    await fs._readDir(path('/Shared'), info, cb);
    await fs._readDir(path('/Shared/Alice Smith'), info, cb);
    await fs._readDir(path('/Shared/Alice Smith/Public'), info, cb);
    expect(cb.mock.calls).toEqual([[undefined, ['Alice Smith']], [undefined, ['Public']], [undefined, ['results.csv']]]);
    const exists = jest.fn();
    await fs._fastExistCheck(context, path('/Shared/Alice Smith/Public/results.csv'), exists);
    await fs._fastExistCheck(context, path('/Shared/Alice Smith/From'), exists);
    expect(exists.mock.calls).toEqual([[true], [false]]);
    expect(shared[1].path).toEqual(['hidden', 'src', 'file']);
    expect(find).toHaveBeenCalledWith(
        { 'id': { $in: ['alice'] }, 'life.deletedTime': null },
        { projection: { _id: 0, id: 1, firstname: 1, lastname: 1 } }
    );
});

test.each(['_copy', '_move'] as const)('%s resolves both paths from a single drive read', async method => {
    const { fs, drive } = setup();
    const cb = jest.fn();
    await fs[method](path('/My Drive/From/same.csv'), path('/My Drive/To/Out/same.csv'), info, cb);
    expect(cb).toHaveBeenCalledWith(undefined, true);
    expect(drive.getDrivePaths).toHaveBeenCalledTimes(1);
    expect(drive.getDrivePaths).toHaveBeenCalledWith(user, 'own');
    if (method === '_copy') expect(drive.copyDrive).toHaveBeenCalledWith(user, 'source', 'out');
    else expect(drive.editDrive).toHaveBeenCalledWith(user, 'source', undefined, undefined, undefined, 'out');
});

test('does not query users when nothing is shared', async () => {
    const { fs, drive, find } = setup();
    drive.getDrivePaths.mockResolvedValue({});
    const cb = jest.fn();
    await fs._readDir(path('/Shared'), info, cb);
    expect(drive.getDrivePaths).toHaveBeenCalledWith(user, 'shared');
    expect(cb).toHaveBeenCalledWith(undefined, []);
    expect(find).not.toHaveBeenCalled();
});

test('rejects renamed, existing and nested destinations before invoking the drive operation', async () => {
    const { fs, drive } = setup();
    const cb = jest.fn();
    const source = path('/My Drive/From/same.csv');
    await fs._copy(source, path('/My Drive/To/Out/renamed.csv'), info, cb);
    await fs._copy(source, path('/My Drive/To/same.csv'), info, cb);
    await fs._move(path('/My Drive/To'), path('/My Drive/To/Out/To'), info, cb);
    expect(cb.mock.calls).toEqual([[expect.any(Error)], [expect.any(Error)], [expect.any(Error)]]);
    expect(drive.copyDrive).not.toHaveBeenCalled();
    expect(drive.editDrive).not.toHaveBeenCalled();
});

test('missing or partial paths fail once and never modify the drive', async () => {
    const { fs, drive } = setup();
    const cb = jest.fn();
    await fs._delete(path('/My Drive/From/same'), info, cb);
    await fs._openWriteStream(path('/My Drive/Unknown/new.csv'), info, cb);
    await fs._move(path('/My Drive/From/same.csv'), path('/My Drive/Missing/same.csv'), info, cb);
    expect(cb.mock.calls).toEqual([[expect.any(Error)], [expect.any(Error)], [expect.any(Error)]]);
    expect(drive.deleteDrive).not.toHaveBeenCalled();
    expect(drive.editDrive).not.toHaveBeenCalled();
});

async function openUpload(createDriveFile: (file: FileUpload) => Promise<void>, ctx = context) {
    const { fs, drive } = setup();
    drive.createDriveFile.mockImplementation(async (_user, _parent, _description, _type, file: FileUpload) => createDriveFile(file));
    return new Promise<Writable>((resolve, reject) => {
        void fs._openWriteStream(path('/My Drive/From/new.csv'), { context: ctx }, (err, stream) => {
            if (err || !stream) reject(err);
            else resolve(stream);
        });
    });
}

test('streams WebDAV bytes before EOF and waits for the drive entry before finishing', async () => {
    const chunks: Buffer[] = [];
    let saved = false;
    const sink = await openUpload(async file => {
        expect(file.filename).toBe('new.csv');
        for await (const chunk of file.createReadStream()) chunks.push(chunk);
        await new Promise(resolve => setImmediate(resolve));
        saved = true;
    });
    const done = finished(sink);
    const first = Buffer.alloc(128 * 1024, 42);
    expect(sink.write(first)).toBe(false);
    await once(sink, 'drain');
    await new Promise(resolve => setImmediate(resolve));
    expect(Buffer.concat(chunks).equals(first)).toBe(true);
    expect(saved).toBe(false);
    sink.end('end');
    await done;
    expect(saved).toBe(true);
    expect(Buffer.concat(chunks).equals(Buffer.concat([first, Buffer.from('end')]))).toBe(true);
});

test('propagates a storage failure without finishing the WebDAV write', async () => {
    const sink = await openUpload(async file => {
        await once(file.createReadStream(), 'readable');
        throw new Error('upload failed');
    });
    const done = finished(sink);
    sink.write('data');
    await expect(done).rejects.toThrow('upload failed');
    expect(sink.writableFinished).toBe(false);
});

test('closes the storage input if an HTTP request ends prematurely', async () => {
    const request = new EventEmitter();
    const ctx = Object.assign(Object.create(webdav.HTTPRequestContext.prototype), context, { request });
    const inputClosed = jest.fn();
    const sink = await openUpload(async file => {
        const input = file.createReadStream();
        input.once('close', inputClosed);
        await finished(input);
    }, ctx);
    const done = finished(sink);
    sink.write('partial');
    request.emit('close');
    await expect(done).rejects.toThrow('Upload interrupted.');
    expect(inputClosed).toHaveBeenCalledTimes(1);
});
