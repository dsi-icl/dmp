/* eslint-disable @typescript-eslint/no-explicit-any */
import { v2 as webdav } from 'webdav-server';
import { PassThrough, Readable, Writable } from 'stream';
import nodeFetch from 'node-fetch';
import { IUserWithoutToken, enumDriveNodeTypes, enumFileTypes } from '@itmat-broker/itmat-types';
import { FileCore } from '../coreFunc/fileCore';
import { DriveCore, DrivePath } from '../coreFunc/driveCore';
import { DBType } from '../database/database';
import { StudyCore } from '../coreFunc/studyCore';
import { DataCore } from '../coreFunc/dataCore';

class DMPFileSystemSerializer implements webdav.FileSystemSerializer {
    uid(): string {
        return 'DMPFileSystem-1.0'; // Unique identifier with versioning
    }

    serialize(fs: webdav.FileSystem, callback: webdav.ReturnCallback<unknown>): void {
        if (fs instanceof DMPFileSystem) {
            // we won't actually serialize anything.
            callback(undefined, {});
        } else {
            callback(new Error('Invalid file system type'), undefined);
        }
    }

    unserialize(serializedData: unknown, callback: webdav.ReturnCallback<webdav.FileSystem>): void {
        callback(undefined, undefined);
    }
}


export class DMPFileSystem extends webdav.FileSystem {
    router: unknown;
    isCopying: boolean;
    getFileResults: unknown;
    currentStudy: unknown;
    fileCore: FileCore;
    driveCore: DriveCore;
    studyCore: StudyCore;
    dataCore: DataCore;
    db: DBType;
    myDriveDirName: string;
    studyDirName: string;
    sharedDirName: string;

    constructor(db: DBType, fileCore: FileCore, driveCore: DriveCore, studyCore: StudyCore, dataCore: DataCore) {
        super(new DMPFileSystemSerializer());
        this.db = db;
        this.fileCore = fileCore;
        this.driveCore = driveCore;
        this.studyCore = studyCore;
        this.dataCore = dataCore;
        this.isCopying = false;

        // reserved key words
        this.myDriveDirName = 'My Drive';
        this.studyDirName = 'Study';
        this.sharedDirName = 'Shared';
    }

    private async ownDrives(user: IUserWithoutToken) {
        const drives = await this.driveCore.getDrivePaths(user, 'own');
        return indexDrives(drives[user.id] ?? []);
    }

    private async sharedDrives(user: IUserWithoutToken, ownerName?: string) {
        const drives = await this.driveCore.getDrivePaths(user, 'shared');
        const ownerIds = Object.keys(drives);
        if (!ownerIds.length) return [];
        const users = await this.db.collections.users_collection.find({
            'id': { $in: ownerIds }, 'life.deletedTime': null
        }, { projection: { _id: 0, id: 1, firstname: 1, lastname: 1 } }).toArray();
        const names = new Map(users.map(owner => [owner.id, `${owner.firstname} ${owner.lastname}`]));
        return ownerIds.map(id => ({ name: names.get(id) ?? 'NA', nodes: drives[id] }))
            .filter(owner => ownerName === undefined || owner.name === ownerName);
    }

    // webdav-server checks existence again for each property on every listed child.
    // Only reuse confirmed paths within this one authenticated PROPFIND request.
    private readonly listedPaths = new WeakMap<webdav.RequestContext, Set<string>>();

    override async _fastExistCheck(ctx: webdav.RequestContext, path: webdav.Path, callback: (exists: boolean) => void): Promise<void> {
        const pathStr = path.toString();
        let paths = this.listedPaths.get(ctx);
        if (pathStr === '/' || paths?.has(pathStr)) return callback(true);

        const parts = pathToArray(pathStr);
        if (parts[0] === this.myDriveDirName && this.isCopying) return callback(true);
        if (!paths && ctx instanceof webdav.HTTPRequestContext && ctx.request.method === 'PROPFIND') {
            paths = new Set();
            this.listedPaths.set(ctx, paths);
        }

        const user = ctx.user as unknown as IUserWithoutToken;
        let exists = false;
        if (parts[0] === this.myDriveDirName) {
            exists = hasPath(await this.ownDrives(user), parts);
        } else if (parts[0] === this.sharedDirName) {
            exists = parts.length === 1 || (await this.sharedDrives(user, parts[1]))
                .some(owner => hasPath(indexDrives(owner.nodes), parts.slice(2)));
        } else if (parts[0] === this.studyDirName) {
            exists = parts.length === 1 || (await this.studyCore.getStudyPaths(user, parts[1])).length > 0;
        }
        if (exists) paths?.add(pathStr);
        callback(exists);
    }

