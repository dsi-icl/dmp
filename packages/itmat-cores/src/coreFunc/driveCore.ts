import { DBType } from '../database/database';
import { enumUserTypes, enumFileTypes, enumFileCategories, IDrive, enumDriveNodeTypes, IFile, IDrivePermission, FileUpload, CoreError, enumCoreErrors, IUserWithoutToken, enumConfigType, defaultSettings, IUserConfig } from '@itmat-broker/itmat-types';
import { v4 as uuid } from 'uuid';
import { FileCore } from './fileCore';
import { UpdateFilter } from 'mongodb';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { makeGenericResponse } from '../utils';

const creationParentProjection = { _id: 0, id: 1, path: 1, managerId: 1, sharedUsers: 1, type: 1 };
const treeProjection = { _id: 0, id: 1, type: 1, children: 1, managerId: 1, path: 1, fileId: 1 };
const copyProjection = { ...treeProjection, parent: 1, name: 1, description: 1, metadata: 1 };

export type DrivePath = Pick<IDrive, 'id' | 'name' | 'path' | 'type' | 'fileId'>;

export class DriveCore {
    db: DBType;
    fileCore: FileCore;
    objectStore: ObjectStore;
    constructor(db: DBType, fileCore: FileCore, ObjectStore: ObjectStore) {
        this.db = db;
        this.fileCore = fileCore;
        this.objectStore = ObjectStore;
    }
    /**
     * Create a drive folder.
     *
     * @param requester - The requester.
     * @param folderName - The name of the folder.
     * @param parentId - The id of the parent. Null for default root node.
     * @param protected - Whether this folder is protected. Protected folder could not be deleted.
     * @param description - The description of the folder.
     *
     * @return IDrive
     */
    public async createDriveFolder(requester: IUserWithoutToken | undefined, folderName: string, parentId: string | null, restricted: boolean, description?: string) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        // check parent existence
        let parent;
        if (parentId) {
            parent = await this.db.collections.drives_collection.findOne({ 'id': parentId, 'life.deletedTime': null }, { projection: creationParentProjection });
        } else {
            // if parent is not specified, use default root node
            parent = await this.db.collections.drives_collection.findOne({ managerId: requester.id, parent: null }, { projection: creationParentProjection });
        }

