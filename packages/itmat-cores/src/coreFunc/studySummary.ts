import { enumJobStatus, enumJobType, IData, IDataSetSummary, IJob } from '@itmat-broker/itmat-types';
import { type Collection, MongoServerError } from 'mongodb';
import { Logger } from '@itmat-broker/itmat-commons';
import type { IDatabaseCollectionConfig } from '../database/database';

export type DataCounts = Omit<IDataSetSummary, 'numberOfFields' | 'numberOfVersionedFields' | 'numberOfUnversionedFields' | 'dataByUsers'>;

export function summaryId(studyId: string) {
    return 'study-summary:' + studyId;
}

// One durable job per study. Never clear an active lease or the last good snapshot here.
export async function scheduleStudySummary(jobs: Collection<IJob>, studyId: string, userId: string, initial = false) {
    const id = summaryId(studyId);
    const now = Date.now();
    const job = {
        'name': 'Study summary', 'type': enumJobType.STUDY_SUMMARY, 'priority': -1, 'period': null,
        'executor': null, 'data': null, 'parameters': null, 'counter': 0, 'history': [],
        'life': { createdTime: now, createdUser: userId, deletedTime: null, deletedUser: null },
        'metadata.studyId': studyId
    };
    const pending = { status: enumJobStatus.PENDING, nextExecutionTime: now };
    await jobs.updateOne({ id }, initial
        ? { $setOnInsert: { ...job, ...pending, 'metadata.revision': 1 } }
        : { $setOnInsert: job, $set: pending, $inc: { 'metadata.revision': 1 } },
    { upsert: true });
}

export async function invalidateStudySummary(jobs: Collection<IJob>, studyId: string, userId: string) {
    // A failed refresh must not turn an already-committed upload into a retry.
    try {
        await scheduleStudySummary(jobs, studyId, userId);
    } catch (error) {
        Logger.error(`Could not queue study summary for ${studyId}: ${error}`);
    }
}

async function uploaderCounts(data: Collection<IData>, studyId: string, background: boolean) {
    if (background) {
        // Only split counts for a small number of uploaders and a matching covering index.
        const indexes = await data.listIndexes().toArray().catch(error => {
            // Metadata access is optional; a new study may not even have a collection yet.
            if (error instanceof MongoServerError && (error.code === 13 || error.code === 26)) return [];
            throw error;
        });
        const index = indexes.find(i =>
            !i.hidden && !i.partialFilterExpression && !i.sparse && !i.collation &&
            JSON.stringify(i.key) === JSON.stringify({ 'studyId': 1, 'life.createdUser': 1 }));
        if (index) {
            const users = await data.aggregate<{ _id: string | null }>([
                { $match: { studyId } }, { $group: { _id: '$life.createdUser' } }, { $limit: 5 }
            ], { hint: index.name }).toArray();
            if (users.length <= 4 && users.every(user => typeof user._id === 'string' || user._id === null)) {
                return Promise.all(users.map(async ({ _id: userId }) => ({
                    userId: userId as string,
                    count: await data.countDocuments({ studyId, 'life.createdUser': userId }, { hint: index.name })
                })));
            }
        }
    }
    return data.aggregate<{ userId: string, count: number }>([
        { $match: { studyId } },
        { $group: { _id: '$life.createdUser', count: { $sum: 1 } } },
        { $project: { _id: 0, userId: '$_id', count: 1 } }
    ], { allowDiskUse: true }).toArray();
}

async function dataCounts(collections: IDatabaseCollectionConfig, studyId: string, background = false): Promise<DataCounts> {
    const [deletes, numberOfUnversionedRecords, dataByUploaders] = await Promise.all([
        collections.data_collection.aggregate<{ total: number, unversioned: number }>([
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
        collections.data_collection.countDocuments({ studyId, dataVersion: null }, { allowDiskUse: true }),
        uploaderCounts(collections.data_collection, studyId, background)
    ]);
    // Every record belongs to one uploader group, including deletes.
    const numberOfDataRecords = dataByUploaders.reduce((total, uploader) => total + uploader.count, 0);
    const numberOfDataDeletes = deletes?.total ?? 0;
    const numberOfUnversionedDeletes = deletes?.unversioned ?? 0;
    const numberOfVersionedDeletes = numberOfDataDeletes - numberOfUnversionedDeletes;
    const numberOfVersionedRecords = numberOfDataRecords - numberOfUnversionedRecords;
    const numberOfDataAdds = numberOfDataRecords - numberOfDataDeletes;
    const numberOfVersionedAdds = numberOfVersionedRecords - numberOfVersionedDeletes;
    const numberOfUnversionedAdds = numberOfUnversionedRecords - numberOfUnversionedDeletes;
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
        dataByUploaders
    };
}

export async function studySummary(collections: IDatabaseCollectionConfig, studyId: string, counts?: DataCounts) {
    const [records, fields, unversionedFields, dataByUsers] = await Promise.all([
        counts ?? dataCounts(collections, studyId),
        collections.field_dictionary_collection.distinct('fieldId', { studyId }),
        collections.field_dictionary_collection.distinct('fieldId', { studyId, dataVersion: null }),
        collections.log_collection.aggregate<{ userId: string, count: number }>([
            {
                $match: {
                    'parameters.studyId': studyId,
                    'event': { $in: ['GET_DATA_RECORDS', 'GET_STUDY_FIELDS', 'GET_STUDY', 'data.getStudyFields', 'data.getStudyData', 'data.getStudyDataLatest', 'data.getStudyFiles', 'data.getStudyFilesPage'] }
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
    return {
        ...records, numberOfFields: fields.length, numberOfUnversionedFields: unversionedFields.length,
        numberOfVersionedFields: fields.length - unversionedFields.length, dataByUsers
    };
}

export async function refreshStudySummary(collections: IDatabaseCollectionConfig, job: IJob) {
    const studyId = job.metadata['studyId'];
    if (typeof studyId !== 'string' || job.id !== summaryId(studyId)) throw new Error('Invalid study summary job');
    const counts = await dataCounts(collections, studyId, true);
    return { successful: true, result: counts };
}