    override _displayName(path: webdav.Path, ctx: webdav.DisplayNameInfo, callback: webdav.ReturnCallback<string>): void {
        callback(undefined, 'Display name');
    }

    override _lockManager(path: webdav.Path, ctx: webdav.LockManagerInfo, callback: webdav.ReturnCallback<webdav.ILockManager>): void {
        callback(undefined, new webdav.LocalLockManager()); // Use local lock manager for simplicity
    }

    override _propertyManager(path: webdav.Path, ctx: webdav.PropertyManagerInfo, callback: webdav.ReturnCallback<webdav.IPropertyManager>): void {
        callback(undefined, new webdav.LocalPropertyManager()); // Use local property manager for simplicity
    }

    override _type(path: webdav.Path, ctx: webdav.TypeInfo, callback: webdav.ReturnCallback<webdav.ResourceType>): void {
        // Determine type based on path (directory if ends with '/', file otherwise)
        const fileExtensionRegex = /\.[^/]+$/;
        const isFile = fileExtensionRegex.test(path.toString());
        callback(undefined, isFile ? webdav.ResourceType.File : webdav.ResourceType.Directory);
    }

    override async _delete(path: webdav.Path, ctx: webdav.DeleteInfo, callback: webdav.SimpleCallback): Promise<void> {
        const user = ctx.context.user as any;
        const pathStr = path.toString();
        const pathArr = pathToArray(pathStr);
        if (pathArr.length <= 1) {
            callback(new Error('You can not edit the root node'));
            return;
        } else if (pathArr[1] === 'Study') {
            callback(new Error('You can not edit study data'));
            return;
        } else {
            const node = findDrive(await this.ownDrives(user), pathArr);
            if (!node) return callback(new Error('Failed to delete file'));
            try {
                await this.driveCore.deleteDrive(user, node.id);
                callback(undefined);
                return;
            } catch {
                callback(new Error('Failed to delete file'));
                return;
            }
        }
    }

    // TODO: upload file
    override async _create(path: webdav.Path, ctx: webdav.CreateInfo, callback: webdav.SimpleCallback): Promise<void> {
        const user = ctx.context.user as any;
        const pathStr = path.toString();
        const pathArr = pathToArray(pathStr);
        const fileExtensionRegex = /\.[^/]+$/;
        const isFile = fileExtensionRegex.test(pathStr);
        if (isFile) {
            this.isCopying = true;
            callback(undefined);
        } else {
            if (pathArr.length <= 1) {
                callback(new Error('You can not edit the root node'));
                return;
            } else if (pathArr[1] === 'Study') {
                callback(new Error('You can not edit study data'));
                return;
            } else {
                const parentPath = pathArr.slice(0, -1);
                const parentNode = findDrive(await this.ownDrives(user), parentPath);
                if (!parentNode) {
                    callback(new Error('You need to create the parent folder first'));
                } else {
                    try {
                        await this.driveCore.createDriveFolder(
                            user,
                            pathArr[pathArr.length - 1],
                            parentNode.id,
                            false,
                            undefined
                        );
                        callback(undefined);
                        return;
                    } catch {
                        callback(new Error('Failed to create folder'));
                        return;
                    }
                }
            }
        }
    }

    override async _openReadStream(path: webdav.Path, ctx: webdav.OpenReadStreamInfo, callback: webdav.ReturnCallback<Readable>): Promise<void> {
        const user = ctx.context.user as any;
        const pathStr = path.toString();
        const pathArr = pathToArray(pathStr);
        if (pathArr.length <= 1) {
            callback(new Error('You can not edit the root node'));
        } else {
            if (pathArr[1] === 'Study') {
                callback(new Error('You can not edit study data'));
            } else if (pathArr[0] === this.myDriveDirName) {
                const node = findDrive(await this.ownDrives(user), pathArr);
                if (!node) return callback(new Error('Failed to fetch file.'));
                const fileUri = `/file/${node.fileId}`;
                try {
                    const response = await nodeFetch(fileUri);
                    if (!response.ok) {
                        throw new Error('Failed to fetch file.');
                    }
                    callback(undefined, response.body as Readable);
                    return;
                } catch {
                    callback(new Error('Failed to fetch file.'));
                    return;
                }
            }
        }
    }

