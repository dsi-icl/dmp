import { IField, enumDataTypes, ICategoricalOption, IValueVerifier, IGenericResponse, enumConfigType, defaultSettings, IAST, enumConditionOps, enumFileTypes, enumFileCategories, IFieldProperty, IFile, IData, enumASTNodeTypes, IRole, IStudyConfig, enumUserTypes, enumCoreErrors, IUserWithoutToken, CoreError, enumDataAtomicPermissions, enumDataTransformationOperation, enumCacheStatus, enumCacheType, FileUpload, enumStudyRoles, IDataSetSummary } from '@itmat-broker/itmat-types';
import { v4 as uuid } from 'uuid';
import { DBType } from '../database/database';
import { FileCore } from './fileCore';
import { PermissionCore } from './permissionCore';
import { makeGenericResponse, convertToBufferAndUpload, getJsonFileContents } from '../utils';
import { UtilsCore } from './utilsCore';
import { Collection, Filter } from 'mongodb';
import { DataTransformationCore } from './transformationCore';
import { Readable } from 'stream';
import { ObjectStore } from '@itmat-broker/itmat-commons';

type IDataTransformationClip = Record<string, unknown>;

type IDataTransformationClipArray = IDataTransformationClip[];

interface IDataInput {
    fieldId: string;
    value: string; // null for deleted data
    properties?: Record<string, unknown>;
}

interface ValueVerifierInput {
    formula: IAST;
    condition: enumConditionOps;
    value: string | number;
    parameters: Record<string, unknown>;
}

interface CategoticalOptionInput {
    code: string;
    description: string;
}

interface CreateFieldInput {
    studyId: string;
    fieldName: string;
    fieldId: string;
    description?: string;
    dataType: enumDataTypes;
    categoricalOptions?: CategoticalOptionInput[];
    unit?: string;
    comments?: string;
    verifier?: ValueVerifierInput[][];
    properties?: IFieldProperty[];
    metadata?: Record<string, unknown>;
}

type EditFieldInput = CreateFieldInput;

const FIELD_BATCH_SIZE = 20;
const MAX_FIELD_QUERIES = 8;
type FieldQueryMode = 'data' | 'latest' | 'fileReferences';
type QueryField = { fieldId: string; properties?: { name: string }[] };
type UploadField = Pick<IField, 'fieldId' | 'dataType' | 'verifier'> & {
    categoricalOptions?: Pick<ICategoricalOption, 'code'>[];
    properties?: Pick<IFieldProperty, 'name' | 'required' | 'verifier'>[];
};
let availableSlots = MAX_FIELD_QUERIES;
const waiting: Array<() => void> = [];

// Share the limit across field and file metadata batches in this process.
async function runQuery(query: () => Promise<void>) {
    if (availableSlots > 0) {
        availableSlots--;
    } else {
        await new Promise<void>(resolve => waiting.push(resolve));
    }
    try {
        return await query();
    } finally {
        const next = waiting.shift();
        if (next) next();
        else availableSlots++;
    }
}

async function runQueryBatches(count: number, query: (index: number) => Promise<void>) {
    let nextBatch = 0;
    const worker = async () => {
        while (nextBatch < count) {
            const index = nextBatch++;
            await runQuery(async () => query(index));
        }
    };
    try {
        await Promise.all(Array.from({ length: Math.min(MAX_FIELD_QUERIES, count) }, worker));
    } finally {
        // On failure, let in-flight reads finish without picking up more batches.
        nextBatch = count;
    }
}

export class DataCore {
    db: DBType;
    objStore: ObjectStore;
    fileCore: FileCore;
    permissionCore: PermissionCore;
    utilsCore: UtilsCore;
    dataTransformationCore: DataTransformationCore;
    constructor(db: DBType, objStore: ObjectStore, fileCore: FileCore, permissionCore: PermissionCore, utilsCore: UtilsCore, dataTransformationCore: DataTransformationCore) {
        this.db = db;
        this.objStore = objStore;
        this.fileCore = fileCore;
        this.permissionCore = permissionCore;
        this.utilsCore = utilsCore;
        this.dataTransformationCore = dataTransformationCore;
    }

