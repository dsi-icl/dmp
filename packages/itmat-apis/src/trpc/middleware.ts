import { enumAPIResolver, enumEventStatus, enumEventType } from '@itmat-broker/itmat-types';
import { v4 as uuid } from 'uuid';

export const tRPCBaseProcedureMilldeware = (async (db, opts) => {
    const startTime = Date.now();

    const result = await opts.next();

    const executionTime = Date.now() - startTime;
    // tRPC has already decoded each query. Never log mutation bodies or free-text file searches.
    const apiParams = opts.type === 'query' ? { ...opts.rawInput } : {};
    if (opts.path === 'data.getStudyFilesPage') delete apiParams.search;

    let errorMessage: string | undefined = undefined;

    if ('error' in result) {
        errorMessage = result.error.message;
    }

    await db.collections.log_collection.insertOne({
        id: uuid(),
        requester: opts.ctx.req.user?.id ?? 'NA',
        type: enumEventType.API_LOG,
        apiResolver: enumAPIResolver.tRPC,
        event: opts.path,
        parameters: apiParams,
        status: errorMessage ? enumEventStatus.FAIL : enumEventStatus.SUCCESS,
        errors: errorMessage,
        timeConsumed: executionTime,
        life: {
            createdTime: Date.now(),
            createdUser: opts.ctx.req.user?.id ?? 'NA',
            deletedTime: null,
            deletedUser: null
        },
        metadata: {
            startTime: startTime,
            endTime: startTime + executionTime
        }
    });

    return result;
});
