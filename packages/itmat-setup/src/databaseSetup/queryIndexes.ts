import type { Db, IndexDescription } from 'mongodb';

export const queryIndexes = {
    jobs_collection: {
        name: 'dmp_pending_jobs',
        key: { status: 1, priority: -1, nextExecutionTime: 1 },
        partialFilterExpression: { status: 'PENDING' }
    },
    roles_collection: {
        name: 'dmp_active_user_roles',
        key: { users: 1, studyId: 1 },
        partialFilterExpression: { 'life.deletedTime': null }
    },
    log_collection: {
        name: 'dmp_study_log_counts',
        key: { 'parameters.studyId': 1, 'event': 1, 'requester': 1 },
        partialFilterExpression: { 'parameters.studyId': { $exists: true } }
    }
} satisfies Record<string, IndexDescription>;

// Existing installations must never run the destructive database initializer to add indexes.
export async function addQueryIndex(db: Db, collectionName: string, target: keyof typeof queryIndexes) {
    const collection = db.collection(collectionName);
    const index = queryIndexes[target];
    // listIndexes fails for an absent collection instead of implicitly creating it.
    const existing = await collection.listIndexes().toArray();
    if (existing.some(other => other.name !== index.name && JSON.stringify(other.key) === JSON.stringify(index.key))) {
        throw new Error(`Review the existing index with the same keys on ${collectionName} before proceeding.`);
    }
    await collection.createIndexes([index]);
}
