import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { Client } from 'minio';

test('MinIO reads a notification split across UTF-8 chunks after a heartbeat', async () => {
    const client = new Client({ endPoint: 'localhost', region: 'us-east-1' });
    const record = { s3: { object: { key: '测试.csv' } } };
    const bytes = Buffer.from('{"Records":null}\n' + JSON.stringify({ Records: [record] }) + '\n');
    const split = bytes.indexOf('测') + 1;
    const response = Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
    jest.spyOn(client, 'makeRequestAsync')
        .mockResolvedValueOnce(response as IncomingMessage)
        .mockRejectedValue(new Error('Unexpected second poll'));

    const listener = client.listenBucketNotification('test-bucket', '', '', []);
    const notification = new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.once('notification', event => {
            listener.stop();
            resolve(event);
        });
    });
    await expect(notification).resolves.toEqual(record);
});