    /**
     * Get the list of fields of a study. Note, duplicate fields will be joined and only remain the latest one.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param dataVersions - The data version; if not specified, use the latest one (include all previous ones) by default.
     * @param selectedFields - The list of ids of fields to return.
     *
     * @return IField[] - The list of objects of IField.
     */
    public async getStudyFields(requester: IUserWithoutToken | undefined, studyId: string, dataVersion?: string | null | Array<string | null>, selectedFields?: string[]) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, studyId);
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        let availableDataVersions: Array<string | null> = [];
        if (dataVersion === null) {
            availableDataVersions.push(null);
        } else if (typeof dataVersion === 'string') {
            availableDataVersions.push(dataVersion);
        } else if (Array.isArray(dataVersion)) {
            availableDataVersions.push(...dataVersion);
        } else {
            availableDataVersions = (study.currentDataVersion === -1 ? [] : study.dataVersions.filter((__unused__el, index) => index <= study.currentDataVersion)).map(el => el.id);
        }
        if (selectedFields?.length === 0) return [];
        return this.studyFieldCursor(roles, studyId, availableDataVersions, selectedFields).toArray();
    }

    private studyFieldCursor(roles: IRole[], studyId: string, availableDataVersions: Array<string | null>, selectedFields?: string[]) {
        const regularExpressions: string[] = [];
        for (const role of roles) {
            for (const permission of role.dataPermissions) {
                for (const fieldRE of permission.fields) {
                    if ((permission.permission & 4) === 4) {
                        regularExpressions.push(fieldRE);
                    }
                }
            }
        }
        return this.db.collections.field_dictionary_collection.aggregate<IField>([{
            $match: {
                $and: [
                    { studyId: studyId, dataVersion: { $in: availableDataVersions } },
                    { fieldId: { $in: regularExpressions.map(el => new RegExp(el)) } },
                    ...(selectedFields ? [{ fieldId: { $in: selectedFields } }] : []),
                    { fieldId: { $in: [new RegExp('^.*$')] } }
                ]
            }
        }, { $sort: { 'life.createdTime': -1 } },
        ...(selectedFields?.length === 1 ? [{ $limit: 1 }] : []),
        {
            $group: {
                _id: '$fieldId',
                doc: { $first: '$$ROOT' }
            }
        }, {
            $replaceRoot: {
                newRoot: '$doc'
            }
        }, {
            // Require explicit null on the latest definition, not an older live version.
            $match: { $expr: { $eq: ['$life.deletedTime', null] } }
        }], { allowDiskUse: true });
    }

    private async readQueryFields(roles: IRole[], studyId: string, versions: Array<string | null>, selectedFields?: string[], mode: 'data' | 'files' = 'data') {
        if (selectedFields?.length === 0) return [];
        const fields = this.studyFieldCursor(roles, studyId, versions, selectedFields);
        if (mode === 'files') fields.match({ dataType: enumDataTypes.FILE });
        return fields.project<QueryField>({ '_id': 0, 'fieldId': 1, 'properties.name': 1 }).toArray();
    }
    /**
     * Create a field of a study. To adjust to data versioning, create an existing field wil not throw an error.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param fieldName - The name of the field.
     * @param fieldId - The value of the id of the field. Should be unique.
     * @param description - The description of the field.
     * @param dataType - The dataType of the field.
     * @param categoricalOptions - The options of the field if the field is a categorical field.
     * @param unit - The unit of the field.
     * @param comments - The comments of the field.
     * @param verifier - The verifier of the field.
     * @param properties - The properties of the field.
     *
     * @return IField
     */
    public async createField(requester: IUserWithoutToken | undefined, fieldInput: CreateFieldInput): Promise<IField> {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, fieldInput.studyId);
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        let hasPermission = false;
        for (const role of roles) {
            for (const permission of role.dataPermissions) {
                for (const fieldRE of permission.fields) {
                    if (new RegExp(fieldRE).test(fieldInput.fieldId) && (permission.permission & 2) === 2) {
                        hasPermission = true;
                    }
                }
            }
        }

        if (!hasPermission) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'No permission to create this field.'
            );
        }

        const errors = this.validateFieldEntry(fieldInput);
        if (errors.length > 0) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                errors[0]
            );
        }

        // add id and life for verifier;
        const verifierWithId: IValueVerifier[][] = [];
        if (fieldInput.verifier) {
            for (let i = 0; i < fieldInput.verifier.length; i++) {
                verifierWithId.push([]);
                for (let j = 0; j < fieldInput.verifier[i].length; j++) {
                    verifierWithId[verifierWithId.length - 1].push({
                        ...fieldInput.verifier[i][j]
                    });
                }
            }
        }

        let categoricalOptionsWithId: ICategoricalOption[] | undefined = undefined;
        if (fieldInput.categoricalOptions) {
            categoricalOptionsWithId = [];
            for (let i = 0; i < fieldInput.categoricalOptions.length; i++) {
                categoricalOptionsWithId.push({
                    ...fieldInput.categoricalOptions[i],
                    id: uuid(),
                    life: {
                        createdTime: Date.now(),
                        createdUser: requester.id,
                        deletedTime: null,
                        deletedUser: null
                    },
                    metadata: {}
                });
            }
        }

        const fieldEntry: IField = {
            id: uuid(),
            studyId: fieldInput.studyId,
            fieldId: fieldInput.fieldId,
            fieldName: fieldInput.fieldName,
            description: fieldInput.description,
            dataType: fieldInput.dataType,
            categoricalOptions: categoricalOptionsWithId,
            unit: fieldInput.unit,
            comments: fieldInput.comments,
            dataVersion: null,
            verifier: verifierWithId,
            properties: fieldInput.dataType === enumDataTypes.FILE ? [
                ...(fieldInput.properties ?? []),
                {
                    name: 'FileName',
                    required: true
                }
            ] : fieldInput.properties,
            life: {
                createdTime: Date.now(),
                createdUser: requester.id,
                deletedTime: null,
                deletedUser: null
            },
            metadata: fieldInput.metadata ?? {}
        };

        await this.db.collections.field_dictionary_collection.insertOne(fieldEntry);

        return fieldEntry;
    }
    /**
     * Edit a field of a study.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param fieldName - The name of the field.
     * @param fieldId - The value of the id of the field. Should be unique.
     * @param description - The description of the field.
     * @param dataType - The dataType of the field.
     * @param categoricalOptions - The options of the field if the field is a categorical field.
     * @param unit - The unit of the field.
     * @param comments - The comments of the field.
     * @param verifier - The verifier of the field.
     * @param properties - The properties of the field.
     *
     * @return IField
     */
    public async editField(requester: IUserWithoutToken | undefined, fieldInput: EditFieldInput): Promise<IGenericResponse> {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, fieldInput.studyId);
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        let hasPermission = false;
        for (const role of roles) {
            for (const permission of role.dataPermissions) {
                for (const fieldRE of permission.fields) {
                    if (new RegExp(fieldRE).test(fieldInput.fieldId) && (permission.permission & 2) === 2) {
                        hasPermission = true;
                    }
                }
            }
        }

        if (!hasPermission) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'No permission to create this field.'
            );
        }

        const field = await this.db.collections.field_dictionary_collection.findOne({ 'studyId': fieldInput.studyId, 'fieldId': fieldInput.fieldId, 'life.deletedTime': null });
        if (!field) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Field does not exist.'
            );
        }

        const errors = this.validateFieldEntry(fieldInput);

        if (errors.length > 0) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                errors[0]
            );
        }

        const verifierWithId: IValueVerifier[][] = [];
        if (fieldInput.verifier) {
            for (let i = 0; i < fieldInput.verifier.length; i++) {
                verifierWithId.push([]);
                for (let j = 0; j < fieldInput.verifier[i].length; j++) {
                    verifierWithId[verifierWithId.length - 1].push({
                        ...fieldInput.verifier[i][j]
                    });
                }
            }
        }

        let categoricalOptionsWithId: ICategoricalOption[] | undefined = field.categoricalOptions;
        if (fieldInput.categoricalOptions) {
            categoricalOptionsWithId = [];
            for (let i = 0; i < fieldInput.categoricalOptions.length; i++) {
                categoricalOptionsWithId.push({
                    ...fieldInput.categoricalOptions[i],
                    id: uuid(),
                    life: {
                        createdTime: Date.now(),
                        createdUser: requester.id,
                        deletedTime: null,
                        deletedUser: null
                    },
                    metadata: {}
                });
            }
        }

        // insert directly
        await this.db.collections.field_dictionary_collection.insertOne({
            id: uuid(),
            studyId: fieldInput.studyId,
            fieldId: fieldInput.fieldId,
            fieldName: fieldInput.fieldName ?? field.fieldName,
            description: fieldInput.description ?? field.description,
            dataType: fieldInput.dataType ?? field.dataType,
            categoricalOptions: categoricalOptionsWithId,
            unit: fieldInput.unit ?? field.unit,
            comments: fieldInput.comments ?? field.comments,
            dataVersion: null,
            verifier: fieldInput.verifier ? verifierWithId : field.verifier,
            properties: fieldInput.properties ?? field.properties,
            life: {
                createdTime: Date.now(),
                createdUser: requester.id,
                deletedTime: null,
                deletedUser: null
            },
            metadata: {}
        });

        return makeGenericResponse(fieldInput.fieldId, true, undefined, `Field ${fieldInput.fieldId} has been edited.`);
    }

    /**
     * Delete a field of a study.
     *
     * @param requester - The requester.
     * @param studyId - The id of the stduy.
     * @param fieldId - The id of the field.
     *
     * @return IGenericResponse
     */
    public async deleteField(requester: IUserWithoutToken | undefined, studyId: string, fieldId: string) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, studyId);
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        let hasPermission = false;
        for (const role of roles) {
            for (const permission of role.dataPermissions) {
                for (const fieldRE of permission.fields) {
                    if (new RegExp(fieldRE).test(fieldId) && (permission.permission & 1) === 1) {
                        hasPermission = true;
                    }
                }
            }
        }

        if (!hasPermission) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                'No permission to delete this field.'
            );
        }

        const field = (await this.db.collections.field_dictionary_collection.find({ studyId: studyId, fieldId: fieldId }).sort({ 'life.createdTime': -1 }).limit(1).toArray())[0];
        if (!field || field.life.deletedTime) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Field does not exist.'
            );
        }

        await this.db.collections.field_dictionary_collection.insertOne({
            id: uuid(),
            studyId: studyId,
            fieldId: fieldId,
            fieldName: field.fieldName,
            description: field.description,
            dataType: field.dataType,
            categoricalOptions: field.categoricalOptions,
            unit: field.unit,
            comments: field.comments,
            dataVersion: null,
            verifier: field.verifier,
            properties: field.properties,
            life: {
                createdTime: Date.now(),
                createdUser: requester.id,
                deletedTime: Date.now(),
                deletedUser: requester.id
            },
            metadata: {}
        });
        return makeGenericResponse(fieldId, true, undefined, `Field ${fieldId} has been deleted.`);
    }

    /**
     * Validate field entry. This function only checks the input parameters without interacting with the database.
     *
     * @param fieldInput - The field input object.
     *
     * @return array[] - The error array, empty for null errors.
    */
    public validateFieldEntry(fieldInput: CreateFieldInput): string[] {
        const errors: string[] = [];
        // check missing field
        const complusoryField: Array<keyof IField> = [
            'fieldId',
            'fieldName',
            'dataType'
        ];
        for (const key of complusoryField) {
            if (fieldInput[key] === undefined && fieldInput[key] === null) {
                errors.push(`${key} should not be empty.`);
                return errors;
            }
        }

        // only english letters, numbers and _ are allowed in fieldIds
        if (!/^[a-zA-Z0-9_]*$/.test(fieldInput.fieldId || '')) {
            errors.push('FieldId should contain letters, numbers and _ only.');
            return errors;
        }
        // data types
        if (!Object.values(enumDataTypes).includes(fieldInput.dataType)) {
            errors.push(`Data type shouldn't be ${fieldInput.dataType}: use 'INTEGER' for integer, 'DECIMAL' for decimal, 'STRING' for string, 'BOOLEAN' for boolean, 'DATETIME' for datetime, 'FILE' for file, 'JSON' for json and 'CATEGORICAL' for categorical.`);
            return errors;
        }
        // check possiblevalues to be not-empty if datatype is categorical
        if (fieldInput.dataType === enumDataTypes.CATEGORICAL) {
            if (fieldInput.categoricalOptions !== undefined && fieldInput.categoricalOptions !== null) {
                if (fieldInput.categoricalOptions.length === 0) {
                    errors.push(`${fieldInput.fieldId}-${fieldInput.fieldName}: possible values can't be empty if data type is categorical.`);
                    return errors;
                }
                for (let i = 0; i < fieldInput.categoricalOptions.length; i++) {
                    fieldInput.categoricalOptions[i]['id'] = uuid();
                }
            } else {
                errors.push(`${fieldInput.fieldId}-${fieldInput.fieldName}: possible values can't be empty if data type is categorical.`);
                return errors;
            }
        }
        return errors;
    }

    /**
     * Upload data clips to a study.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param data - The list of data clips.
     *
     * @return IGenericResponse - The list of objects of IGenericResponse
     */
    public async uploadData(requester: IUserWithoutToken | undefined, studyId: string, data: IDataInput[]) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        const availableDataVersions: Array<string | null> = (study.currentDataVersion === -1 ? [] : study.dataVersions.filter((__unused__el, index) => index <= study.currentDataVersion)).map(el => el.id);
        availableDataVersions.push(null);
        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, studyId);
        if (roles.length === 0) {
            throw new CoreError(enumCoreErrors.NO_PERMISSION_ERROR, enumCoreErrors.NO_PERMISSION_ERROR);
        }
        const fieldIds = [...new Set(data.map(clip => clip.fieldId))];
        const availableFields = fieldIds.length === 0 ? [] : await this.studyFieldCursor(roles, studyId, availableDataVersions, fieldIds)
            .project<UploadField>({
                '_id': 0, 'fieldId': 1, 'dataType': 1, 'verifier': 1, 'categoricalOptions.code': 1,
                'properties.name': 1, 'properties.required': 1, 'properties.verifier': 1
            }).toArray();
        const fields = new Map(availableFields.map(field => [field.fieldId, field]));
        const categoryCodes = new Map<string, Set<string>>();
        const canWrite = this.permissionCore.createEntryPermissionChecker(roles, enumDataAtomicPermissions.WRITE);

        const studyConfig = ((await this.db.collections.configs_collection.findOne({ type: enumConfigType.STUDYCONFIG, key: studyId }))?.properties ?? defaultSettings.studyConfig) as IStudyConfig;

        const response: IGenericResponse[] = [];
        let bulk = this.db.collections.data_collection.initializeUnorderedBulkOp();
        const keysThisMillisecond = new Set<string>();
        let createdTime = Date.now();
        let counter = -1; // index of the data
        for (const dataClip of data) {
            counter++;
            if (!canWrite(dataClip)) {
                response.push(makeGenericResponse(counter.toString(), false, enumCoreErrors.NO_PERMISSION_ERROR, enumCoreErrors.NO_PERMISSION_ERROR));
                continue;
            }

            const field = fields.get(dataClip.fieldId);
            if (!field) {
                response.push(makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY, `Field ${dataClip.fieldId}: Field not found`));
                continue;
            }

            /* Check value is value */
            let error: IGenericResponse | undefined = undefined;
            let parsedValue: unknown;
            if (dataClip.value.toString() === studyConfig.defaultRepresentationForMissingValue) {
                parsedValue = studyConfig.defaultRepresentationForMissingValue;
            } else {
                switch (field.dataType) {
                    case enumDataTypes.DECIMAL: {// decimal
                        if (typeof (dataClip.value) !== 'string') {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as decimal.`);
                            break;
                        }
                        if (!/^-?\d+(\.\d+)?$/.test(dataClip.value)) {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as decimal.`);
                            break;
                        }
                        parsedValue = parseFloat(dataClip.value);
                        break;
                    }
                    case enumDataTypes.INTEGER: {// integer
                        if (typeof (dataClip.value) !== 'string') {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as integer.`);
                            break;
                        }
                        if (!/^-?\d+$/.test(dataClip.value)) {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as integer.`);
                            break;
                        }
                        parsedValue = parseInt(dataClip.value, 10);
                        break;
                    }
                    case enumDataTypes.BOOLEAN: {// boolean
                        if (typeof (dataClip.value) !== 'string') {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as boolean.`);
                            break;
                        }
                        if (dataClip.value.toString().toLowerCase() === 'true' || dataClip.value.toString().toLowerCase() === 'false') {
                            parsedValue = dataClip.value.toLowerCase() === 'true';
                        } else {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as boolean.`);
                            break;
                        }
                        break;
                    }
                    case enumDataTypes.STRING: {
                        if (typeof (dataClip.value) !== 'string') {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as string.`);
                            break;
                        }
                        parsedValue = dataClip.value.toString();
                        break;
                    }
                    case enumDataTypes.DATETIME: {
                        if (typeof (dataClip.value) !== 'string') {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as date. Value for date type must be in ISO format.`);
                            break;
                        }
                        const matcher = /^(-?(?:[1-9][0-9]*)?[0-9]{4})-(1[0-2]|0[1-9])-(3[01]|0[1-9]|[12][0-9])T(2[0-3]|[01][0-9]):([0-5][0-9]):([0-5][0-9])(.[0-9]+)?(Z)?/;
                        if (!dataClip.value.match(matcher)) {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as date. Value for date type must be in ISO format.`);
                            break;
                        }
                        parsedValue = dataClip.value.toString();
                        break;
                    }
                    case enumDataTypes.JSON: {
                        parsedValue = JSON.parse(dataClip.value);
                        break;
                    }
                    case enumDataTypes.FILE: {
                        parsedValue = dataClip.value;
                        break;
                    }
                    case enumDataTypes.CATEGORICAL: {
                        if (!field.categoricalOptions) {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as categorical, possible values not defined.`);
                            break;
                        }
                        let codes = categoryCodes.get(field.fieldId);
                        if (!codes) {
                            codes = new Set(field.categoricalOptions.map(option => option.code));
                            categoryCodes.set(field.fieldId, codes);
                        }
                        const code = dataClip.value.toString();
                        if (!codes.has(code)) {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Cannot parse as categorical, value not in value list.`);
                            break;
                        } else {
                            parsedValue = code;
                        }
                        break;
                    }
                    default: {
                        error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Invalid data Type.`);
                        break;
                    }
                }
                const verifier = field.verifier;
                if (verifier && verifier.length) {
                    const resEach: boolean[] = [];
                    for (let i = 0; i < verifier.length; i++) {
                        resEach.push(true);
                        for (let j = 0; j < verifier[i].length; j++) {
                            if ((typeof parsedValue !== 'string' && typeof parsedValue !== 'number') || !this.utilsCore.validValueWithVerifier(parsedValue, verifier[i][j])) {
                                resEach[resEach.length - 1] = false;
                                break;
                            }
                        }
                    }
                    if (resEach.every(el => !el)) {
                        error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId} value ${parsedValue}: Failed to pass the verifier.`);
                    }
                }
                if (field.properties) {
                    for (const property of field.properties) {
                        if (property.required && (!dataClip.properties || dataClip.properties[property.name] === undefined)) {
                            error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId}: Property ${property.name} is required.`);
                            break;
                        }
                        if (property.verifier && dataClip.properties) {
                            const resEach: boolean[] = [];
                            for (let i = 0; i < property.verifier.length; i++) {
                                resEach.push(true);
                                for (let j = 0; j < property.verifier[i].length; j++) {
                                    if ((typeof dataClip.properties[property.name] !== 'string' && typeof dataClip.properties[property.name] !== 'number') ||
                                        !this.utilsCore.validValueWithVerifier(dataClip.properties[property.name] as string | number, property.verifier[i][j])) {
                                        resEach[resEach.length - 1] = false;
                                        break;
                                    }
                                }
                            }
                            if (resEach.every(el => !el)) {
                                error = makeGenericResponse(counter.toString(), false, enumCoreErrors.CLIENT_MALFORMED_INPUT, `Field ${dataClip.fieldId} value ${dataClip.properties[property.name]}: Property ${property.name} failed to pass the verifier.`);
                            }
                        }
                    }
                }
            }
            if (error) {
                response.push(error);
                continue;
            } else {
                response.push(makeGenericResponse(counter.toString(), true, undefined, `Field ${dataClip.fieldId} value ${dataClip.value} successfully uploaded.`));
            }

            // The unique index includes field, properties and creation time in milliseconds.
            const key = JSON.stringify([dataClip.fieldId, dataClip.properties]);
            let now = Date.now();
            while (now === createdTime && keysThisMillisecond.has(key)) {
                await new Promise(resolve => setTimeout(resolve, 1));
                now = Date.now();
            }
            if (now !== createdTime) {
                keysThisMillisecond.clear();
                createdTime = now;
            }
            keysThisMillisecond.add(key);
            bulk.insert({
                id: uuid(),
                studyId: study.id,
                fieldId: dataClip.fieldId,
                dataVersion: null,
                value: parsedValue,
                properties: dataClip.properties,
                life: {
                    createdTime,
                    createdUser: requester.id,
                    deletedTime: null,
                    deletedUser: null
                },
                metadata: {}
            });

            if (bulk.batches.length > 999) {
                await bulk.execute();
                bulk = this.db.collections.data_collection.initializeUnorderedBulkOp();
            }
        }
        if (bulk.batches.length !== 0)
            await bulk.execute();
        return response;
    }

    /**
     * Get the data of a study.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param fieldIds - The list of regular expressions of fields to return.
     * @param dataVersions - The list of data versions to return.
     * @param aggregation - The pipeline of the data aggregation.
     * @param useCache - Whether to use the cached data.
     * @param forceUpdate - Whether to force update the cache.
     *
     * @return Partial<IData>[] - The list of objects of Partial<IData>
     */
    public async getStudyData(requester: IUserWithoutToken | undefined, studyId: string, selectedFieldIds?: string[], dataVersion?: string | null | Array<string | null>, aggregation?: Record<string, Array<{ operationName: enumDataTransformationOperation, params: Record<string, unknown> }>>, useCache?: boolean, forceUpdate?: boolean, fromCold?: boolean) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        const roles = (await this.permissionCore.getRolesOfUser(requester, requester.id, studyId));
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        const config = await this.db.collections.configs_collection.findOne({ type: enumConfigType.STUDYCONFIG, key: studyId });
        if (!config) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study config not found.'
            );
        }

        let fieldIds: string[] | undefined = selectedFieldIds;
        let availableDataVersions: Array<string | null> = [];
        if (dataVersion === null) {
            availableDataVersions.push(null);
        } else if (typeof dataVersion === 'string') {
            availableDataVersions.push(dataVersion);
        } else if (Array.isArray(dataVersion)) {
            availableDataVersions.push(...dataVersion);
        } else {
            availableDataVersions = (study.currentDataVersion === -1 ? [] : study.dataVersions.filter((__unused__el, index) => index <= study.currentDataVersion)).map(el => el.id);
            availableDataVersions.push(null);
        }
        let fields: QueryField[] | undefined;
        if (!fieldIds) {
            fields = await this.readQueryFields(roles, studyId, availableDataVersions);
            fieldIds = fields.map(el => el.fieldId);
        }
        const readData = async () => {
            const availableFields = fields ?? await this.readQueryFields(roles, studyId, availableDataVersions, fieldIds);
            return this.readDataByRoles(requester, roles, studyId, availableDataVersions, fieldIds, { fields: availableFields, fromCold });
        };

        /** Check hash first */
        let hash: string;
        if (useCache) {
            hash = this.utilsCore.computeHash({
                query: 'getStudyData',
                requester: requester.id,
                studyId: studyId,
                fieldIds: fieldIds,
                dataVersion: dataVersion,
                aggregation: aggregation
            });
            const hashedInfo = await this.db.collections.cache_collection.find({ 'keyHash': hash, 'life.deletedTime': null, 'status': enumCacheStatus.INUSE }).sort({ 'life.createdTime': -1 }).limit(1).toArray();
            if (hashedInfo.length === 1 && !forceUpdate) {
                return await getJsonFileContents(this.objStore, 'cache', hashedInfo[0].uri);
            } else {
                // raw data by the permission
                const data = await readData();
                // data transformation if aggregation is provided
                const transformed = aggregation ? this.dataTransformationCore.transformationAggregate(data as unknown as IDataTransformationClipArray, aggregation) : data;
                // write to minio and cache collection
                const info = await convertToBufferAndUpload(this.fileCore, requester, { data: data });
                const newHashInfo = {
                    id: uuid(),
                    keyHash: hash,
                    uri: info.uri,
                    life: {
                        createdTime: Date.now(),
                        createdUser: requester.id,
                        deletedTime: null,
                        deletedUser: null
                    },
                    status: enumCacheStatus.INUSE,
                    keys: {
                        query: 'getStudyData',
                        requester: requester,
                        studyId: studyId,
                        fieldIds: fieldIds,
                        dataVersions: availableDataVersions,
                        aggregation: aggregation
                    },
                    type: enumCacheType.API,
                    metadata: {}
                };
                await this.db.collections.cache_collection.insertOne(newHashInfo);
                return transformed;
            }
        } else {
            // raw data by the permission
            const data = await readData();
            // data transformation if aggregation is provided
            const transformed = aggregation ? this.dataTransformationCore.transformationAggregate(data as unknown as IDataTransformationClipArray, aggregation) : data;
            return transformed;
        }
    }

    /**
     * This is a shortcut function to get the latest data of a study.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param fieldIds - The list of regular expressions of fields to return.
     * @returns
     */
    public async getDataLatest(requester: IUserWithoutToken | undefined, studyId: string, selectedFieldIds?: string[]) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        const roles = (await this.permissionCore.getRolesOfUser(requester, requester.id, studyId));
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        const config = await this.db.collections.configs_collection.findOne({ type: enumConfigType.STUDYCONFIG, key: studyId });
        if (!config) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study config not found.'
            );
        }

        const dataVersions: Array<string | null> = study.dataVersions.map(el => el.id);
        dataVersions.push(null);
        const fields = await this.readQueryFields(roles, studyId, dataVersions, selectedFieldIds);
        return this.readDataByRoles(requester, roles, studyId, dataVersions, selectedFieldIds, { fields, mode: 'latest' });
    }

    /**
     * Get the files of a study. This function reuse the getStudyData function.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param selectedFieldIds - The list of regular expressions of fields to return.
     * @param dataVersion - The list of data versions to return.
     * @returns IFile[] - The list of objects of IFile
     */
    public async getStudyFiles(requester: IUserWithoutToken | undefined, studyId: string, selectedFieldIds?: string[], dataVersion?: string | null | Array<string | null>, readable?: boolean, useCache?: boolean, forceUpdate?: boolean) {
        return this.readStudyFiles(requester, studyId, { selectedFieldIds, dataVersion, readable, useCache, forceUpdate });
    }

    public async getStudyFileNames(requester: IUserWithoutToken, studyId: string) {
        const files = await this.readStudyFiles(requester, studyId, { namesOnly: true });
        return files.map(file => file.fileName ?? '');
    }

    private async readStudyFiles(requester: IUserWithoutToken | undefined, studyId: string, options: {
        selectedFieldIds?: string[];
        dataVersion?: string | null | Array<string | null>;
        readable?: boolean;
        useCache?: boolean;
        forceUpdate?: boolean;
        namesOnly?: boolean;
    }) {
        const { selectedFieldIds, dataVersion, readable, useCache, forceUpdate, namesOnly } = options;
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        const roles = (await this.permissionCore.getRolesOfUser(requester, requester.id, studyId));
        if (roles.length === 0) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        const config = await this.db.collections.configs_collection.findOne({ type: enumConfigType.STUDYCONFIG, key: studyId });
        if (!config) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study config not found.'
            );
        }

        const readFiles = async () => {
            let availableDataVersions: Array<string | null> = [];
            if (dataVersion === null) {
                availableDataVersions.push(null);
            } else if (typeof dataVersion === 'string') {
                availableDataVersions.push(dataVersion);
            } else if (Array.isArray(dataVersion)) {
                availableDataVersions.push(...dataVersion);
            } else {
                availableDataVersions = (study.currentDataVersion === -1 ? [] : study.dataVersions.filter((__unused__el, index) => index <= study.currentDataVersion)).map(el => el.id);
                availableDataVersions.push(null);
            }
            const fields = await this.readQueryFields(roles, studyId, availableDataVersions, selectedFieldIds, 'files');
            const fileFieldIds = new Set(fields.map(field => field.fieldId));
            const fieldIds = selectedFieldIds ? selectedFieldIds.filter(id => fileFieldIds.has(id)) : [...fileFieldIds];
            if (fieldIds.length === 0) {
                return [];
            }
            const fileDataRecords = await this.readDataByRoles(requester, roles, studyId, availableDataVersions, fieldIds, { fields, mode: 'fileReferences' });
            const batchSize = 10000;
            const batches: Partial<IFile>[][] = [];
            await runQueryBatches(Math.ceil(fileDataRecords.length / batchSize), async index => {
                const i = index * batchSize;
                const batchIds = fileDataRecords.slice(i, i + batchSize).map(el => String(el.value));
                // Ask for one more than the maximum number of unique IDs so MongoDB can exhaust the cursor in the first reply.
                batches[index] = await this.db.collections.files_collection.find({ id: { $in: batchIds } }, { allowDiskUse: true, batchSize: batchIds.length + 1 })
                    .project<Partial<IFile>>(namesOnly ? { _id: 0, fileName: 1 } : {
                        '_id': 0,
                        'fileType': 0,
                        'fileCategory': 0,
                        'sharedUsers': 0,
                        'life.deletedTime': 0,
                        'life.deletedUser': 0
                    }).toArray();
            });
            const files = batches.length === 1 ? batches[0] : batches.flat();
            if (!readable) return files;

            const uploaderIds = new Set<string>();
            for (const file of files) {
                if (file.life?.createdUser) uploaderIds.add(file.life.createdUser);
            }
            if (!uploaderIds.size) return files;

            const users = await this.db.collections.users_collection.find(
                { id: { $in: [...uploaderIds] } },
                { projection: { _id: 0, id: 1, firstname: 1, lastname: 1 } }
            ).toArray();
            const names = new Map(users.map(user => [user.id, `${user.firstname} ${user.lastname}`]));
            for (const file of files) {
                if (file.life) {
                    file.life.createdUser = names.get(file.life.createdUser) ?? file.life.createdUser;
                }
            }
            return files;
        };

        if (useCache) {
            const hash = this.utilsCore.computeHash({
                query: 'getStudyFiles',
                studyId: studyId,
                roles: roles,
                fieldIds: selectedFieldIds
            });
            const hashedInfo = await this.db.collections.cache_collection.find({ 'keyHash': hash, 'life.deletedTime': null, 'status': enumCacheStatus.INUSE }).sort({ 'life.createdTime': -1 }).limit(1).toArray();
            // if hash is not found, generate the new summary and cache it
            if (forceUpdate || !hashedInfo || hashedInfo.length === 0) {
                const newFiles = await readFiles();
                const info = await convertToBufferAndUpload(this.fileCore, requester, { files: newFiles });
                await this.db.collections.cache_collection.insertOne({
                    id: uuid(),
                    keyHash: hash,
                    uri: info.uri,
                    status: enumCacheStatus.INUSE,
                    keys: {
                        query: 'getStudyFiles',
                        studyId: studyId,
                        roles: roles,
                        fieldIds: selectedFieldIds
                    },
                    type: enumCacheType.API,
                    life: {
                        createdTime: Date.now(),
                        createdUser: requester.id,
                        deletedTime: null,
                        deletedUser: null
                    },
                    metadata: {}
                });
                return newFiles;
            } else {
                return ((await getJsonFileContents(this.objStore, 'cache', hashedInfo[0].uri)) as unknown as { files: IFile[] }).files;
            }
        } else {
            return await readFiles();
        }

    }


    public async getDataByRoles(requester: IUserWithoutToken, roles: IRole[], studyId: string, dataVersions: Array<string | null>, fieldIds?: string[], fromCold?: boolean) {
        return this.readDataByRoles(requester, roles, studyId, dataVersions, fieldIds, { fromCold });
    }

    private async readDataByRoles(
        requester: IUserWithoutToken, roles: IRole[], studyId: string, dataVersions: Array<string | null>,
        fieldIds: string[] | undefined, { fields, fromCold, mode = 'data' }: { fields?: QueryField[]; fromCold?: boolean; mode?: FieldQueryMode }
    ) {
        const dbCollection = fromCold || mode === 'latest' ? this.db.collections.colddata_collection : this.db.collections.data_collection;

        const roleArr: Filter<IData>[] = [];
        for (const role of roles) {
            const permissionArr: Filter<IData>[] = [];
            for (let i = 0; i < role.dataPermissions.length; i++) {
                if (role.dataPermissions[i].fields.length === 0) {
                    continue;
                }
                const obj: Filter<IData> = {
                    fieldId: { $in: role.dataPermissions[i].fields.map(el => new RegExp(el)) }
                };
                if (role.dataPermissions[i].dataProperties) {
                    for (const key of Object.keys(role.dataPermissions[i].dataProperties)) {
                        obj[`properties.${key}`] = { $in: role.dataPermissions[i].dataProperties[key].map(el => new RegExp(el)) };
                    }
                }
                if (!role.dataPermissions[i].includeUnVersioned) {
                    obj['dataVersion'] = { $ne: null };
                }
                permissionArr.push(obj);
            }
            if (permissionArr.length === 0) {
                return [];
            }
            roleArr.push({ $or: permissionArr });
        }

        const match: Filter<IData> = {
            studyId,
            $or: [{ $or: roleArr }, { 'life.createdUser': requester.id }]
        };
        if (mode !== 'latest') match.dataVersion = { $in: dataVersions };
        const availableFields = fields ?? await this.getStudyFields(requester, studyId, dataVersions, fieldIds);
        return this.queryFieldBatches(dbCollection, match, availableFields, fieldIds, mode);
    }

    private async queryFieldBatches(collection: Collection<IData>, match: Filter<IData>, fields: QueryField[], selectedIds: string[] | undefined, mode: FieldQueryMode) {
        const latest = mode === 'latest';
        // Multi-row fields can retain one document per participant/visit in $group.
        // Keep the deletion marker until the newest row has been chosen.
        const trimMetadata = {
            _id: 0, id: 0, metadata: 0,
            ...(latest ? { life: 0, dataVersion: 0 } : { 'life.createdTime': 0, 'life.createdUser': 0, 'life.deletedUser': 0 })
        };
        const document = mode === 'fileReferences'
            ? { fieldId: '$fieldId', value: '$value', life: { deletedTime: '$life.deletedTime' } }
            : '$$ROOT';
        const available = Object.fromEntries(fields.map(field => [field.fieldId, field]));
        const ids = selectedIds ?? Object.keys(available);
        const scalarIds: string[] = [];
        const batches: Array<{ ids: string[]; groupBy: Record<string, string> }> = [];
        for (const id of new Set(ids)) {
            if (!Object.hasOwn(available, id)) continue;
            const properties = available[id].properties;
            if (!properties?.length) {
                scalarIds.push(id);
                continue;
            }
            // Keep the original group key for multi-row fields; MongoDB does not sort groups.
            const groupBy = Object.fromEntries(properties.map(({ name }) => [name, `$properties.${name}`]));
            batches.push({ ids: [id], groupBy });
        }
        for (let i = 0; i < scalarIds.length; i += FIELD_BATCH_SIZE) {
            batches.push({ ids: scalarIds.slice(i, i + FIELD_BATCH_SIZE), groupBy: { fieldId: '$fieldId' } });
        }

        const byField = new Map<string, IData[]>();
        await runQueryBatches(batches.length, async index => {
            const { ids, groupBy } = batches[index];
            const multiRow = available[ids[0]].properties?.length;
            const rows = await collection.aggregate<IData>([
                { $match: { ...match, fieldId: ids.length === 1 ? ids[0] : { $in: ids } } },
                { $sort: { 'life.createdTime': -1 } },
                // A single scalar field has only one group. Stop at its newest permitted row, even if deleted.
                ...(!multiRow && ids.length === 1 ? [{ $limit: 1 }] : []),
                ...(multiRow && mode !== 'fileReferences' ? [{ $project: trimMetadata }] : []),
                { $group: {
                    _id: groupBy,
                    latestDocument: { $first: document }
                } },
                { $replaceRoot: { newRoot: '$latestDocument' } },
                // A deleted latest row must not expose an older version.
                ...(latest ? [] : [{ $match: { 'life.deletedTime': null } }]),
                { $project: { _id: 0, id: 0, life: 0, metadata: 0, ...(latest ? { dataVersion: 0 } : {}) } }
            ], { allowDiskUse: true }).toArray();

            // A single-field batch is already grouped, even when it has many visits.
            if (ids.length === 1) {
                byField.set(ids[0], rows);
                return;
            }
            for (const row of rows) {
                const list = byField.get(row.fieldId) ?? [];
                list.push(row);
                byField.set(row.fieldId, list);
            }
        });
        if (ids.length === 1) return byField.get(ids[0]) ?? [];
        // Allocate once in request order, counting repeated selections separately.
        const count = ids.reduce((total, id) => total + (byField.get(id)?.length ?? 0), 0);
        const result = new Array<IData>(count);
        let offset = 0;
        for (const id of ids) {
            const rows = byField.get(id);
            if (!rows) continue;
            for (let i = 0; i < rows.length; i++) result[offset++] = rows[i];
        }
        return result;
    }

    public genVersioningAggregation(keys: string[], hasVersioning: boolean) {
        const aggregation: Array<{ operationName: enumDataTransformationOperation, params: unknown }> = [];
        if (!hasVersioning) {
            aggregation.push({
                operationName: enumDataTransformationOperation.FILTER, params: {
                    filters: {
                        deleted: [{
                            formula: {
                                type: enumASTNodeTypes.VARIABLE,
                                operation: null,
                                value: 'dataVersion',
                                parameter: {},
                                children: null
                            },
                            condition: enumConditionOps.GENERALISNOTNULL,
                            value: '',
                            parameters: {}
                        }]
                    }
                }
            });
        }
        if (keys.length > 0) {
            aggregation.push({ operationName: enumDataTransformationOperation.GROUP, params: { keys: keys, skipUnmatch: false } });
            aggregation.push({ operationName: enumDataTransformationOperation.LEAVEONE, params: { scoreFormula: { type: enumASTNodeTypes.VARIABLE, operator: null, value: 'life.createdTime', parameters: {}, children: null }, isDescend: true } });
            aggregation.push({
                operationName: enumDataTransformationOperation.FILTER, params: {
                    filters: {
                        deleted: [{
                            formula: {
                                type: enumASTNodeTypes.VARIABLE,
                                operation: null,
                                value: 'life.deletedTime',
                                parameter: {},
                                children: null
                            },
                            condition: enumConditionOps.GENERALISNULL,
                            value: '',
                            parameters: {}
                        }]
                    }
                }
            });
        }
        return aggregation;
    }

    /**
     * Delete data of a study. We add a deleted document in the database.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param fieldId - The id of the field.
     * @param properties - The properties.
     *
     * @return IGenreicResponse - The object of IGenericResponse.
     */
    public async deleteData(requester: IUserWithoutToken | undefined, studyId: string, fieldId: string, properties: Record<string, unknown>): Promise<IGenericResponse> {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, studyId);
        if (roles.length === 0 || roles.every(el => el.studyRole !== enumStudyRoles.STUDY_MANAGER)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        await this.permissionCore.checkFieldOrDataPermission(requester, studyId, { fieldId: fieldId, properties: properties }, enumDataAtomicPermissions.DELETE);
        await this.db.collections.data_collection.insertOne({
            id: uuid(),
            studyId: studyId,
            fieldId: fieldId,
            dataVersion: null,
            value: null,
            properties: properties,
            life: {
                createdTime: Date.now(),
                createdUser: requester.id,
                deletedTime: Date.now(),
                deletedUser: requester.id
            },
            metadata: {}
        });
        return makeGenericResponse(undefined, undefined, undefined, 'Data deleted.');
    }

    /**
     * Upload a file data.
     *
     * @param requester - The requester.
     * @param studyId - The id of the study.
     * @param file - The file to upload.
     * @param fieldId - The id of the field.
     * @param properties - The properties of the file. Need to match field properties if defined.
     *
     * @return IData
     */
    public async uploadFileData(requester: IUserWithoutToken | undefined, studyId: string, file: FileUpload, fieldId: string, properties?: string) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        if (!await this.permissionCore.hasStudyRole(requester, studyId)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }
        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }
        const fileType = (file.filename.split('.').pop() as string).toUpperCase();
        if (!Object.keys(enumFileTypes).includes(fileType)) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                `File type ${fileType} not supported.`
            );
        }
        try {
            const fileEntry = await this.fileCore.uploadFile(
                requester, studyId, null, file, enumFileTypes[fileType], enumFileCategories.STUDY_DATA_FILE, undefined, properties ? JSON.parse(properties) : undefined);
            const dataInput: IDataInput[] = [{
                fieldId: fieldId,
                value: fileEntry.id,
                properties: properties ? {
                    ...JSON.parse(properties),
                    FileName: fileEntry.fileName
                } : undefined
            }];
            const res = await this.uploadData(requester, studyId, dataInput);
            if (!res[0].successful) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_MALFORMED_INPUT,
                    res[0].description ?? 'Failed to upload file.'
                );
            }
            // invalidate the cache
            await this.db.collections.cache_collection.updateMany({ 'keys.studyId': studyId, 'keys.query': 'getStudyFiles' }, { $set: { status: enumCacheStatus.OUTDATED } });
            return fileEntry;
        } catch (error) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                `${(error as Error).message}`
            );
        }
    }

    public async uploadFileDataWithFileEntry(requester: IUserWithoutToken | undefined, studyId: string, fieldId: string, fileEntry: IFile, properties?: string) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }
        if (!await this.permissionCore.hasStudyRole(requester, studyId)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }
        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }
        try {
            const parsedProperties = properties ? JSON.parse(properties) : {};
            const dataInput: IDataInput[] = [{
                fieldId: fieldId,
                value: fileEntry.id,
                properties: parsedProperties
            }];
            const res = await this.uploadData(requester, studyId, dataInput);
            if (!res[0].successful) {
                throw new CoreError(
                    enumCoreErrors.CLIENT_MALFORMED_INPUT,
                    res[0].description ?? 'Failed to upload file.'
                );
            }
            // invalidate the cache
            await this.db.collections.cache_collection.updateMany({ 'keys.studyId': studyId, 'keys.query': 'getStudyFiles' }, { $set: { status: enumCacheStatus.OUTDATED } });
            return fileEntry;
        } catch (error) {
            throw new CoreError(
                enumCoreErrors.CLIENT_MALFORMED_INPUT,
                `${(error as Error).message}`
            );
        }
    }

    /**
     * Get the summary of a study.
     * Admins can study managers can access this function.
     *
     * @param studyId - The id of the study.
     * @param useCache - Whether to use the cached data.
     * @param forceUpdate - Whether to force update the cache.
     *
     * @return Record<string, any> - The object of Record<string, any>
     */
    public async getStudySummary(requester: IUserWithoutToken | undefined, studyId: string, useCache?: boolean, forceUpdate?: boolean) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        const roles = await this.permissionCore.getRolesOfUser(requester, requester.id, studyId);
        if (requester.type !== enumUserTypes.ADMIN && roles.every(el => el.studyRole !== enumStudyRoles.STUDY_MANAGER)) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const study = await this.db.collections.studies_collection.findOne({ 'id': studyId, 'life.deletedTime': null });
        if (!study) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Study does not exist.'
            );
        }

        const generatedSummary = async () => {
            const [
                deletes,
                numberOfUnversionedRecords,
                dataByUploaders,
                fields,
                unversionedFields,
                dataByUsers
            ] = await Promise.all([
                this.db.collections.data_collection.aggregate<{ total: number, unversioned: number }>([
                    { $match: { studyId, value: null } },
                    {
                        $group: {
                            _id: null,
                            total: { $sum: 1 },
                            unversioned: {
                                $sum: { $cond: [{ $eq: [{ $ifNull: ['$dataVersion', null] }, null] }, 1, 0] }
                            }
                        }
                    }
                ], { allowDiskUse: true }).next(),
                this.db.collections.data_collection.countDocuments({ studyId, dataVersion: null }, { allowDiskUse: true }),
                this.db.collections.data_collection.aggregate<{ userId: string, count: number }>([
                    { $match: { studyId } },
                    { $group: { _id: '$life.createdUser', count: { $sum: 1 } } },
                    { $project: { _id: 0, userId: '$_id', count: 1 } }
                ], { allowDiskUse: true }).toArray(),
                this.db.collections.field_dictionary_collection.distinct('fieldId', { studyId }),
                this.db.collections.field_dictionary_collection.distinct('fieldId', { studyId, dataVersion: null }),
                this.db.collections.log_collection.aggregate<{ userId: string, count: number }>([
                    {
                        $match: {
                            'parameters.studyId': studyId,
                            'event': { $in: ['GET_DATA_RECORDS', 'GET_STUDY_FIELDS', 'GET_STUDY', 'data.getStudyFields', 'data.getStudyData', 'data.getStudyDataLatest', 'data.getStudyFiles'] }
                        }
                    },
                    {
                        $group: {
                            _id: '$requester',
                            count: { $sum: 1 }
                        }
                    },
                    {
                        $project: {
                            _id: 0,
                            userId: '$_id',
                            count: 1
                        }
                    }
                ], { allowDiskUse: true }).toArray()
            ]);

            // Every record belongs to one uploader group, including deletes.
            const numberOfDataRecords = dataByUploaders.reduce((total, uploader) => total + uploader.count, 0);
            const numberOfDataDeletes = deletes?.total ?? 0;
            const numberOfUnversionedDeletes = deletes?.unversioned ?? 0;
            const numberOfVersionedDeletes = numberOfDataDeletes - numberOfUnversionedDeletes;
            const numberOfFields = fields.length;
            const numberOfUnversionedFields = unversionedFields.length;

            const numberOfVersionedRecords = numberOfDataRecords - numberOfUnversionedRecords;
            const numberOfDataAdds = numberOfDataRecords - numberOfDataDeletes;
            const numberOfVersionedAdds = numberOfVersionedRecords - numberOfVersionedDeletes;
            const numberOfUnversionedAdds = numberOfUnversionedRecords - numberOfUnversionedDeletes;
            const numberOfVersionedFields = numberOfFields - numberOfUnversionedFields;
            // Return the final result object
            return {
                numberOfDataRecords,
                numberOfDataAdds,
                numberOfDataDeletes,
                numberOfVersionedRecords,
                numberOfVersionedAdds,
                numberOfVersionedDeletes,
                numberOfUnversionedRecords,
                numberOfUnversionedAdds,
                numberOfUnversionedDeletes,
                numberOfFields,
                numberOfVersionedFields,
                numberOfUnversionedFields,
                dataByUploaders,
                dataByUsers
            };
        };

        if (useCache) {
            const hash = this.utilsCore.computeHash({
                query: 'getStudySummary',
                dataVersion: study.currentDataVersion,
                studyId: studyId
            });
            const hashedInfo = await this.db.collections.cache_collection.find({ 'keyHash': hash, 'life.deletedTime': null, 'status': enumCacheStatus.INUSE }).sort({ 'life.createdTime': -1 }).limit(1).toArray();
            // if hash is not found, generate the new summary and cache it
            if (forceUpdate || !hashedInfo || hashedInfo.length === 0) {
                const newStudySummary = await generatedSummary();
                const info = await convertToBufferAndUpload(this.fileCore, requester, newStudySummary);
                await this.db.collections.cache_collection.insertOne({
                    id: uuid(),
                    keyHash: hash,
                    uri: info.uri,
                    status: enumCacheStatus.INUSE,
                    keys: {
                        query: 'getStudySummary',
                        studyId: studyId
                    },
                    type: enumCacheType.API,
                    life: {
                        createdTime: Date.now(),
                        createdUser: requester.id,
                        deletedTime: null,
                        deletedUser: null
                    },
                    metadata: {}
                });
                return newStudySummary;
            } else {
                return (await getJsonFileContents(this.objStore, 'cache', hashedInfo[0].uri)) as unknown as IDataSetSummary;
            }
        } else {
            return await generatedSummary() as IDataSetSummary;
        }
    }

    /* TODO: Data Transformation */
    /* TODO: This is a placeholder in case required. */
    // public async dataTransform(fields: IField[], data: IData[], rules: any) {
    // }

    /**
     * Upload a json object as a file to minio.
     *
     * @param jsonObject - The json object.
     * @param fileName - The name of the file.
     * @param requester - The requester.
     * @returns
     */
    public async convertToBufferAndUpload(
        jsonObject: Record<string, unknown>,
        fileName: string,
        requester: IUserWithoutToken
    ): Promise<IFile> {
        // Convert the JSON object to a buffer
        const buffer = Buffer.from(JSON.stringify(jsonObject));

        // Create a readable stream from the buffer
        const createReadStream = (): Readable => {
            const stream = new Readable();
            stream.push(buffer);
            stream.push(null); // No more data
            return stream;
        };

        // Prepare the file data for upload
        const fileUpload: FileUpload = {
            createReadStream: createReadStream,
            filename: fileName,
            mimetype: 'application/json',
            encoding: 'utf-8'
        };

        // Upload the file using the provided upload function
        return this.fileCore.uploadFile(
            requester,
            null, // studyId
            null, // userId
            fileUpload, // fileUpload
            enumFileTypes.JSON,
            enumFileCategories.CACHE,
            undefined // description
        );
    }

    /**
     * Delete a file by id.
     *
     * @param requester - The requester.
     * @param fileId - The id of the file.
     * @param studyId - The study to search. Omitted by older clients.
     *
     * @returns - The object of IGenericResponse.
     */
    public async deleteFile(requester: IUserWithoutToken | undefined, fileId: string, studyId?: string) {
        const filter = studyId === undefined ? { value: fileId } : { studyId, value: fileId };
        const data = await this.db.collections.data_collection.findOne(filter, {
            projection: { _id: 0, studyId: 1, fieldId: 1, properties: 1 }
        });
        if (!data) {
            throw new CoreError(
                enumCoreErrors.CLIENT_ACTION_ON_NON_EXISTENT_ENTRY,
                'Data entry not found.'
            );
        }
        return await this.deleteData(requester, data.studyId, data.fieldId, data.properties);
    }
}
