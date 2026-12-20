import jwt from 'jsonwebtoken';
import { DataCore, DataTransformationCore, FileCore, PermissionCore, userRetrieval, UtilsCore } from '@itmat-broker/itmat-cores';
import { db } from '../database/database';
import multer from 'multer';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@itmat-broker/itmat-commons';
import { v4 as uuid } from 'uuid';
import { enumConfigType, IStudyConfig, defaultSettings, enumFileTypes, IFile, enumFileCategories, CoreError, enumCoreErrors } from '@itmat-broker/itmat-types';
import { objStore } from '../objStore/objStore';
import type { Readable } from 'node:stream';

const fileCore = new FileCore(db, objStore);
const permissionCore = new PermissionCore(db);
const utilsCore = new UtilsCore();
const dataTransformationCore = new DataTransformationCore(utilsCore);
const dataCore = new DataCore(db, objStore, fileCore, permissionCore, utilsCore, dataTransformationCore);

export const tokenAuthentication = async (token: string) => {
    if (token !== '') {
        const decodedPayload = jwt.decode(token);

        if (decodedPayload !== null && typeof decodedPayload === 'object') {
            // Check if it's a system token
            if (decodedPayload['isSystemToken'] === true) {

                try {
                    jwt.verify(token, decodedPayload['publicKey']);
                    return await userRetrieval(db, decodedPayload['publicKey'], true, decodedPayload['userId']);
                } catch {
                    return false;
                }
            }

            // Handle regular user token
            const pubkey = decodedPayload['publicKey'];
            if (!pubkey) {
                return false;
            }

            try {
                jwt.verify(token, pubkey);
                return await userRetrieval(db, pubkey);
            } catch {
                return false;
            }
        }
        return false;
    }
    return null;
};

// Generic tRPC procedures need a reopenable file. Older study clients also send
// the file before the study ID, so the destination bucket is not known yet.
export const temporaryFiles = {
    _handleFile(req, file, done) {
        void stageFile(req, file.stream).then(info => done(null, info), done);
    },
    _removeFile(_req, file, done) {
        void file.cleanup().then(() => done(null), done);
    }
};

async function stageFile(req, stream: Readable) {
    const dir = await mkdtemp(join(tmpdir(), 'dmp-upload-'));
    const path = join(dir, 'content');
    const cleanup = async () => rm(dir, { recursive: true, force: true }).catch(error => Logger.error(error));
    try {
        if (req.res.destroyed || (req.destroyed && !req.complete)) throw new Error('Upload aborted.');
        req.res.once('close', cleanup);
        await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
        return { createReadStream: () => createReadStream(path), cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

async function storeStudyFile(req, openStream: () => Readable) {
    const studyId = req.body.studyId;
    if (!req.user || typeof studyId !== 'string' || !studyId) throw new Error(enumCoreErrors.NO_PERMISSION_ERROR);
    const roles = await permissionCore.getRolesOfUser(req.user, req.user.id, studyId);
    if (!roles.length) throw new Error(enumCoreErrors.NO_PERMISSION_ERROR);
    const config = await db.collections.configs_collection.findOne({ type: enumConfigType.STUDYCONFIG, key: studyId });
    const limit = (config?.properties as IStudyConfig)?.defaultMaximumFileSize ?? defaultSettings.studyConfig.defaultMaximumFileSize;
    const uri = uuid();
    try {
        const { fileSize, hash } = await objStore.uploadStream(openStream(), studyId, uri, limit);
        return { studyId, uri, fileSize, hash };
    } catch (error) {
        if (error instanceof CoreError) throw error;
        throw new CoreError(enumCoreErrors.FILE_STREAM_ERROR, (error as Error).message, 'INTERNAL_SERVER_ERROR');
    }
}

const studyUpload = multer({
    defParamCharset: 'utf8',
    limits: { files: 1 },
    storage: {
        _handleFile(req, file, done) {
            if (!req.body.studyId) {
                // Pause until staging attaches its writer. The study limit is checked on replay.
                let size = 0;
                file.stream.pause().on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > defaultSettings.studyConfig.defaultMaximumFileSize) {
                        file.stream.destroy(new Error('File size exceeds the limit.'));
                    }
                });
                return temporaryFiles._handleFile(req, file, done);
            }
            void storeStudyFile(req, () => file.stream).then(info => done(null, info), done);
        },
        _removeFile(req, file, done) {
            if (file.cleanup) return temporaryFiles._removeFile(req, file, done);
            void objStore.discardUpload(file.studyId, file.uri).then(() => done(null), done);
        }
    },
    fileFilter(req, file, done) {
        if (!req.user) return done(new Error(enumCoreErrors.NOT_LOGGED_IN));
        const type = file.originalname.split('.').pop().toUpperCase();
        if (!Object.hasOwn(enumFileTypes, type)) return done(new Error(`File type ${type} not supported.`));
        done(null, true);
    }
}).any();

export async function uploadFileData(req, res) {
    let stored: Awaited<ReturnType<typeof storeStudyFile>> | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            studyUpload(req, res, error => error ? reject(error) : resolve());
        });
        const file = req.files?.[0];
        if (!file) throw new Error('Missing filename.');
        const upload = file.createReadStream ? await storeStudyFile(req, file.createReadStream) : file;
        stored = upload;
        const { studyId, uri, fileSize, hash } = upload;
        if (studyId !== req.body.studyId) throw new Error('Invalid study ID.');
        const { fieldId, description, properties } = req.body;
        const fileEntry: IFile = {
            id: uuid(),
            studyId,
            userId: null,
            fileName: file.originalname,
            fileSize,
            description,
            uri,
            hash,
            fileType: file.originalname.split('.').pop().toUpperCase(),
            fileCategory: enumFileCategories.STUDY_DATA_FILE,
            properties: properties ? JSON.parse(properties) : {},
            sharedUsers: [],
            life: { createdTime: Date.now(), createdUser: req.user.id, deletedTime: null, deletedUser: null },
            metadata: {}
        };
        const response = await dataCore.uploadFileDataWithFileEntry(req.user, studyId, fieldId, fileEntry,
            JSON.stringify({ ...fileEntry.properties, FileName: file.originalname }));
        await db.collections.files_collection.insertOne(fileEntry);
        stored = undefined;
        res.status(200).json({ result: { data: response } });
    } catch (error) {
        if (stored) await objStore.discardUpload(stored.studyId, stored.uri);
        if (error instanceof CoreError && error.code === 'INTERNAL_SERVER_ERROR') {
            return res.status(500).json({ message: 'Error uploading file to MinIO', error: { message: error.message } });
        }
        if ((error as Error).message === 'File size exceeds the limit.') {
            return res.status(400).json({ message: 'File size exceeds the limit' });
        }
        res.status(400).json({ message: 'Failed to upload file.', error: { message: (error as Error).message } });
    }
}
