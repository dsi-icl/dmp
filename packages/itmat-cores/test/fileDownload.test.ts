/** @jest-environment node */
import express from 'express';
import { Readable } from 'node:stream';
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
    const db = { collections: { files_collection: { findOne }, log_collection: { insertOne } } };
    const controller = new FileDownloadController(db as unknown as DBType, store);
    const app = express();
    app.get('/file/:fileId', (req, res) => {
        req.user = { id: 'user', username: 'tester' } as IUserWithoutToken;
        controller.fileDownloadController(req, res);
    });
    return { app, findOne, insertOne, downloadFile };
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

test('streams the requested file as an attachment', async () => {
    const { app, downloadFile } = setup();
    downloadFile.mockResolvedValue(Readable.from(['sample data']));
    await request(app).get('/file/sample').expect('Content-Disposition', 'attachment; filename="sample.txt"').expect(200, 'sample data');
});
