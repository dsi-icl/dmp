import { FileUpload, IUserWithoutToken, enumFileCategories, enumFileTypes } from '@itmat-broker/itmat-types';
import { FileCore } from '../coreFunc/fileCore';
import { v4 as uuid } from 'uuid';
import { Readable } from 'stream';
import { ObjectStore } from '@itmat-broker/itmat-commons';

export async function convertToBufferAndUpload(fileCore: FileCore, requester: IUserWithoutToken, jsonObject: Record<string, unknown> | Record<string, unknown>[]) {

    const fileUpload: FileUpload = {
        filename: uuid(),
        mimetype: 'application/json',
        encoding: 'utf-8',
        createReadStream: () => {
            const jsonString = JSON.stringify(jsonObject);
            const stream = new Readable();
            stream.push(jsonString);
            stream.push(null); // Indicates the end of the stream
            return stream;
        }

    };

    const res = await fileCore.uploadFile(
        requester,
        null,
        null,
        fileUpload,
        enumFileTypes.JSON,
        enumFileCategories.CACHE,
        undefined,
        undefined
    );
    return res;
}

export async function getJsonFileContents(objStore: ObjectStore, buckerId: string, uri: string): Promise<Record<string, unknown>> {
    try {
        const stream = await objStore.downloadFile(buckerId, uri);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        return JSON.parse(data.toString('utf8'));
    } catch {
        throw new Error('Failed to fetch and parse JSON file.');
    }
}
