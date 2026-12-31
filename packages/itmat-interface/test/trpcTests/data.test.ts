/**
 * @with Minio
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck
import { MongoMemoryServer } from 'mongodb-memory-server';
import { db } from '../../src/database/database';
import { Express } from 'express';
import { objStore } from '../../src/objStore/objStore';
import request from 'supertest';
import { connectAdmin, connectUser, connectAgent } from './_loginHelper';
import { Router } from '../../src/server/router';
import { MongoClient } from 'mongodb';
import { setupDatabase } from '@itmat-broker/itmat-setup';
import config from '../../config/config.sample.json';
import { v4 as uuid } from 'uuid';
import { enumUserTypes, enumStudyRoles, enumDataTypes, enumASTNodeTypes, enumConditionOps, enumConfigType, enumCoreErrors } from '@itmat-broker/itmat-types';
import { encodeQueryParams } from './helper';
import { readFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import { createHash } from 'node:crypto';
import path from 'path';
import { getRequiredMinioPort } from './types';

if (global.hasMinio) {
    let app: Express;
    let mongodb: MongoMemoryServer;
    let admin: request.SuperTest<request.Test>;
    let user: request.SuperTest<request.Test>;
    let authorisedUser: request.SuperTest<request.Test>;
    let mongoConnection: MongoClient;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    let mongoClient: Db;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    let adminProfile;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    let userProfile;
    let authorisedUserProfile;
    let study;
    let fullPermissionRole: IRole;

    afterAll(async () => {
        await db.closeConnection();
        await mongoConnection?.close();
        await mongodb.stop();

        /* claer all mocks */
        jest.clearAllMocks();
    });

    beforeAll(async () => { // eslint-disable-line no-undef
        /* Creating a in-memory MongoDB instance for testing */
        const dbName = uuid();
        mongodb = await MongoMemoryServer.create({ instance: { dbName } });
        const connectionString = mongodb.getUri();
        await setupDatabase(connectionString, dbName);
        /* Wiring up the backend server */
        config.objectStore.port = getRequiredMinioPort();
        config.database.mongo_url = connectionString;
        config.database.database = dbName;
        await db.connect(config.database, MongoClient);
        await objStore.connect(config.objectStore);
        const router = new Router(config);
        await router.init();
        /* Connect mongo client (for test setup later / retrieve info later) */
        mongoConnection = await MongoClient.connect(connectionString);
        mongoClient = mongoConnection.db(dbName);

        /* Connecting clients for testing later */
        app = router.getApp();
        admin = request.agent(app);
        user = request.agent(app);
        await connectAdmin(admin);
        await connectUser(user);

        // add the root node for each user
        const users = await db.collections.users_collection.find({}).toArray();
        adminProfile = users.filter(el => el.type === enumUserTypes.ADMIN)[0];
        userProfile = users.filter(el => el.type === enumUserTypes.STANDARD)[0];

        const username = uuid();
        authorisedUserProfile = {
            username,
            type: enumUserTypes.STANDARD,
            firstname: `${username}_firstname`,
            lastname: `${username}_lastname`,
            password: '$2b$04$j0aSK.Dyq7Q9N.r6d0uIaOGrOe7sI4rGUn0JNcaXcPCv.49Otjwpi',
            otpSecret: 'H6BNKKO27DPLCATGEJAZNWQV4LWOTMRA',
            email: `${username}@example.com`,
            description: 'I am a new user.',
            emailNotificationsActivated: true,
            organisation: 'organisation_system',
            id: `new_user_id_${username}`,
            emailNotificationsStatus: { expiringNotification: false },
            resetPasswordRequests: [],
            expiredAt: 1991134065000,
            life: {
                createdTime: 1591134065000,
                createdUser: 'admin',
                deletedTime: null,
                deletedUser: null
            },
            metadata: {}
        };
        await mongoClient.collection<IUser>(config.database.collections.users_collection).insertOne(authorisedUserProfile);
        authorisedUser = request.agent(app);
        await connectAgent(authorisedUser, username, 'admin', authorisedUserProfile.otpSecret);
    });

    beforeEach(async () => {
        study = {
            id: uuid(),
            name: 'Test Study',
            currentDataVersion: -1, // index; dataVersions[currentDataVersion] gives current version; // -1 if no data
            dataVersions: [],
            description: null,
            profile: null,
            webLayout: [],
            life: {
                createdTime: 0,
                createdUser: enumUserTypes.SYSTEM,
                deletedTime: null,
                deletedUser: null
            },
            metadata: {}
        };
        await db.collections.configs_collection.insertOne({
            id: uuid(),
            type: enumConfigType.STUDYCONFIG,
            key: study.id,
            properties: {
                id: uuid(),
                life: {
                    createdTime: 1648060684215,
                    createdUser: '8a51bda7-64b8-46af-b087-43caad743a81',
                    deletedTime: null,
                    deletedUser: null
                },
                metadata: {

                },
                defaultStudyProfile: null,
                defaultMaximumFileSize: 8589934592,
                defaultMaximumProfileSize: 10485760,
                defaultRepresentationForMissingValue: '99999',
                defaultFileColumns: [
                    {
                        title: 'Participant ID',
                        type: 'string'
                    },
                    {
                        title: 'Device ID',
                        type: 'string'
                    },
                    {
                        title: 'Device Type',
                        type: 'string'
                    },
                    {
                        title: 'Start Date',
                        type: 'UNIX timestamps'
                    },
                    {
                        title: 'End Date',
                        type: 'UNIX timestamps'
                    }
                ],
                defaultFileColumnsPropertyColor: 'orange',
                defaultFileDirectoryStructure: {
                    pathLabels: [
                        'SubjectId',
                        'VisitId'
                    ],
                    description: null
                },
                defaultVersioningKeys: ['fieldId', 'properties.SubjectId', 'properties.VisitId']
            }
        });
        await db.collections.studies_collection.insertOne(study);
        fullPermissionRole = {
            id: 'full_permission_role_id',
            studyId: study.id,
            name: 'Full Permissison Role',
            description: '',
            // data permissions for studyId
            dataPermissions: [{
                fields: ['^1.*$'],
                dataProperties: {
                },
                permission: parseInt('111', 2),
                includeUnVersioned: true
            }],
            studyRole: enumStudyRoles.STUDY_MANAGER,
            users: [authorisedUserProfile.id],
            groups: [],
            life: {
                createdTime: 0,
                createdUser: 'admin',
                deletedTime: null,
                deletedUser: null
            },
            metadata: {}
        };
        await db.collections.roles_collection.insertOne(fullPermissionRole);
    });

    afterEach(async () => {
        await db.collections.studies_collection.deleteMany({});
        await db.collections.field_dictionary_collection.deleteMany({});
        await db.collections.data_collection.deleteMany({});
        await db.collections.roles_collection.deleteMany({});
        await db.collections.files_collection.deleteMany({});
        await db.collections.cache_collection.deleteMany({});
        await db.collections.configs_collection.deleteMany({});
    });

    describe('tRPC data APIs', () => {
        test('Create a field', async () => {
            const response = await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    verifier: [[{
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALGREATERTHAN,
                        value: 10,
                        parameters: {}
                    }, {
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALLESSTHAN,
                        value: 50,
                        parameters: {}
                    }]],
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            expect(response.status).toBe(200);
            expect(response.body.result.data.fieldId).toBe('1');
            const field = await db.collections.field_dictionary_collection.findOne({ 'studyId': study.id, 'fieldId': '1', 'life.deletedTime': null });
            expect(field).toBeDefined();
            expect(field?.fieldId).toBe('1');
        });
        test('Create a field (study does not exist)', async () => {
            const response = await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: 'random',
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
            const field = await db.collections.field_dictionary_collection.findOne({ 'studyId': study.id, 'fieldId': '1', 'life.deletedTime': null });
            expect(field).toBe(null);
        });
        test('Create a field (no permission)', async () => {
            const response = await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '2',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('No permission to create this field.');
            const field = await db.collections.field_dictionary_collection.findOne({ 'studyId': study.id, 'fieldId': '1', 'life.deletedTime': null });
            expect(field).toBe(null);
        });
        test('Create a field (multiple times)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const response = await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            expect(response.status).toBe(200);
            const field = await db.collections.field_dictionary_collection.find({ 'studyId': study.id, 'fieldId': '1', 'life.deletedTime': null }).toArray();
            expect(field).toHaveLength(2);
        });
        test('Create a field (undefined categorical options for categorical field)', async () => {
            const response = await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.CATEGORICAL
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('1-Test Field 1: possible values can\'t be empty if data type is categorical.');
            const field = await db.collections.field_dictionary_collection.find({ 'studyId': study.id, 'fieldId': '1', 'life.deletedTime': null }).toArray();
            expect(field).toHaveLength(0);
        });
        test('Create a field (unauthorised user)', async () => {
            const response = await user.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.CATEGORICAL
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Create a field (authorised user but no data permission)', async () => {
            const response = await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '2',
                    description: '',
                    dataType: enumDataTypes.CATEGORICAL
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('No permission to create this field.');
        });
        test('Get fields (unversioned)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const paramteres = {
                studyId: study.id,
                versionId: null
            };
            const response = await authorisedUser.get('/trpc/data.getStudyFields?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data).toHaveLength(1);
            expect(response.body.result.data[0].fieldId).toBe('1');
        });
        test('Get fields (unauthorised user)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const paramteres = {
                studyId: study.id,
                versionId: null
            };
            const response = await user.get('/trpc/data.getStudyFields?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Get fields (authorised user on unauthorised fields)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await db.collections.field_dictionary_collection.insertOne({
                studyId: study.id,
                fieldId: '2',
                fieldName: 'Test Field 2',
                description: '',
                dataType: enumDataTypes.INTEGER,
                life: {
                    createdTime: 0,
                    createdUser: enumUserTypes.SYSTEM,
                    deletedTime: null,
                    deletedUser: null
                },
                metadata: {}
            });
            const paramteres = {
                studyId: study.id,
                versionId: null
            };
            const response = await authorisedUser.get('/trpc/data.getStudyFields?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data).toHaveLength(1);
            expect(response.body.result.data[0].fieldId).toBe('1');
        });
        test('Get fields (versioned)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await db.collections.roles_collection.updateMany({}, {
                $set: {
                    studyRole: enumStudyRoles.STUDY_MANAGER
                }
            });
            await authorisedUser.post('/trpc/study.createDataVersion')
                .send({
                    studyId: study.id,
                    dataVersion: '1.0',
                    tag: '1.0'
                });
            const paramteres = {
                studyId: study.id
            };
            const response = await authorisedUser.get('/trpc/data.getStudyFields?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data).toHaveLength(1);
            expect(response.body.result.data[0].fieldId).toBe('1');
        });
        test('Delete a field', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const response = await authorisedUser.post('/trpc/data.deleteStudyField')
                .send({
                    studyId: study.id,
                    fieldId: '1'
                });
            expect(response.status).toBe(200);
            expect(response.body.result.data.id).toBe('1');
            const field = await db.collections.field_dictionary_collection.find({ studyId: study.id, fieldId: '1' }).toArray();
            expect(field).toHaveLength(2);
            const paramteres = {
                studyId: study.id,
                versionId: null
            };
            const response2 = await authorisedUser.get('/trpc/data.getStudyFields?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response2.body.result.data).toHaveLength(0);
        });
        test('Delete a field (unauthorised user)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const response = await user.post('/trpc/data.deleteStudyField')
                .send({
                    studyId: study.id,
                    fieldId: '1'
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Delete a field (authorised user but unauthorised field)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await db.collections.field_dictionary_collection.insertOne({
                studyId: study.id,
                fieldId: '2',
                fieldName: 'Test Field 2',
                description: '',
                dataType: enumDataTypes.INTEGER,
                life: {
                    createdTime: 0,
                    createdUser: enumUserTypes.SYSTEM,
                    deletedTime: null,
                    deletedUser: null
                },
                metadata: {}
            });
            const response = await authorisedUser.post('/trpc/data.deleteStudyField')
                .send({
                    studyId: study.id,
                    fieldId: '2'
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('No permission to delete this field.');
        });
        test('Delete a field (study does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const response = await authorisedUser.post('/trpc/data.deleteStudyField')
                .send({
                    studyId: 'random',
                    fieldId: '1'
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
            const fields = await db.collections.field_dictionary_collection.find({ fieldId: '1' }).toArray();
            expect(fields).toHaveLength(1);
        });
        test('Delete a field (field does not exist)', async () => {
            const response = await authorisedUser.post('/trpc/data.deleteStudyField')
                .send({
                    studyId: study.id,
                    fieldId: '1'
                });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('Field does not exist.');
            const fields = await db.collections.field_dictionary_collection.find({ fieldId: '1' }).toArray();
            expect(fields).toHaveLength(0);
        });
        test('Upload a data clip (integer)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '10'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
            expect(data[0].fieldId).toBe('1');
        });
        test('Upload a data clip (decimal)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.DECIMAL
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1.1'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
            expect(data[0].fieldId).toBe('1');
        });
        test('Upload a data clip (boolean)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.BOOLEAN
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: 'true'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
            expect(data[0].fieldId).toBe('1');
        });
        test('Upload a data clip (date)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.DATETIME
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '2023-12-06T17:28:32.397Z'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
            expect(data[0].fieldId).toBe('1');
        });
        test('Upload a data clip (categorical)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.CATEGORICAL,
                    categoricalOptions: [
                        { code: '1', description: '1' },
                        { code: '2', description: '2' }
                    ]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
            expect(data[0].fieldId).toBe('1');
        });
        test('Upload a data clip (study does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: 'random',
                    data: [{
                        fieldId: '1',
                        value: '10'
                    }]
                });
            expect(respone.status).toBe(400);
            expect(respone.body.error.message).toBe('Study does not exist.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (unauthorised user)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const respone = await user.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '2',
                        value: '10'
                    }]
                });
            expect(respone.status).toBe(400);
            expect(respone.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Upload a data clip (authorised user with unauthorised field)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await db.collections.field_dictionary_collection.insertOne({
                studyId: study.id,
                fieldId: '2',
                fieldName: 'Test Field 2',
                description: '',
                dataType: enumDataTypes.INTEGER,
                life: {
                    createdTime: 0,
                    createdUser: enumUserTypes.SYSTEM,
                    deletedTime: null,
                    deletedUser: null
                },
                metadata: {}
            });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '2',
                        value: '10'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].description).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Upload a data clip (field does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '11',
                        value: '10'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 11: Field not found');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (value is invalid as integer)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: 'random'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1: Cannot parse as integer.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (value is invalid as decimal)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.DECIMAL
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: 'random'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1: Cannot parse as decimal.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (value is invalid as boolean)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.BOOLEAN
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: 'random'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1: Cannot parse as boolean.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (value is invalid as date)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.DATETIME
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: 'random'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1: Cannot parse as date. Value for date type must be in ISO format.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (value is invalid as categorical)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.CATEGORICAL,
                    categoricalOptions: [
                        { code: '1', description: '1' },
                        { code: '2', description: '2' }
                    ]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: 'random'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1: Cannot parse as categorical, value not in value list.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload successive values for the same field and properties in one batch', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({ studyId: study.id, fieldName: 'Test Field 1', fieldId: '1', dataType: enumDataTypes.INTEGER });
            const data = Array.from({ length: 10 }, (_, i) => ({ fieldId: '1', value: String(i), properties: { SubjectId: 'S1' } }));
            const response = await authorisedUser.post('/trpc/data.uploadStudyData').send({ studyId: study.id, data });
            expect(response.status).toBe(200);
            const rows = await db.collections.data_collection.find({ studyId: study.id }).sort({ 'life.createdTime': 1 }).toArray();
            expect(rows.map(row => row.value)).toEqual(data.map(clip => Number(clip.value)));
        });
        test('Upload a data clip (duplicate data clips)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1'
                    }]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(2);
            expect(data[0].fieldId).toBe(data[1].fieldId);
        });
        test('Upload a data clip (pass the verifier)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    verifier: [[{
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALGREATERTHAN,
                        value: 10,
                        parameters: {}
                    }, {
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALLESSTHAN,
                        value: 50,
                        parameters: {}
                    }]]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '25'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
        });
        test('Upload a data clip (failed the verifier)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    verifier: [[{
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALGREATERTHAN,
                        value: 10,
                        parameters: {}
                    }, {
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALLESSTHAN,
                        value: 50,
                        parameters: {}
                    }]]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '5'
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1 value 5: Failed to pass the verifier.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        test('Upload a data clip (pass the property verifier)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    verifier: [[{
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALGREATERTHAN,
                        value: 10,
                        parameters: {}
                    }, {
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALLESSTHAN,
                        value: 50,
                        parameters: {}
                    }]],
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '25',
                        properties: {
                            SubjectId: 'I7'
                        }
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(1);
        });
        test('Upload a data clip (failed the property verifier, required not satisfy)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    verifier: [[{
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALGREATERTHAN,
                        value: 10,
                        parameters: {}
                    }, {
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALLESSTHAN,
                        value: 50,
                        parameters: {}
                    }]],
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '25'
                    }],
                    properties: {
                        random: 'random'
                    }
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1: Property SubjectId is required.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
            //Field 1 value 25: Property SubjectId failed to pass the verifier.
        });
        test('Upload a data clip (failed the property verifier, value not satisfy)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    verifier: [[{
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALGREATERTHAN,
                        value: 10,
                        parameters: {}
                    }, {
                        formula: {
                            type: enumASTNodeTypes.SELF,
                            operator: null,
                            value: null,
                            parameters: {},
                            children: []
                        },
                        condition: enumConditionOps.NUMERICALLESSTHAN,
                        value: 50,
                        parameters: {}
                    }]],
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            const respone = await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '25',
                        properties: {
                            SubjectId: 'K7'
                        }
                    }]
                });
            expect(respone.status).toBe(200);
            expect(respone.body.result.data[0].successful).toBe(false);
            expect(respone.body.result.data[0].description).toBe('Field 1 value K7: Property SubjectId failed to pass the verifier.');
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(0);
        });
        describe('deleteFile', () => {
            const fileId = uuid();
            const properties = { SubjectId: 'S1' };

            beforeEach(async () => {
                await db.collections.data_collection.insertOne({
                    id: uuid(), studyId: study.id, fieldId: '1', value: fileId, properties,
                    dataVersion: null, life: study.life, metadata: {}
                });
            });

            test.each([true, false])('marks the file as deleted (study provided: %s)', async (scoped) => {
                const response = await authorisedUser.post('/trpc/data.deleteFile')
                    .send(scoped ? { studyId: study.id, fileId } : { fileId });
                expect(response.status).toBe(200);
                const marker = await db.collections.data_collection.findOne({ value: null });
                expect(marker).toMatchObject({ studyId: study.id, fieldId: '1', properties });
            });

            test('does not fall back to a file in another study', async () => {
                const response = await authorisedUser.post('/trpc/data.deleteFile')
                    .send({ studyId: uuid(), fileId });
                expect(response.status).toBe(400);
                expect(response.body.error.message).toBe('Data entry not found.');
                expect(await db.collections.data_collection.countDocuments()).toBe(1);
            });

            test('still requires study manager permissions', async () => {
                const response = await user.post('/trpc/data.deleteFile').send({ studyId: study.id, fileId });
                expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
                expect(await db.collections.data_collection.countDocuments()).toBe(1);
            });
        });

        test('Delete a data clip', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '10'
                    }]
                });
            const response2 = await authorisedUser.post('/trpc/data.deleteStudyData')
                .send({
                    studyId: study.id,
                    fieldId: '1'
                });
            expect(response2.status).toBe(200);
            expect(response2.body.result.data.successful).toBe(true);
            const data = await db.collections.data_collection.find({ studyId: study.id }).toArray();
            expect(data).toHaveLength(2);
            expect(data[0].life.deletedTime).toBeNull();
            expect(data[1].life.deletedTime).not.toBeNull();
        });
        test('Delete a data clip (study does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '10'
                    }]
                });
            const response2 = await authorisedUser.post('/trpc/data.deleteStudyData')
                .send({
                    studyId: 'random',
                    fieldId: '1'
                });
            expect(response2.status).toBe(400);
            expect(response2.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Delete a data clip (delete twice)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '10'
                    }]
                });
            await authorisedUser.post('/trpc/data.deleteStudyData')
                .send({
                    studyId: study.id,
                    fieldId: '1'
                });
            const response2 = await authorisedUser.post('/trpc/data.deleteStudyData')
                .send({
                    studyId: study.id,
                    fieldId: '1'
                });
            expect(response2.status).toBe(200);
            const data = await db.collections.data_collection.find({ studyId: study.id, fieldId: '1' }, { sort: { 'life.createdTime': -1 } }).toArray();
            expect(data).toHaveLength(3);
            expect(data[2].value).toBe(10);
            expect(data[0].value).toBeNull();
            expect(data[1].value).toBeNull();
        });
        test.each([false, true])('Upload a file data (extra storage fields: %s)', async extraFields => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE
                });
            const filePath = path.join(__dirname, '../filesForTests/I7N3G6G-MMM7N3G6G-20200704-20200721.txt');
            const filename = 'étude.txt';
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath, filename)
                .field('studyId', study.id)
                .field('fieldId', '1')
                .field('properties', JSON.stringify({
                    SubjectId: '1A',
                    VisitId: '1'
                }));
            if (extraFields) request.field('path', 'other.txt').field('createReadStream', 'other.txt');
            const response = await request;
            expect(response.status).toBe(200);
            const fileObj = await db.collections.files_collection.findOne({});
            const dataObj = await db.collections.data_collection.findOne({});
            expect(response.body.result.data.id).toBe(fileObj.id);
            expect(dataObj?.value).toBe(fileObj.id);
            expect(fileObj.fileName).toBe(filename);
            const uploaded = await objStore.downloadFile(study.id, fileObj.uri);
            expect(await buffer(uploaded)).toEqual(await readFile(filePath));

        });
        test('Files pages only return the requested window and reject invalid page bounds', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({ studyId: study.id, fieldName: 'Test', fieldId: '1', description: '', dataType: enumDataTypes.FILE });
            const upload = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                .field('studyId', study.id).field('fieldId', '1').field('properties', '{}')
                .attach('file', Buffer.from('abc'), 'study.csv');
            expect(upload.status).toBe(200);
            const page = (skip: number, limit: number) => authorisedUser.get('/trpc/data.getStudyFilesPage?input=' +
                encodeQueryParams({ studyId: study.id, fieldIds: ['1'], skip, limit }));
            const first = await page(0, 1);
            expect(first.status).toBe(200);
            expect(first.body.result.data).toMatchObject({ total: 1, totalSize: 3, files: [{ fileName: 'study.csv' }] });
            expect(first.body.result.data.files[0]).not.toHaveProperty('uri');
            expect((await page(1, 1)).body.result.data).toMatchObject({ total: 1, totalSize: 3, files: [] });
            const replacement = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                .field('studyId', study.id).field('fieldId', '1').field('properties', '{}')
                .attach('file', Buffer.from('abcde'), 'study.csv');
            expect(replacement.status).toBe(200);
            expect(replacement.body.result.data.id).not.toBe(upload.body.result.data.id);
            expect((await page(0, 1)).body.result.data).toMatchObject({
                total: 1, totalSize: 5, files: [{ id: replacement.body.result.data.id, fileName: 'study.csv' }]
            });
            for (const [skip, limit] of [[-1, 10], [0, 0], [0, 101], [0, 1.5]]) {
                expect((await page(skip, limit)).status).toBe(400);
            }
        });

        test('Files pages match literal percent signs without logging the search text', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({ studyId: study.id, fieldName: 'Test', fieldId: '1', description: '', dataType: enumDataTypes.FILE });
            const upload = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                .field('studyId', study.id).field('fieldId', '1').field('properties', '{}')
                .attach('file', Buffer.from('abc'), 'progress 20%.csv');
            expect(upload.status).toBe(200);

            const params = { studyId: study.id, fieldIds: ['1'], skip: 0, limit: 20 };
            const response = await authorisedUser.get('/trpc/data.getStudyFilesPage?input=' +
                encodeQueryParams({ ...params, search: '20%' }));
            expect(response.status).toBe(200);
            expect(response.body.result.data).toMatchObject({ total: 1, files: [{ fileName: 'progress 20%.csv' }] });
            const log = await db.collections.log_collection.findOne({
                'event': 'data.getStudyFilesPage', 'parameters.studyId': study.id
            });
            expect(log?.parameters).toEqual(params);
        });

        test('Upload a study file directly when fields come first', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({ studyId: study.id, fieldName: 'Test', fieldId: '1', description: '', dataType: enumDataTypes.FILE });
            const bytes = Buffer.alloc(8 * 1024 ** 2 + 1, 5);
            const response = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                .field('studyId', study.id)
                .field('fieldId', '1')
                .attach('file', bytes, 'étude.txt');
            expect(response.status).toBe(200);
            const entry = response.body.result.data;
            expect(entry.fileSize).toBe(bytes.length);
            expect(entry.hash).toBe(createHash('sha256').update(bytes).digest('hex'));
            expect((await buffer(await objStore.downloadFile(study.id, entry.uri))).equals(bytes)).toBe(true);
        });
        test.each([true, false])('Reject a study upload over the configured limit (file first: %s)', async fileFirst => {
            await db.collections.configs_collection.updateOne({ key: study.id, type: enumConfigType.STUDYCONFIG },
                { $set: { 'properties.defaultMaximumFileSize': 2 } });
            const upload = authorisedUser.post('/trpc/data.uploadStudyFileData');
            if (fileFirst) upload.attach('file', Buffer.from('abc'), 'test.txt');
            upload.field('studyId', study.id).field('fieldId', '1');
            if (!fileFirst) upload.attach('file', Buffer.from('abc'), 'test.txt');
            const response = await upload;
            expect(response.status).toBe(400);
            expect(response.body).toEqual({ message: 'File size exceeds the limit' });
            expect(await db.collections.files_collection.countDocuments()).toBe(0);
        });
        test('Reject a study upload with malformed metadata and remove the completed object', async () => {
            const discard = jest.spyOn(objStore, 'discardUpload');
            try {
                const response = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                    .field('studyId', study.id)
                    .field('fieldId', '1')
                    .attach('file', Buffer.from('abc'), 'test.txt')
                    .field('properties', '{');
                expect(response.status).toBe(400);
                expect(discard).toHaveBeenCalledTimes(1);
                const [bucket, uri] = discard.mock.calls[0];
                expect(bucket).toBe(study.id);
                await expect(objStore.downloadFile(bucket, uri)).rejects.toMatchObject({ code: 'NoSuchKey' });
                expect(await db.collections.files_collection.countDocuments()).toBe(0);
            } finally {
                discard.mockRestore();
            }
        });
        test('Reject a study upload without a filename', async () => {
            const response = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', Buffer.from('sample'), { contentType: 'application/octet-stream' });
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('Missing filename.');
        });
        test('Reject an incomplete study upload', async () => {
            const response = await authorisedUser.post('/trpc/data.uploadStudyFileData')
                .set('Content-Type', 'multipart/form-data; boundary=study')
                .send('--study\r\nContent-Disposition: form-data; name="file"; filename="sample.txt"\r\n\r\nsample');
            expect(response.status).toBe(400);
            expect(response.body.message).toBe('Failed to upload file.');
        });
        test('Upload a file data (study does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE
                });
            const filePath = path.join(__dirname, '../filesForTests/I7N3G6G-MMM7N3G6G-20200704-20200721.txt');
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath)
                .field('studyId', 'random')
                .field('fieldId', '1');
            const response = await request;
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Upload a file data (field does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE
                });
            const filePath = path.join(__dirname, '../filesForTests/I7N3G6G-MMM7N3G6G-20200704-20200721.txt');
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath)
                .field('studyId', study.id)
                .field('fieldId', 'random');
            const response = await request;
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Upload a file data (file format not supported)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE
                });
            const filePath = path.join(__dirname, '../filesForTests/RandomFile.random');
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath)
                .field('studyId', study.id)
                .field('fieldId', '1');
            const response = await request;
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('File type RANDOM not supported.');
        });
        test('Upload a file data (with properties)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE,
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            const filePath = path.join(__dirname, '../filesForTests/I7N3G6G-MMM7N3G6G-20200704-20200721.txt');
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath)
                .field('studyId', study.id)
                .field('fieldId', '1')
                .field('properties', JSON.stringify({
                    SubjectId: 'I7'
                }));
            const response = await request;
            expect(response.status).toBe(200);
            const fileObj = await db.collections.files_collection.findOne({});
            const dataObj = await db.collections.data_collection.findOne({});
            expect(response.body.result.data.id).toBe(fileObj.id);
            expect(dataObj?.value).toBe(fileObj.id);
        });
        test('Upload a file data (missing properties)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE,
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            const filePath = path.join(__dirname, '../filesForTests/I7N3G6G-MMM7N3G6G-20200704-20200721.txt');
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath)
                .field('studyId', study.id)
                .field('fieldId', '1');
            const response = await request;
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('Field 1: Property SubjectId is required.');
        });
        test('Upload a file data (incorrect properties)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.FILE,
                    properties: [{
                        name: 'SubjectId',
                        verifier: [[{
                            formula: {
                                type: enumASTNodeTypes.SELF,
                                operator: null,
                                value: null,
                                parameters: {},
                                children: []
                            },
                            condition: enumConditionOps.STRINGREGEXMATCH,
                            value: '^I.*$',
                            parameters: {}
                        }]],
                        required: true
                    }]
                });
            const filePath = path.join(__dirname, '../filesForTests/I7N3G6G-MMM7N3G6G-20200704-20200721.txt');
            const request = authorisedUser.post('/trpc/data.uploadStudyFileData')
                .attach('file', filePath)
                .field('studyId', study.id)
                .field('fieldId', '1')
                .field('properties', JSON.stringify({
                    SubjectId: 'K7'
                }));
            const response = await request;
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe('Field 1 value K7: Property SubjectId failed to pass the verifier.');
        });
        test('Get data', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '10',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: undefined,
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response2 = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response2.status).toBe(200);
            expect(response2.body.result.data).toHaveLength(1);
            expect(response2.body.result.data[0].fieldId).toBe('1');
        });
        test('Get data (aggregation with group)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'GROUP',
                        params: {
                            keys: [
                                'properties.SubjectId'
                            ],
                            skipUnmatch: false
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
            expect(response.body.result.data.clinical[0]).toHaveLength(2);
            expect(response.body.result.data.clinical[1]).toHaveLength(2);
            expect(response.body.result.data.clinical[0][0].properties.SubjectId).toBe(response.body.result.data.clinical[0][1].properties.SubjectId);
            expect(response.body.result.data.clinical[1][0].properties.SubjectId).toBe(response.body.result.data.clinical[1][1].properties.SubjectId);
        });
        test('Get data (aggregation with affine)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'AFFINE',
                        params: {
                            removedKeys: [
                                '_id',
                                'id',
                                'studyId',
                                'dataVersion',
                                'life',
                                'metadata'
                            ],
                            addedKeyRules: [{
                                key: {
                                    type: enumASTNodeTypes.VALUE,
                                    operator: null,
                                    value: 'randomKey',
                                    parameters: {},
                                    children: null
                                },
                                value: {
                                    type: enumASTNodeTypes.VALUE,
                                    operator: null,
                                    value: 'randomValue',
                                    parameters: {},
                                    children: null
                                }
                            }],
                            rules: {}
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(Object.keys(response.body.result.data.clinical[0])).toHaveLength(4);
            expect(Object.keys(response.body.result.data.clinical[1])).toHaveLength(4);
            expect(Object.keys(response.body.result.data.clinical[2])).toHaveLength(4);
            expect(Object.keys(response.body.result.data.clinical[3])).toHaveLength(4);
            expect(response.body.result.data.clinical[0].randomKey).toBe('randomValue');
            expect(response.body.result.data.clinical[1].randomKey).toBe('randomValue');
            expect(response.body.result.data.clinical[2].randomKey).toBe('randomValue');
            expect(response.body.result.data.clinical[3].randomKey).toBe('randomValue');
        });
        test('Get data (aggregation with leaveOne)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'GROUP',
                        params: {
                            keys: [
                                'properties.SubjectId'
                            ],
                            skipUnmatch: false
                        }
                    }, {
                        operationName: 'LEAVEONE',
                        params: {
                            scoreFormula: {
                                operator: null,
                                type: 'VARIABLE',
                                value: 'life.createdTime',
                                children: null,
                                parameters: {}
                            },
                            isDescend: true
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
        });
        test('Get data (aggregation with concat)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'GROUP',
                        params: {
                            keys: [
                                'properties.SubjectId'
                            ],
                            skipUnmatch: false
                        }
                    }, {
                        operationName: 'CONCAT',
                        params: {
                            concatKeys: ['value']
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
            expect(response.body.result.data.clinical[0].value).toHaveLength(2);
            expect(response.body.result.data.clinical[0].value).toHaveLength(2);
        });
        test('Get data (aggregation with deconcat)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.JSON,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: JSON.stringify(['1', '2', '3']),
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'DECONCAT',
                        params: {
                            deconcatKeys: [
                                'value'
                            ],
                            matchMode: 'combinations'
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(1);
            expect(response.body.result.data.clinical[0]).toHaveLength(3);
            expect(response.body.result.data.clinical[0][0].value).toBe('1');
            expect(response.body.result.data.clinical[0][1].value).toBe('2');
            expect(response.body.result.data.clinical[0][2].value).toBe('3');
        });
        test('Get data (aggregation with join)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'AFFINE',
                        params: {
                            removedKeys: [
                                '_id',
                                'id',
                                'studyId',
                                'dataVersion',
                                'life',
                                'metadata',
                                'properties',
                                'fieldId',
                                'value'
                            ],
                            addedKeyRules: [{
                                key: {
                                    type: enumASTNodeTypes.VALUE,
                                    operator: null,
                                    value: 'SubjectId',
                                    parameters: {},
                                    children: null
                                },
                                value: {
                                    type: enumASTNodeTypes.VARIABLE,
                                    operator: null,
                                    value: 'properties.SubjectId',
                                    parameters: {},
                                    children: null
                                }
                            }, {
                                key: {
                                    type: enumASTNodeTypes.VARIABLE,
                                    operator: null,
                                    value: 'fieldId',
                                    parameters: {},
                                    children: null
                                },
                                value: {
                                    type: enumASTNodeTypes.VARIABLE,
                                    operator: null,
                                    value: 'value',
                                    parameters: {},
                                    children: null
                                }
                            }],
                            rules: {}
                        }
                    }, {
                        operationName: 'GROUP',
                        params: {
                            keys: [
                                'SubjectId'
                            ],
                            skipUnmatch: false
                        }
                    }, {
                        operationName: 'JOIN',
                        params: {
                            reservedKeys: [
                                'SubjectId'
                            ]
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
        });
        test('Get data (aggregation with degroup)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'AFFINE',
                        params: {
                            removedKeys: [
                                '_id',
                                'id',
                                'studyId',
                                'dataVersion',
                                'life',
                                'metadata',
                                'properties',
                                'fieldId',
                                'value'
                            ],
                            addedKeyRules: [{
                                key: {
                                    type: enumASTNodeTypes.VALUE,
                                    operator: null,
                                    value: 'SubjectId',
                                    parameters: {},
                                    children: null
                                },
                                value: {
                                    type: enumASTNodeTypes.VARIABLE,
                                    operator: null,
                                    value: 'properties.SubjectId',
                                    parameters: {},
                                    children: null
                                }
                            }, {
                                key: {
                                    type: enumASTNodeTypes.VARIABLE,
                                    operator: null,
                                    value: 'fieldId',
                                    parameters: {},
                                    children: null
                                },
                                value: {
                                    type: enumASTNodeTypes.VARIABLE,
                                    operator: null,
                                    value: 'value',
                                    parameters: {},
                                    children: null
                                }
                            }],
                            rules: {}
                        }
                    }, {
                        operationName: 'GROUP',
                        params: {
                            keys: [
                                'SubjectId'
                            ],
                            skipUnmatch: false
                        }
                    }, {
                        operationName: 'JOIN',
                        params: {
                            reservedKeys: [
                                'SubjectId'
                            ]
                        }
                    }, {
                        operationName: 'DEGROUP',
                        params: {
                            sharedKeys: ['SubjectId'],
                            targetKeyGroups: [['1'], ['11']]
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
            expect(response.body.result.data.clinical[0]).toHaveLength(2);
            expect(response.body.result.data.clinical[1]).toHaveLength(2);
        });
        test('Get data (aggregation with filter)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'FILTER',
                        params: {
                            filters: {
                                tag: [{
                                    formula: {
                                        value: 'fieldId',
                                        operation: null,
                                        type: 'VARIABLE',
                                        parameter: {},
                                        children: null
                                    },
                                    value: '11',
                                    condition: enumConditionOps.STRINGEQUAL,
                                    parameters: {}
                                }]
                            }
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
            expect(response.body.result.data.clinical[0].fieldId).toBe('11');
            expect(response.body.result.data.clinical[1].fieldId).toBe('11');
        });
        test('Get data (aggregation with flatten)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'FLATTEN',
                        params: {
                            keepFlattened: true,
                            flattenedKey: 'properties',
                            keepFlattenedKey: false
                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(4);
            expect(response.body.result.data.clinical[0].SubjectId).toBeDefined();
            expect(response.body.result.data.clinical[1].SubjectId).toBeDefined();
            expect(response.body.result.data.clinical[2].SubjectId).toBeDefined();
            expect(response.body.result.data.clinical[3].SubjectId).toBeDefined();
        });
        test('Get data (aggregation with count)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: {
                    clinical: [{
                        operationName: 'GROUP',
                        params: {
                            keys: [
                                'properties.SubjectId'
                            ],
                            skipUnmatch: false
                        }
                    }, {
                        operationName: 'COUNT',
                        params: {

                        }
                    }]
                },
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data.clinical).toHaveLength(2);
            expect(response.body.result.data.clinical[0].count).toBe(2);
            expect(response.body.result.data.clinical[1].count).toBe(2);
        });
        test('Get data (with fieldIds)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 11',
                    fieldId: '11',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '2',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '1',
                        value: '11',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }, {
                        fieldId: '11',
                        value: '22',
                        properties: {
                            SubjectId: '2B',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: undefined,
                fieldIds: ['1'],
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data).toHaveLength(2);
            expect(response.body.result.data[0].fieldId).toBe('1');
            expect(response.body.result.data[1].fieldId).toBe('1');
        });
        describe('study data cache', () => {
            const read = async (options = {}) => {
                const response = await authorisedUser.get('/trpc/data.getStudyData?input=' +
                    encodeQueryParams({ studyId: study.id, fieldIds: ['1'], useCache: true, ...options }));
                expect(response.status).toBe(200);
                return response.body.result.data;
            };
            const upload = async (value: string) => authorisedUser.post('/trpc/data.uploadStudyData')
                .send({ studyId: study.id, data: [{ fieldId: '1', value }] }).expect(200);

            beforeEach(async () => {
                await authorisedUser.post('/trpc/data.createStudyField')
                    .send({ studyId: study.id, fieldName: 'Test', fieldId: '1', description: '', dataType: enumDataTypes.INTEGER })
                    .expect(200);
                await upload('12');
            });

            test('a hit returns the same array as the first read', async () => {
                const first = await read();
                expect(first).toMatchObject([{ fieldId: '1', value: 12 }]);
                expect(await read()).toEqual(first);
                expect(await db.collections.cache_collection.countDocuments()).toBe(1);
            });

            test('a hit preserves the requested transformation', async () => {
                const options = { aggregation: { grouped: [{ operationName: 'GROUP', params: { keys: ['fieldId'], skipUnmatch: false } }] } };
                const first = await read(options);
                expect(first).toMatchObject({ grouped: [[{ fieldId: '1', value: 12 }]] });
                expect(await read(options)).toEqual(first);
            });

            test('cold reads never reuse hot data', async () => {
                expect(await read()).toHaveLength(1);
                expect(await read({ fromCold: true })).toEqual([]);
            });

            test('different field orders keep their own result order and duplicates', async () => {
                await authorisedUser.post('/trpc/data.createStudyField')
                    .send({ studyId: study.id, fieldName: 'Second', fieldId: '11', description: '', dataType: enumDataTypes.INTEGER })
                    .expect(200);
                await authorisedUser.post('/trpc/data.uploadStudyData')
                    .send({ studyId: study.id, data: [{ fieldId: '11', value: '23' }] }).expect(200);
                for (const fieldIds of [['1', '11', '1'], ['11', '1', '1']]) {
                    expect(await read({ fieldIds })).toMatchObject(fieldIds.map(fieldId => ({ fieldId })));
                }
            });

            test('a new upload supersedes a cached value', async () => {
                await read();
                await upload('23');
                expect(await read()).toMatchObject([{ fieldId: '1', value: 23 }]);
            });

            test('a changed role cannot reuse the old visible field list', async () => {
                await read();
                await db.collections.roles_collection.updateOne({ studyId: study.id }, { $set: { 'dataPermissions.0.fields': ['^other$'] } });
                expect(await read()).toEqual([]);
            });

            test('a property restriction applied during a cache download is respected', async () => {
                // Own uploads remain visible even when a role restricts properties.
                await db.collections.data_collection.updateMany({ studyId: study.id }, { $set: { 'life.createdUser': adminProfile.id } });
                expect(await read()).toMatchObject([{ value: 12 }]);
                const download = objStore.downloadFile.bind(objStore);
                const spy = jest.spyOn(objStore, 'downloadFile').mockImplementationOnce(async (bucket, uri) => {
                    await db.collections.roles_collection.updateOne({ studyId: study.id }, {
                        $set: { 'dataPermissions.0.dataProperties': { site: ['^allowed$'] } }
                    });
                    return download(bucket, uri);
                });
                try {
                    expect(await read()).toEqual([]);
                    expect(spy).toHaveBeenCalledTimes(1);
                } finally {
                    spy.mockRestore();
                }
            });

            test('an active batch bypasses both cache lookup and publication', async () => {
                await read();
                await db.collections.studies_collection.updateOne({ id: study.id }, { $inc: { 'metadata.fileListWriters': 1 } });
                const spy = jest.spyOn(objStore, 'downloadFile');
                try {
                    expect(await read()).toMatchObject([{ value: 12 }]);
                    expect(spy).not.toHaveBeenCalled();
                    expect(await db.collections.cache_collection.countDocuments()).toBe(1);
                } finally {
                    spy.mockRestore();
                    await db.collections.studies_collection.updateOne({ id: study.id }, { $inc: { 'metadata.fileListWriters': -1 } });
                }
            });
        });

        test('Get data (cache initialized)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: undefined,
                fieldIds: undefined,
                useCache: true,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            const cache = await db.collections.cache_collection.findOne({});
            const file = await db.collections.files_collection.findOne({});
            expect(response.status).toBe(200);
            expect(cache?.uri).toBe(file?.uri);
        });
        test('Get data (cache existing)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        description: null,
                        required: true
                    }, {
                        name: 'VisitId',
                        description: null,
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: undefined,
                fieldIds: undefined,
                useCache: true,
                forceUpdate: undefined
            };
            await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});

            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            const cache = await db.collections.cache_collection.find({}).toArray();
            const file = await db.collections.files_collection.find({}).toArray();
            expect(cache).toHaveLength(1);
            expect(file).toHaveLength(1);
            expect(response.status).toBe(200);
            expect(cache[0]?.uri).toBe(file[0]?.uri);
        });
        test('Get data (cache existing but force update)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        required: true
                    }, {
                        name: 'VisitId',
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: undefined,
                fieldIds: undefined,
                useCache: true,
                forceUpdate: true
            };
            await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            const cache1 = await db.collections.cache_collection.find({}).toArray();
            expect(cache1).toHaveLength(1);
            const file1 = await db.collections.files_collection.find({}).toArray();
            expect(file1).toHaveLength(1);
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            const cache = await db.collections.cache_collection.find({}).toArray();
            const file = await db.collections.files_collection.find({}).toArray();
            expect(cache).toHaveLength(2);
            expect(file).toHaveLength(2);
            expect(response.status).toBe(200);
            expect(cache[0]?.uri).not.toBe(cache[1]?.uri);
        });
        test('Get data (study does not exist)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        description: null,
                        required: true
                    }, {
                        name: 'VisitId',
                        description: null,
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: 'random',
                versionId: null,
                aggregation: undefined,
                fieldIds: undefined,
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(400);
            expect(response.body.error.message).toBe(enumCoreErrors.NO_PERMISSION_ERROR);
        });
        test('Get data (no permission)', async () => {
            await authorisedUser.post('/trpc/data.createStudyField')
                .send({
                    studyId: study.id,
                    fieldName: 'Test Field 1',
                    fieldId: '1',
                    description: '',
                    dataType: enumDataTypes.INTEGER,
                    properties: [{
                        name: 'SubjectId',
                        description: null,
                        required: true
                    }, {
                        name: 'VisitId',
                        description: null,
                        required: true
                    }]
                });
            await authorisedUser.post('/trpc/data.uploadStudyData')
                .send({
                    studyId: study.id,
                    data: [{
                        fieldId: '1',
                        value: '1',
                        properties: {
                            SubjectId: '1A',
                            VisitId: '1'
                        }
                    }]
                });
            const paramteres = {
                studyId: study.id,
                versionId: null,
                aggregation: undefined,
                fieldIds: ['2'],
                useCache: undefined,
                forceUpdate: undefined
            };
            const response = await authorisedUser.get('/trpc/data.getStudyData?input=' + encodeQueryParams(paramteres))
                .query({});
            expect(response.status).toBe(200);
            expect(response.body.result.data).toHaveLength(0);
        });
    });
} else {
    test(`${__filename.split(/[\\/]/).pop()} skipped because it requires Minio on Docker`, () => {
        expect(true).toBe(true);
    });
}