        if (!parent || (parent.sharedUsers.filter(el => el.iid === requester.id && el.write === true).length === 0
            && parent.managerId !== requester.id)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'No permission to create folder.'
            );
        }

        if (parent.type !== enumDriveNodeTypes.FOLDER) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'Parent is not a folder.'
            );
        }

        // check duplicates, there should not be a same folder in this path
        if (await this.db.collections.drives_collection.findOne({
            'parent': parent.id, 'type': enumDriveNodeTypes.FOLDER, 'name': folderName, 'life.deletedTime': null
        }, { projection: { _id: 1 } })) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'Folder already exists.'
            );
        }

        const folderDriveId = uuid();
        const driveEntry: IDrive = {
            id: folderDriveId,
            path: parent?.path.concat(folderDriveId) ?? [],
            // we allow users to create drive under another user's drive; but the manager of the new drive is the managerId of the parent drive
            managerId: parent.managerId == requester.id ? requester.id : parent.managerId,
            restricted: restricted,
            name: folderName,
            description: description,
            fileId: null,
            type: enumDriveNodeTypes.FOLDER,
            parent: parent.id,
            children: [],
            sharedUsers: parent ? parent.sharedUsers : [],
            life: {
                createdTime: Date.now(),
                createdUser: requester.id,
                deletedTime: null,
                deletedUser: null
            },
            metadata: {}
        };

        await this.db.collections.drives_collection.insertOne(driveEntry);

        // update parent
        await this.db.collections.drives_collection.updateOne({ id: parent.id }, {
            $push: { children: driveEntry.id }
        });

        return driveEntry;
    }

    /**
     * Add/Upload a file to the user file repo.
     *
     * @param requester - The requester.
     * @param parentId - The id of the file Node. Null for default root node.
     * @param description - The description of the file.
     * @param fileType - The type of the file.
     * @param file - The file to upload.
     *
     * @return IDrive
     */
    public async createDriveFile(requester: IUserWithoutToken | undefined, parentId: string | null, description: string | undefined, fileType: enumFileTypes, file: FileUpload) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        // check parent existence
        let parent;
        if (parentId && parentId !== '') {
            parent = await this.db.collections.drives_collection.findOne({ 'id': parentId, 'life.deletedTime': null }, { projection: creationParentProjection });
            if (!parent) {
                throw new CoreError(
                    enumCoreErrors.NO_PERMISSION_ERROR,
                    enumCoreErrors.NO_PERMISSION_ERROR
                );
            }
        } else {
            parent = await this.db.collections.drives_collection.findOne({ managerId: requester.id, parent: null }, { projection: creationParentProjection });
            if (!parent) {
                throw new CoreError(
                    enumCoreErrors.NO_PERMISSION_ERROR,
                    enumCoreErrors.NO_PERMISSION_ERROR
                );
            }
        }

        if (parent.sharedUsers.filter(el => el.iid === requester && el.write === true).length === 0
            && parent.managerId !== requester.id) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        if (parent.type !== enumDriveNodeTypes.FOLDER) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'Parent is not a folder.'
            );
        }

        let fileEntry: IFile | null = null;
        if (file && fileType) {
            // check duplicates, there should not be a same folder in this path
            if (await this.db.collections.drives_collection.findOne({
                'parent': parentId, 'type': enumDriveNodeTypes.FILE, 'name': file.filename, 'life.deletedTime': null
            }, { projection: { _id: 1 } })) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_MALFORMED_INPUT,
                    'File already exists.'
                );
            }
            fileEntry = await this.fileCore.uploadFile(requester, null, requester.id, file, fileType, enumFileCategories.USER_DRIVE_FILE, description);
        } else {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'File or filetype not valid.'
            );
        }

        const fileDriveId = uuid();
        const driveEntry: IDrive = {
            id: fileDriveId,
            path: parent.path.concat(fileDriveId) ?? [],
            managerId: requester.id,
            restricted: false,
            name: file?.filename,
            description: description,
            fileId: fileEntry.id,
            type: enumDriveNodeTypes.FILE,
            parent: parent.id,
            children: [],
            sharedUsers: parent.sharedUsers,
            life: {
                createdTime: Date.now(),
                createdUser: requester.id,
                deletedTime: null,
                deletedUser: null
            },
            metadata: {
                fileSize: fileEntry.fileSize
            }
        };
        await this.db.collections.drives_collection.insertOne(driveEntry);

        // update parent
        await this.db.collections.drives_collection.updateOne({ id: parent.id }, {
            $push: { children: driveEntry.id }
        });

        return driveEntry;
    }

    /**
     * Create a drive recursively. This is used for creating a folder with subfolders and files.
     *
     * @param requester - The requester.
     * @param parentId - The id of the parent node.
     * @param files - The files to upload.
     * @param paths - The paths of the files.
     * @returns
     */
    public async createRecursiveDrives(requester: IUserWithoutToken | undefined, parentId: string, files: FileUpload[], paths: string[][]) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        // check parent existence
        let parent;
        if (parentId && parentId !== '') {
            parent = await this.db.collections.drives_collection.findOne({ 'id': parentId, 'life.deletedTime': null }, { projection: { type: 1 } });
            if (!parent) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                    'Parent node does not exist.'
                );
            }
        } else {
            parent = await this.db.collections.drives_collection.findOne({ managerId: requester.id, parent: null }, { projection: { type: 1 } });
            if (!parent) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_MALFORMED_INPUT,
                    'Default root node not found.'
                );
            }
        }
        if (parent.type !== enumDriveNodeTypes.FOLDER) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'Parent is not a folder.'
            );
        }

        const createdDrives: IDrive[] = [];
        for (let i = 0; i < paths.length; i++) {
            if (i < files.length) {
                // upload files
                let currentParent = parentId;
                for (let j = 0; j < paths[i].length - 1; j++) {
                    const existing = await this.db.collections.drives_collection.findOne({ 'parent': currentParent, 'name': paths[i][j], 'life.deletedTime': null });
                    if (!existing) {
                        const res = await this.createDriveFolder(requester, paths[i][j], currentParent, false, undefined);
                        currentParent = res.id;
                        createdDrives.push(res);
                    } else {
                        currentParent = existing.id;
                        createdDrives.push(existing);
                    }
                }
                const existing = await this.db.collections.drives_collection.findOne({ 'parent': currentParent, 'name': files[i].filename, 'life.deletedTime': null }, { projection: { _id: 1 } });
                if (!existing) {
                    let fileType = enumFileTypes.UNKNOWN;
                    if (Object.keys(enumFileTypes).includes((files[i]?.filename?.split('.').pop() || '').toUpperCase())) {
                        fileType = enumFileTypes[(files[i].filename.split('.').pop() || '').toUpperCase() as keyof typeof enumFileTypes];
                    }
                    const res = await this.createDriveFile(requester, currentParent, undefined, fileType, files[i]);
                    createdDrives.push(res);
                }
            } else {
                // upload empty folders
                let currentParent = parentId;
                for (let j = 0; j < paths[i].length; j++) {
                    const existing = await this.db.collections.drives_collection.findOne({ 'parent': currentParent, 'name': paths[i][j], 'life.deletedTime': null });
                    if (!existing) {
                        const res = await this.createDriveFolder(requester, paths[i][j], currentParent, false, undefined);
                        currentParent = res.id;
                        createdDrives.push(res);
                    } else {
                        currentParent = existing.id;
                        createdDrives.push(existing);
                    }
                }
            }
        }
        return createdDrives;
    }

    /**
     * Get the drive of a user, including own drives and shared drives.
     *
     * @param requester - The requester.
     * @param rootId - The id of the root drive if specified.
     * @param scope - WebDAV browses owned and shared nodes separately.
     *
     * @return Record<string, IDrive[] - An object where key is the user Id and value is the list of drive nodes.
     */
    public async getDrives(requester: IUserWithoutToken | undefined, rootId?: string, scope: 'own' | 'shared' | 'all' = 'all') {
        return this.readDrives(requester, rootId, scope, false);
    }

    public async getDrivePaths(requester: IUserWithoutToken, scope: 'own' | 'shared'): Promise<Record<string, DrivePath[]>> {
        return this.readDrives(requester, undefined, scope, true);
    }

    private async readDrives(requester: IUserWithoutToken | undefined, rootId: string | undefined, scope: 'own' | 'shared' | 'all', pathsOnly: boolean) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        let rootDrive: IDrive | null = null;
        if (rootId) {
            rootDrive = await this.db.collections.drives_collection.findOne({ 'id': rootId, 'life.deletedTime': null });
            if (!rootDrive) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                    'Root drive does not exist.'
                );
            }
        }
        if (requester.type !== enumUserTypes.ADMIN && (rootDrive && rootDrive.managerId !== requester.id)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'No permission to get drives.'
            );
        }

        const own = { managerId: requester.id };
        const shared = { 'sharedUsers.iid': requester.id };
        const visibility = scope === 'own' ? own : scope === 'shared'
            ? { ...shared, managerId: { $ne: requester.id } }
            : { $or: [own, shared] };
        const availableDrives = this.db.collections.drives_collection.aggregate<IDrive>([{ $match: {
            'life.deletedTime': null,
            'id': rootId ? new RegExp(`^${rootId}$`) : new RegExp('^.*$'),
            ...visibility
        } }]);
        if (pathsOnly) {
            // Grouping and synthetic roots also need managerId and parent.
            availableDrives.project({ _id: 0, id: 1, managerId: 1, parent: 1, path: 1, name: 1, type: 1, fileId: 1 });
        } else if (requester.type !== enumUserTypes.ADMIN && scope !== 'own') {
            const requesterId = { $literal: requester.id };
            availableDrives.addStage({ $set: {
                sharedUsers: { $cond: [
                    { $eq: ['$managerId', requesterId] },
                    '$sharedUsers',
                    { $filter: { input: '$sharedUsers', cond: { $eq: ['$$this.iid', requesterId] } } }
                ] }
            } });
        }
        // Group cursor results here: one owner's nodes can exceed MongoDB's single-document limit.
        const resultObject: Record<string, IDrive[]> = Object.create(null);
        for await (const drive of availableDrives) {
            (resultObject[drive.managerId] ??= []).push(drive);
        }
        for (const [managerId, drives] of Object.entries(resultObject)) {
            if (!drives.some(el => el.parent === null)) {
                const rootDrive: IDrive = {
                    id: `shared_by_${managerId}`,
                    managerId,
                    restricted: false,
                    path: [`shared_by_${managerId}`],
                    name: 'Shared',
                    fileId: null,
                    type: enumDriveNodeTypes.FOLDER,
                    parent: null,
                    children: [],
                    sharedUsers: [{
                        iid: requester.id,
                        read: true,
                        write: false,
                        delete: false
                    }],
                    life: {
                        createdTime: Date.now(),
                        createdUser: managerId,
                        deletedTime: null,
                        deletedUser: null
                    },
                    metadata: {
                    }
                };
                const existingIds = new Set(drives.map(el => el.id));
                for (const drive of drives) {
                    if (!drive.parent || !existingIds.has(drive.parent)) {
                        drive.parent = rootDrive.id;
                        rootDrive.children.push(drive.id);
                    }
                }
                drives.push(rootDrive);
            }
        }
        return resultObject;
    }

    /**
     * Edit a drive node. Note this could be used for moving a drive node to another parent.
     *
     * @param requester - The requester.
     * @param driveId - The id of the driver.
     * @param managerId - The id of the manager.
     * @param name - The name of the drive.
     * @param description - The description of the drive.
     * @param parentId - The id of the parent node.
     * @param children - The ids of the childeren.
     * @param sharedUsers - Shared users.
     * @param sharedGroups - Shared user groups.
     *
     * @return driveIds - The list of drive ids influenced.
     */
    public async editDrive(requester: IUserWithoutToken | undefined, driveId: string, managerId?: string, name?: string, description?: string, parentId?: string, children?: string[], sharedUsers?: IDrivePermission[]) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const drive = await this.db.collections.drives_collection.findOne({ 'id': driveId, 'life.deletedTime': null });
        if (!drive) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        if (requester.type !== enumUserTypes.ADMIN && drive.managerId !== requester.id) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const setObj: UpdateFilter<IDrive> = {};

        if (managerId) {
            const manager = await this.db.collections.users_collection.findOne({ 'id': managerId, 'life.deletedTime': null });
            if (!manager) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_MALFORMED_INPUT,
                    'Manager does not exist.'
                );
            }
            setObj['managerId'] = manager;
        }

        if (name) {
            if (await this.db.collections.drives_collection.findOne({
                'parent': drive.parent, 'name': name, 'life.deletedTime': null
            }, { projection: { _id: 1 } })) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_MALFORMED_INPUT,
                    'Name already exists.'
                );
            }
            setObj['name'] = name;
        }

        if (description) {
            setObj['description'] = description;
        }

        let parentNode: IDrive | null = null;
        if (parentId) {
            parentNode = await this.db.collections.drives_collection.findOne({ 'id': parentId, 'life.deletedTime': null }, { projection: { id: 1, path: 1 } });
            if (!parentNode) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                    'Parent does not exist.'
                );
            }
            setObj['parent'] = parentId;
        }

        if (children) {
            const ids = [...new Set(children)];
            if (ids.length && await this.db.collections.drives_collection.countDocuments({ 'id': { $in: ids }, 'life.deletedTime': null }) !== ids.length) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                    'Children do not exist.'
                );
            }
            setObj['childeren'] = children;
        }

        if (sharedUsers) {
            const ids = [...new Set(sharedUsers.map(user => user.iid))];
            if (ids.length && await this.db.collections.users_collection.countDocuments({ 'id': { $in: ids }, 'life.deletedTime': null }) !== ids.length) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                    'Shared users do not exist.'
                );
            }
            setObj['sharedUsers'] = sharedUsers;
        }

        if (Object.keys(setObj).length === 0) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'You have to edit at lease one property.'
            );
        }

        // TODO:check sharedUsers and sharedGroups are legal
        const updated = await this.db.collections.drives_collection.findOneAndUpdate({ id: driveId }, {
            $set: setObj
        }, {
            returnDocument: 'after'
        });

        const drives = sharedUsers || managerId ? await this.getDriveTree(drive) : [drive];
        const driveIds = drives.map(node => node.id);
        if (sharedUsers || managerId) {
            const changes: Partial<IDrive> = {};
            if (sharedUsers) changes.sharedUsers = sharedUsers;
            if (managerId) changes.managerId = managerId;
            await this.db.collections.drives_collection.updateMany({ id: { $in: driveIds } }, { $set: changes });
        }

        if (parentNode) {
            await this.db.collections.drives_collection.updateOne({ id: parentNode.id }, { $push: { children: driveId } });
            await this.db.collections.drives_collection.bulkWrite(drives.map(node => {
                const start = node.path.indexOf(driveId);
                const path = parentNode.path.concat(start < 0 ? [] : node.path.slice(start));
                return { updateOne: { filter: { id: node.id }, update: { $set: { path } } } };
            }));
        }

        if (!updated) {
            throw new CoreError(
                enumCoreErrors.DATABASE_ERROR,
                enumCoreErrors.DATABASE_ERROR
            );
        }
        return {
            driveIds: driveIds,
            drive: updated
        };
    }

    /**
     * Copy a drive to another parent.
     *
     * @param requester
     * @param driveId
     * @param targetParentId
     * @returns
     */
    public async copyDrive(requester: IUserWithoutToken | undefined, driveId: string, targetParentId: string) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const driveToCopy = await this.db.collections.drives_collection.findOne({ 'id': driveId, 'life.deletedTime': null });
        if (!driveToCopy || driveToCopy.parent === null || (driveToCopy.managerId !== requester.id && driveToCopy.sharedUsers.filter(el => el.iid === requester.id && el.read === true).length === 0)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }
        const targetParentDrive = await this.db.collections.drives_collection.findOne({ 'id': targetParentId, 'life.deletedTime': null }, { projection: creationParentProjection });
        if (!targetParentDrive || (targetParentDrive.managerId !== requester.id && targetParentDrive.sharedUsers.filter(el => el.iid === requester.id && el.write === true).length === 0)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        // get the drive config for the bucket name
        const userConfig = (await this.db.collections.configs_collection.findOne({ type: enumConfigType.USERCONFIG, key: requester.id }))?.properties ?? defaultSettings.userConfig;

        // update children drive parameters
        const drives = await this.getDriveTree(driveToCopy, copyProjection);

        // check the size of the files does not exceed the limit
        const aggregationResult = await this.db.collections.files_collection.aggregate([
            {
                $match: { 'userId': requester.id, 'life.deletedTime': null }
            },
            {
                $group: { _id: '$userId', totalSize: { $sum: '$fileSize' } }
            }
        ]).toArray();
        const totalSize: number = (aggregationResult.length > 0) ? aggregationResult[0]['totalSize'] : 0;
        const userRepoRemainingSpace = (userConfig as IUserConfig).defaultMaximumFileRepoSize - totalSize;
        const defaultFileBucketId = (userConfig as IUserConfig).defaultFileBucketId;

        const fileIds = drives
            .filter(el => (el.type === enumDriveNodeTypes.FILE && el.fileId !== null))
            .map(el => el.fileId)
            .filter((id): id is string => id !== null);  // Filter out null values

        const files = await this.db.collections.files_collection.find({ id: { $in: fileIds } }, {
            projection: { _id: 0, id: 1, fileSize: 1, uri: 1 }
        }).toArray();
        const filesById = new Map(files.map(file => [file.id, file]));

        const totalFilesSize = files.reduce((acc, el) => acc + el.fileSize, 0);
        if (totalFilesSize > userRepoRemainingSpace) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                'User repo size exceeded.'
            );
        }

        // List to hold the new drives for database insertion
        const newDrivesForDatabase: IDrive[] = [];

        const idMap: { [oldId: string]: string } = {};
        for (const drive of drives) {
            idMap[drive.id] = uuid();
        }

        for (const drive of drives) {
            if (!drive.parent) {
                continue;
            }
            const newId = idMap[drive.id];
            const newPath = targetParentDrive.path.concat(drive.path.slice(drive.path.indexOf(driveId)).map(el => idMap[el]));
            const newChildren = drive.children.map(childId => idMap[childId]);

            let newFileUri: string | null = null;
            if (drive.fileId !== null) {
                newFileUri = uuid();
                const file = filesById.get(drive.fileId);
                if (!file) {
                    continue;
                }
                await this.objectStore.copyObject(defaultFileBucketId, file.uri, defaultFileBucketId, newFileUri);
            }

            const newNode: IDrive = {
                id: newId,
                managerId: requester.id,
                path: newPath,
                restricted: false,
                name: drive.name,
                description: drive.description,
                fileId: newFileUri,
                type: drive.type,
                parent: idMap[drive.parent] ?? targetParentDrive.id,
                children: newChildren,
                sharedUsers: [],
                life: {
                    createdTime: Date.now(),
                    createdUser: requester.id,
                    deletedTime: null,
                    deletedUser: null
                },
                metadata: drive.metadata
            };

            newDrivesForDatabase.push(newNode);
        }

        await this.db.collections.drives_collection.insertMany(newDrivesForDatabase);

        return makeGenericResponse(driveId, true, undefined, 'Drive copied successfully.');
    }
    /**
     * Delete a file node.
     *
     * @param requester - The id of the requester.
     * @param userId - The id of the user.
     * @param driveNodeId - The id of the file node.
     *
     * @return IDrive - The deleted drive.
     */
    public async deleteDrive(requester: IUserWithoutToken | undefined, driveId: string): Promise<IDrive> {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const drive = await this.db.collections.drives_collection.findOne({ 'id': driveId, 'life.deletedTime': null });
        if (!drive) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Drive does not exist.'
            );
        }
        if (drive.restricted || drive.parent === null) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'You can not delete this drive.'
            );
        }

        const driveIds: string[] = [];
        const driveFileIds: string[] = [];
        await this.recursiveFindDrives(drive, driveFileIds, driveIds);
        // delete metadata in drive collection
        await this.db.collections.drives_collection.updateMany({ id: { $in: driveIds } }, {
            $set: {
                'life.deletedTime': Date.now(),
                'life.deletedUser': requester.id
            }
        });
        // delete metadata in file collection
        await this.db.collections.files_collection.updateMany({ id: { $in: driveFileIds } }, {
            $set: {
                'life.deletedTime': Date.now(),
                'life.deletedUser': requester.id
            }
        });
        await this.db.collections?.files_collection.updateMany({ id: drive.parent ?? '' }, {
            $pull: {
                children: drive.id
            }
        });
        return drive;
    }

    private async getDriveTree(root: IDrive, projection = treeProjection) {
        const nodes = new Map([[root.id, root]]);
        let level = [root];
        while (level.length) {
            const ids = level.flatMap(node => node.type === enumDriveNodeTypes.FOLDER ? node.children : [])
                .filter(id => !nodes.has(id));
            if (!ids.length) break;
            level = await this.db.collections.drives_collection.find(
                { 'id': { $in: ids }, 'life.deletedTime': null }, { projection }
            ).toArray();
            for (const node of level) nodes.set(node.id, node);
        }

        // MongoDB does not guarantee $in order. Return the original depth-first child order.
        const drives: IDrive[] = [];
        const pending = [root.id];
        for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
            const node = nodes.get(id);
            if (!node) continue;
            nodes.delete(id);
            drives.push(node);
            if (node.type === enumDriveNodeTypes.FOLDER) {
                for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
            }
        }
        return drives;
    }

    public async recursiveFindDrives(root: IDrive, driveFileIds: string[], driveIds: string[]) {
        if (!root) return;
        for (const node of await this.getDriveTree(root)) {
            driveIds.push(node.id);
            if (node.type === enumDriveNodeTypes.FILE && node.fileId) driveFileIds.push(node.fileId);
        }
    }

    /**
     * Share a drive to a user via email. Only the manager of the drive can share the drive.
     *
     * @param requester - The requester.
     * @param userEmails - The emails of the users.
     * @param driveId - The id of the drive.
     * @param permissions - The permission object.
     */
    public async shareDriveToUserViaEmail(requester: IUserWithoutToken | undefined, userEmails: string[], driveId: string, permissions: { read: boolean, write: boolean, delete: boolean }) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        const drive = await this.db.collections.drives_collection.findOne(
            { 'id': driveId, 'life.deletedTime': null, 'managerId': requester.id }, { projection: treeProjection }
        );
        if (!drive) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'You do not have permission to share this drive.'
            );
        }

        const drives = await this.getDriveTree(drive);
        const isAdmin = requester.type === enumUserTypes.ADMIN;
        if (!isAdmin && drives.some(node => node.managerId !== requester.id)) {
            throw new CoreError(enumCoreErrors.NO_PERMISSION_ERROR, enumCoreErrors.NO_PERMISSION_ERROR);
        }

        const users = await this.db.collections.users_collection.find({
            'email': { $in: userEmails }, 'life.deletedTime': null
        }, { projection: { _id: 0, email: 1, id: 1 } }).toArray();
        const idsByEmail = new Map(users.map(user => [user.email, user.id]));
        const sharedUsers: IDrivePermission[] = [];
        for (const email of userEmails) {
            const iid = idsByEmail.get(email);
            if (iid !== undefined) sharedUsers.push({ ...permissions, iid });
        }

        const driveIds = drives.map(node => node.id);
        await this.db.collections.drives_collection.updateMany({
            'id': { $in: driveIds },
            'life.deletedTime': null,
            ...(!isAdmin && { managerId: requester.id })
        }, { $set: { sharedUsers } });
        return driveIds;
    }
}