    override async _openWriteStream(path: webdav.Path, ctx: webdav.OpenWriteStreamInfo, callback: webdav.ReturnCallback<Writable>): Promise<void> {
        const user = ctx.context.user as any;
        const pathStr = path.toString();
        const pathArr = pathToArray(pathStr);
        if (pathArr.length <= 1) {
            callback(new Error('You can not edit the root node'));
            return;
        } else if (pathArr[1] === 'Study') {
            callback(new Error('You can not edit study data'));
        } else if (pathArr[0] === this.myDriveDirName) {
            const parentNode = findDrive(await this.ownDrives(user), pathArr.slice(0, -1));
            if (!parentNode) {
                this.isCopying = false;
                return callback(new Error('Path does not exist.'));
            }
            const input = new PassThrough();
            const upload = this.driveCore.createDriveFile(user, parentNode.id, undefined, enumFileTypes.UNKNOWN, {
                createReadStream: () => input,
                filename: path.fileName(),
                mimetype: 'application/octet-stream',
                encoding: 'utf-8'
            });
            const writeableStream = new Writable({
                write(chunk, encoding, done) {
                    input.write(chunk, encoding, done);
                },
                final(done) {
                    input.end();
                    // A WebDAV PUT must not report success until the drive entry is saved.
                    upload.then(() => done(), done);
                },
                destroy(error, done) {
                    input.destroy();
                    done(error);
                }
            });
            upload.catch(error => writeableStream.destroy(error));
            if (ctx.context instanceof webdav.HTTPRequestContext) {
                const { request } = ctx.context;
                const abort = () => {
                    if (!request.complete) writeableStream.destroy(new Error('Upload interrupted.'));
                };
                request.once('close', abort);
                writeableStream.once('close', () => request.off('close', abort));
                if (request.destroyed) abort();
            }
            if (this.isCopying) {
                this.isCopying = false;
            }
            callback(undefined, writeableStream);
        } else {
            callback(new Error('Path does not exist.'));
            return;
        }
    }

    override async _readDir(path: webdav.Path, ctx: webdav.ReadDirInfo, callback: webdav.ReturnCallback<string[] | webdav.Path[]>): Promise<void> {
        const user = ctx.context.user as any;
        const pathStr = path.toString();
        if (pathStr === '/') {
            callback(undefined, [this.myDriveDirName, this.sharedDirName, this.studyDirName]);
            return;
        } else {
            const pathArr = pathToArray(pathStr);
            const listed = (names: string[]) => {
                const paths = this.listedPaths.get(ctx.context);
                if (paths) {
                    for (const name of names) {
                        if (name && !name.includes('/')) paths.add(pathStr + '/' + name);
                    }
                }
                callback(undefined, names);
            };
            if (pathArr[0] === this.myDriveDirName) {
                listed(getDirectChildren(await this.ownDrives(user), pathArr));
                return;
            } else if (pathArr[0] === this.sharedDirName) {
                const owners = await this.sharedDrives(user, pathArr[1]);
                if (pathArr.length === 1) {
                    listed(owners.map(owner => owner.name));
                    return;
                }
                const relative = pathArr.slice(2);
                const children = owners.flatMap(owner => getDirectChildren(indexDrives(owner.nodes), relative));
                listed([...new Set(children)]);
                return;
            } else if (pathArr[0] === this.studyDirName) {
                const studies = await this.studyCore.getStudyPaths(user, pathArr[1]);
                if (pathArr.length === 1) {
                    listed(studies.map(el => el.name));
                    return;
                } else {
                    const study = studies[0];
                    if (!study) {
                        callback(new Error('Path not found.'));
                        return;
                    } else {
                        try {
                            const names = await this.dataCore.getStudyFileNames(user, study.id);
                            listed(names);
                            return;
                        } catch {
                            callback(new Error('Failed to get study files.'));
                            return;
                        }
                    }

                }
            } else {
                callback(new Error('Path not found.'));
                return;
            }
        }
    }

    private async transferNodes(user: IUserWithoutToken, pathFrom: webdav.Path, pathTo: webdav.Path) {
        const nodes = await this.ownDrives(user);
        const source = findDrive(nodes, pathToArray(pathFrom.toString()));
        const destination = pathToArray(pathTo.toString());
        const target = findDrive(nodes, destination.slice(0, -1));
        // DriveCore takes a parent ID, not a new name or an overwrite flag.
        if (!source || target?.type !== enumDriveNodeTypes.FOLDER || target.path.includes(source.id)
            || source.name !== pathTo.fileName() || findDrive(nodes, destination)) return undefined;
        return { source, target };
    }

    override async _copy(pathFrom: webdav.Path, pathTo: webdav.Path, ctx: webdav.CopyInfo, callback: webdav.ReturnCallback<boolean>): Promise<void> {
        const user = ctx.context.user as any;
        try {
            const nodes = await this.transferNodes(user, pathFrom, pathTo);
            if (!nodes) return callback(new Error('Failed to copy file.'));
            const { source, target } = nodes;
            await this.driveCore.copyDrive(user, source.id, target.id);
        } catch {
            callback(new Error('Failed to copy file.'));
            return;
        }
        callback(undefined, true);
    }

