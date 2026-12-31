/** @jest-environment node */
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import request from 'supertest';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { enumEventStatus, enumFileCategories, IUserWithoutToken } from '@itmat-broker/itmat-types';
import type { DBType } from '../src/database/database';
import { FileDownloadController } from '../src/rest/fileDownload';

function setup() {
    const file = { fileCategory: enumFileCategories.USER_DRIVE_FILE, fileName: 'sample.txt', uri: 'sample' };
    const findOne = jest.fn().mockResolvedValue(file);
    const insertOne = jest.fn();
    const store = new ObjectStore();
    const downloadFile = jest.spyOn(store, 'downloadFile');
    const findRole = jest.fn();
    const db = { collections: { files_collection: { findOne }, roles_collection: { findOne: findRole }, log_collection: { insertOne } } };
    const controller = new FileDownloadController(db as unknown as DBType, store);
    const app = express();
    app.get('/file/:fileId', (req, res) => {
        req.user = { id: 'user', username: 'tester' } as IUserWithoutToken;
        controller.fileDownloadController(req, res);
    });
    return { app, findOne, findRole, insertOne, downloadFile };
}

test.each([
    [Object.assign(new Error('Storage unavailable'), { bucket: 'internal' }), 'Storage unavailable'],
    [{ stack: 'private trace', message: 'storage details' }, 'Unknown error']
] as const)('keeps download failure details out of the response (case %#)', async (failure, loggedError) => {
    const { app, insertOne, downloadFile } = setup();
    downloadFile.mockRejectedValue(failure);
    await request(app).get('/file/sample').expect(500, { error: 'File download failed.' });
    expect(insertOne).toHaveBeenCalledWith(expect.objectContaining({ status: enumEventStatus.FAIL, errors: loggedError }));
});

test('returns the existing not-found response without requesting a stream', async () => {
    const { app, findOne, downloadFile } = setup();
    findOne.mockResolvedValue(null);
    await request(app).get('/file/missing').expect(404, { error: 'File not found' });
    expect(downloadFile).not.toHaveBeenCalled();
});

test('looks up one role ID per study download and denies access after revocation', async () => {
    const { app, findOne, findRole, downloadFile } = setup();
    findOne.mockResolvedValue({ fileCategory: enumFileCategories.STUDY_DATA_FILE, studyId: 'study', fileName: 'data.csv', uri: 'data' });
    findRole.mockResolvedValueOnce({ _id: 'role' }).mockResolvedValueOnce(null);
    downloadFile.mockResolvedValue(Readable.from(['data']));
    await request(app).get('/file/data').expect(200, 'data');
    expect(findRole).toHaveBeenCalledWith(
        { 'studyId': 'study', 'users': 'user', 'life.deletedTime': null }, { projection: { _id: 1 } }
    );
    await request(app).get('/file/data').expect(404, { error: 'You do not have the necessary permission.' });
    expect(downloadFile).toHaveBeenCalledTimes(1);
});

test('streams the requested file as an attachment', async () => {
    const { app, downloadFile } = setup();
    downloadFile.mockResolvedValue(Readable.from(['sample data']));
    await request(app).get('/file/sample').expect('Content-Disposition', 'attachment; filename="sample.txt"').expect(200, 'sample data');
});

test.each(['waiting for storage', 'streaming'])('releases the source when the client disconnects while %s', async phase => {
    const { app, downloadFile, insertOne } = setup();
    const server = app.listen(0, '127.0.0.1');
    const source = new PassThrough();
    const closed = new Promise<void>(resolve => source.once('close', resolve));
    const abort = new AbortController();
    try {
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const disconnected = new Promise<void>(resolve => {
            server.once('request', (_req, res) => res.once('close', resolve));
        });
        downloadFile.mockImplementation(async () => {
            if (phase === 'waiting for storage') {
                abort.abort();
                await disconnected;
            } else {
                source.write('partial');
            }
            return source;
        });
        const response = fetch(`http://127.0.0.1:${port}/file/sample`, { signal: abort.signal });
        if (phase === 'waiting for storage') {
            await expect(response).rejects.toMatchObject({ name: 'AbortError' });
        } else {
            expect((await response).status).toBe(200);
            abort.abort();
        }
        await closed;
        expect(source.destroyed).toBe(true);
        expect(insertOne).toHaveBeenCalledTimes(1);
    } finally {
        source.destroy();
        server.close();
        server.closeAllConnections();
    }
});
