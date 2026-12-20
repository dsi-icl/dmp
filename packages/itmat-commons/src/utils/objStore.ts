import * as Minio from 'minio';
import { Logger } from './logger';
import type { Readable } from 'stream';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { CoreError, enumCoreErrors } from '@itmat-broker/itmat-types';

export interface IObjectStoreConfig {
    host: string;
    port: number;
    accessKey: string;
    secretKey: string;
    bucketRegion?: string;
    useSSL: boolean;
}

export class ObjectStore {
    private config?: IObjectStoreConfig;
    private client?: Minio.Client;

    public async isConnected(): Promise<boolean> {
        try {
            if (this.client)
                await this.client.listBuckets();
            return true;
        } catch (__unused__exception) {
            return false;
        }
    }

    public async disconnect(): Promise<boolean> {
        this.client = undefined;
        return true;
    }

    public async connect(config: IObjectStoreConfig): Promise<(Minio.BucketItemFromList)[]> {
        Logger.log('Checking connection to object store.');
        this.config = config;
        const minioClient = new Minio.Client({
            endPoint: config.host,
            port: config.port,
            useSSL: config.useSSL,
            accessKey: config.accessKey,
            secretKey: config.secretKey
        });
        this.client = minioClient;
        return await minioClient.listBuckets();
    }

    public async uploadFile(fileStream: Readable, bucketId: string, uri: string, size?: number): Promise<string> {
        const result = await this.uploadStream(fileStream, bucketId, uri, size);
        return result.etag;
    }

    public async uploadStream(file: Readable, bucketId: string, uri: string, limit = 5 * 1024 ** 4) {
        return pipeline(file, async () => {
            const bucket = bucketId.toLowerCase();
            const client = await this.prepareUpload(bucketId, uri);
            const hash = createHash('sha256');
            const parts: Array<{ part: number; etag: string }> = [];
            let uploadID: string | undefined;
            let fileSize = 0;
            // MinIO allows at most 10,000 parts. Grow parts only for unusually large files.
            let partSize = 8 * 1024 ** 2;
            let chunks: Buffer[] = [];
            let buffered = 0;

            const flush = async () => {
                uploadID ??= await client.initiateNewMultipartUpload(bucket, uri, {});
                const part = await client.uploadPart({
                    bucketName: bucket, objectName: uri, uploadID, partNumber: parts.length + 1, headers: {}
                }, Buffer.concat(chunks, buffered));
                parts.push(part);
                chunks = [];
                buffered = 0;
                if (parts.length % 1000 === 0) partSize *= 2;
            };
            try {
                // Let pipeline propagate the actual failure instead of an iterator AbortError.
                for await (const chunk of file.iterator({ destroyOnReturn: false })) {
                    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    fileSize += bytes.length;
                    if (fileSize > limit) throw new CoreError(enumCoreErrors.UNQUALIFIED_ERROR, 'File size exceeds the limit.');
                    hash.update(bytes);
                    for (let offset = 0; offset < bytes.length;) {
                        const length = Math.min(bytes.length - offset, partSize - buffered);
                        chunks.push(bytes.subarray(offset, offset + length));
                        offset += length;
                        buffered += length;
                        if (buffered === partSize) await flush();
                    }
                }
                if (uploadID && buffered) await flush();
                const result = uploadID
                    ? await client.completeMultipartUpload(bucket, uri, uploadID, parts)
                    : await client.putObject(bucket, uri, Buffer.concat(chunks, buffered));
                return { etag: result.etag, fileSize, hash: hash.digest('hex') };
            } catch (error) {
                if (uploadID) await client.abortMultipartUpload(bucket, uri, uploadID).catch(err => Logger.error(err));
                throw error;
            }
        });
    }

    public async discardUpload(bucketId: string, uri: string) {
        await this.client?.removeObject(bucketId.toLowerCase(), uri).catch(err => Logger.error(err));
    }

    private async prepareUpload(bucketId: string, uri: string) {
        if (!this.client) {
            throw new Error('Connection failed.');
        }
        const lowerCaseBucketId = bucketId.toLowerCase();
        const bucketExists = await this.client.bucketExists(lowerCaseBucketId);
        if (!bucketExists) {
            await this.client.makeBucket(lowerCaseBucketId, this.config?.bucketRegion ?? '');
        }

        /* check if object already exists because if it does, minio supplant the old file without warning*/
        let fileExists;
        try {
            await this.client.statObject(lowerCaseBucketId, uri);
            fileExists = true;
        } catch (__unused__exception) {
            fileExists = false;
        }

        if (fileExists) {
            throw new Error(`File "${uri}" of bucket "${bucketId}" already exists.`);
        }
        return this.client;
    }

    public async copyObject(sourceBucket: string, sourceUri: string, targetBucket: string, targetUri: string) {
        if (!this.client) {
            throw new Error('Connection failed.');
        }

        const lowerSourceBucket = sourceBucket.toLowerCase();
        const lowerTargetBucket = targetBucket.toLowerCase();

        // Ensure target bucket exists
        const bucketExists = await this.client.bucketExists(lowerTargetBucket);
        if (!bucketExists) {
            await this.client.makeBucket(lowerTargetBucket, this.config?.bucketRegion ?? '');
        }
        // Copy the object
        const conds = new Minio.CopyConditions();
        const result = await this.client.copyObject(lowerTargetBucket, targetUri, `/${lowerSourceBucket}/${sourceUri}`, conds);
        if (Object.hasOwn(result, 'Etag'))
            return (result as Record<string, unknown>)?.['Etag'];
        else
            return (result as Record<string, unknown>)?.['etag'];
    }

    public async downloadFile(buckerId: string, uri: string): Promise<Readable> {
        if (!this.client) {
            throw new Error('Connection failed.');
        }
        // PRECONDITION: studyId and file exists (checked by interface resolver)
        const lowerBuckerId = buckerId.toLowerCase();
        const stream = this.client.getObject(lowerBuckerId, uri);
        return stream as Promise<Readable>;
    }
}