    override async _move(pathFrom: webdav.Path, pathTo: webdav.Path, ctx: webdav.MoveInfo, callback: webdav.ReturnCallback<boolean>): Promise<void> {
        const user = ctx.context.user as any;
        try {
            const nodes = await this.transferNodes(user, pathFrom, pathTo);
            if (!nodes) return callback(new Error('Failed to move file.'));
            const { source, target } = nodes;
            await this.driveCore.editDrive(user, source.id, undefined, undefined, undefined, target.id);
        } catch {
            callback(new Error('Failed to move file.'));
            return;
        }
        callback(undefined, true);
    }

}
// The DMPWebDAVAuthentication class implementing the above interface
interface HTTPAuthentication {
    askForAuthentication(): { [headerName: string]: string; };
    getUser(ctx: webdav.HTTPRequestContext, callback: (error: Error | null, user?: IUserWithoutToken) => void): void;
}

export class DMPWebDAVAuthentication implements HTTPAuthentication {
    realm: string;
    db: DBType;
    constructor(db: DBType, realm?: string) {
        this.realm = realm ?? 'realm';
        this.db = db;
    }

    askForAuthentication(): { 'WWW-Authenticate': string; } {
        return {
            'WWW-Authenticate': 'Basic realm="' + this.realm + '"'
        };
    }

    getUser(ctx: webdav.HTTPRequestContext, callback: (error: Error | null, user?: IUserWithoutToken) => void): void {
        try {

            const authHeader = ctx.request.headers['authorization'];

            if (authHeader) {
                if (authHeader.startsWith('Basic ')) {
                    const base64Credentials = authHeader.slice(6);

                    // Logic to retrieve the user from the database using username and password
                    // retrival the user according to the user_id
                    const credentials = Buffer.from(base64Credentials, 'base64').toString('ascii');
                    const [userId] = credentials.split(':'); // Split the credentials into userId and token


                    this.db.collections.users_collection.findOne(
                        { 'life.deletedTime': null, 'id': userId },
                        { projection: { password: 0, otpSecret: 0 } }
                    )
                        .then((user) => {
                            if (!user) {
                                callback(new Error('Invalid credentials'));
                                return;
                            }
                            callback(null, user as IUserWithoutToken); // Pass the user object to the callback
                        })
                        .catch(() => {
                            callback(new Error('Error retrieving user'));
                        });
                } else {
                    callback(new Error('Unsupported authentication method'));
                }
            } else {
                callback(new Error('No authentication provided'));
            }
            // get the user from the request
            // const user = ctx.user as any;
            // if (!user) {
            //     callback(new Error('Invalid credentials'));
            //     return;
            // } else {
            //     callback(null, user);
            //     return;
            // }
            // const token = ctx.headers.find('authorization') ?? '';
            // const decodedPayload = jwt.decode(token);
            // let pubkey: string;
            // if (decodedPayload !== null && !(typeof decodedPayload === 'string')) {
            //     pubkey = decodedPayload['publicKey'];
            // } else {
            //     callback(new Error('JWT verification failed.'));
            //     return;
            // }
            // // verify the JWT
            // jwt.verify(token, pubkey, function (error) {
            //     if (error) {
            //         callback(new Error('JWT verification failed.'));
            //     }
            // });
            // try {
            //     userRetrieval(this.db, pubkey).then((associatedUser) => {
            //         callback(null, associatedUser);
            //     }).catch(() => {
            //         callback(new Error('Invalid credentials'));
            //     });
            // } catch {
            //     callback(new Error('Invalid credentials'));
            // }
        } catch {
            callback(new Error('Invalid credentials'));
        }
    }
}

function pathToArray(path: string) {
    return path.split('/').filter(Boolean);
}

function indexDrives(drives: DrivePath[]) {
    return new Map(drives.map(node => [node.id, node]));
}

function findDrive(nodes: Map<string, DrivePath>, path: string[]) {
    for (const node of nodes.values()) {
        if (node.path.length === path.length && node.path.every((id, i) => nodes.get(id)?.name === path[i])) {
            return node;
        }
    }
    return undefined;
}

// A shared item can have ancestors outside the visible drive. Omit them only for browsing.
function* visiblePaths(nodes: Map<string, DrivePath>) {
    for (const node of nodes.values()) {
        if (!node.path) continue;
        yield node.path.map(id => nodes.get(id)?.name).filter(name => name !== undefined);
    }
}

function hasPath(nodes: Map<string, DrivePath>, path: string[]) {
    for (const names of visiblePaths(nodes)) {
        if (path.every((part, i) => part === names[i])) return true;
    }
    return false;
}

function getDirectChildren(nodes: Map<string, DrivePath>, path: string[]) {
    const children = new Set<string>();
    for (const names of visiblePaths(nodes)) {
        if (names.length > path.length && path.every((part, i) => part === names[i])) {
            children.add(names[path.length]);
        }
    }
    return [...children];
}

