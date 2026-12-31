/**
 * @with Minio
 */

import { ObjectStore } from '../../src/utils';
import path from 'path';
import fs from 'fs-extra';
import { Readable } from 'stream';
import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { Client } from 'minio';

const ACCESS_KEY = 'minioadmin';
const SECRET_KEY = 'minioadmin';
const HOST = 'localhost';

declare const global: typeof globalThis & {
    hasMinio: boolean;
    minioContainerPort: number;
};

if (global.hasMinio) describe('OBJECT STORE CLASS TESTS', () => {
    let client: ObjectStore;
    const probe = new Client({ endPoint: HOST, port: global.minioContainerPort, accessKey: ACCESS_KEY, secretKey: SECRET_KEY, useSSL: false });
    beforeEach(async () => {
        client = new ObjectStore();
        await client.connect({
            host: HOST,
            port: global.minioContainerPort,
            accessKey: ACCESS_KEY,
            secretKey: SECRET_KEY,
            useSSL: false
        });
    });

    test('Connect to store', async () => {
        const objstore = new ObjectStore();
        const connectresult = await objstore.connect({
            host: HOST,
            port: global.minioContainerPort,
            accessKey: ACCESS_KEY,
            secretKey: SECRET_KEY,
            bucketRegion: 'test-bucket',
            useSSL: false
        });
        expect(connectresult).toEqual([]);
    });

    test('Upload file where studyId bucket doesnt exist yet', async () => {
        const uploadResult = await client.uploadFile(
            fs.createReadStream(path.join(__dirname, '../files/fakefile.txt')),
            'fakeStudy1',
            '1459034jf9jdklsafj2ojffo-qj-s0fjds0fa'
        );
        expect(typeof uploadResult).toBe('string');
    });

    test('Upload file where studyId bucket already exists', async () => {
        await client.uploadFile(
            fs.createReadStream(path.join(__dirname, '../files/fakefile.txt')),
            'fakeStudy2',
            '145safj2ojffo-qj-sdfsad0fjds0fafdsj21'
        );

        const uploadResult = await client.uploadFile(
            fs.createReadStream(path.join(__dirname, '../files/fakefile.txt')),
            'fakeStudy2',
            '145safd0445klfsaj-sdfsad0fjds0fafdsj21'
        );
        expect(typeof uploadResult).toBe('string');
    });

    test('Upload file whose name is duplicated', async () => {
        await client.uploadFile(
            fs.createReadStream(path.join(__dirname, '../files/fakefile2.txt')),
            'fakeStudy3',
            'jkfljsdkfjij042rjio2-fi0-ds9a'
        );

        let uploadResult;
        let error: unknown;
        try {
            uploadResult = await client.uploadFile(
                fs.createReadStream(path.join(__dirname, '../files/fakefile.txt')),
                'fakeStudy3',
                'jkfljsdkfjij042rjio2-fi0-ds9a'
            );
        } catch (e) {
            error = e;
        }
        expect(uploadResult).toBeUndefined();
        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error)
            expect(error.toString()).toBe('Error: File "jkfljsdkfjij042rjio2-fi0-ds9a" of bucket "fakeStudy3" already exists.');
    });

    test('streams a full part before EOF and preserves the digest and bytes at the limit', async () => {
        const first = Buffer.alloc(8 * 1024 ** 2, 3);
        const tail = Buffer.from('tail');
        async function* input() {
            yield first;
            expect(await probe.findUploadId('streamed', 'split')).toBeDefined();
            yield tail;
        }
        const result = await client.uploadStream(Readable.from(input(), { highWaterMark: 0 }), 'streamed', 'split', first.length + tail.length);
        expect(result.hash).toBe(createHash('sha256').update(first).update(tail).digest('hex'));
        expect(result.fileSize).toBe(first.length + tail.length);
        expect((await buffer(await client.downloadFile('streamed', 'split'))).equals(Buffer.concat([first, tail]))).toBe(true);
    });

    test('aborts incomplete parts when the next chunk exceeds the limit', async () => {
        const first = Buffer.alloc(8 * 1024 ** 2);
        const stream = Readable.from([first, Buffer.from('x')]);
        await expect(client.uploadStream(stream, 'streamed', 'oversize', first.length)).rejects.toThrow('File size exceeds the limit.');
        expect(await probe.findUploadId('streamed', 'oversize')).toBeUndefined();
        await expect(probe.statObject('streamed', 'oversize')).rejects.toMatchObject({ code: 'NotFound' });
    });

    test('aborts an active multipart upload if the source disconnects', async () => {
        async function* interrupted() {
            yield Buffer.alloc(8 * 1024 ** 2);
            expect(await probe.findUploadId('streamed', 'lost')).toBeDefined();
            throw new Error('Source disconnected');
        }
        const stream = Readable.from(interrupted(), { highWaterMark: 0 });
        await expect(client.uploadStream(stream, 'streamed', 'lost')).rejects.toThrow('Source disconnected');
        expect(await probe.findUploadId('streamed', 'lost')).toBeUndefined();
    });

    test('Download file', async () => {
        await client.uploadFile(
            fs.createReadStream(path.join(__dirname, '../files/fakefile2.txt')),
            'fakeStudy3',
            'sdfsad0fjds0fafdsj21'
        );
        const downloadResult = await client.downloadFile(
            'fakeStudy3',
            'sdfsad0fjds0fafdsj21'
        );

        const streamToString = async (inputStream: Readable) => {
            return new Promise((resolve, reject) => {
                let string = '';
                inputStream
                    .on('data', data => { string = `${string}${data.toString()}`; })
                    .on('end', () => { resolve(string); })
                    .on('error', reject);
            });
        };
        expect(await streamToString(downloadResult)).toBe('just a fake file 2.');
    });
}); else test(`${__filename.split(/[\\/]/).pop()} skipped because it requires Minio on Docker`, () => {
    expect(true).toBe(true);
});
