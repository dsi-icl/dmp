import { CoreError, ILog, IUserWithoutToken, enumAPIResolver, enumCoreErrors, enumEventStatus, enumEventType, enumUserTypes } from '@itmat-broker/itmat-types';
import { DBType } from '../database/database';
import { Document, Filter } from 'mongodb';

export class LogCore {
    db: DBType;
    constructor(db: DBType) {
        this.db = db;
    }

    /**
     * Get logs.
     *
     * @param requester - The requester.
     * @param caller - The caller of the event.
     * @param type - The type of the event.
     * @param apiResolver - The resolver of the event.
     * @param event - The event.
     * @param status - The status of the event.
     * @param indexRange - The range of the indexes.
     * @param timeRange - The range of the time.
     * Note that if parameters set to null, no restrictions will be applied.
     *
     * @return ILog[]
     */
    public async getLogs(requester: IUserWithoutToken | undefined, caller?: string, type?: enumEventType[], apiResolver?: enumAPIResolver[], event?: string[], status?: enumEventStatus[], indexRange?: number[], timeRange?: number[]) {
        if (!requester) {
            throw new CoreError(
                enumCoreErrors.NOT_LOGGED_IN,
                enumCoreErrors.NOT_LOGGED_IN
            );
        }

        if (requester.type !== enumUserTypes.ADMIN) {
            throw new CoreError(
                enumCoreErrors.NO_PERMISSION_ERROR,
                enumCoreErrors.NO_PERMISSION_ERROR
            );
        }

        const filters: Filter<ILog> = {};
        if (caller) {
            filters.requester = caller;
        }
        if (type) {
            filters.type = { $in: type };
        }
        if (apiResolver) {
            filters.apiResolver = { $in: apiResolver };
        }
        if (event) {
            filters.event = { $in: event };
        }
        if (status) {
            filters.status = { $in: status };
        }
        if (timeRange) {
            filters['life.createdTime'] = {
                $gte: timeRange[0],
                $lte: timeRange[1]
            };
        }
        let logs: ILog[];
        if (indexRange) {
            logs = await this.db.collections.log_collection.find(filters).sort({ 'life.createdTime': -1 }).skip(indexRange[0]).limit(indexRange[1] - indexRange[0]).toArray();
        } else {
            logs = await this.db.collections.log_collection.find(filters).toArray();
        }
        return logs;
    }

    /**
     * Provide several statistics of the logs.
     * This function provides several statistics of the logs, which is used by the frontend.
     * Modify it as needed.
     *
     */
    public async getLogsSummary() {
        const dayMs = 86400000;
        const dayCount = 30;
        const startTime = Date.now() - dayCount * dayMs;
        const rows = this.db.collections.log_collection.aggregate<{
            _id: { event: string | null } | { requester: string | null };
            days: { dayIndex: number; count: number }[];
            count: number;
            avgTimeConsumed: number | null;
            stdDevTimeConsumed: number | null;
        }>([
            { $match: { 'life.createdTime': { $gte: startTime }, 'timeConsumed': { $ne: null } } },
            {
                $project: {
                    _id: 0,
                    timeConsumed: 1,
                    dayIndex: { $trunc: { $divide: [{ $subtract: ['$life.createdTime', startTime] }, dayMs] } },
                    series: [{ event: { $ifNull: ['$event', null] } }, { requester: { $ifNull: ['$requester', null] } }]
                }
            },
            { $unwind: '$series' },
            {
                $group: {
                    _id: { series: '$series', dayIndex: '$dayIndex' },
                    count: { $sum: 1 },
                    avgTimeConsumed: { $avg: '$timeConsumed' },
                    stdDevTimeConsumed: { $stdDevSamp: '$timeConsumed' }
                }
            },
            {
                // Each active day has equal weight, regardless of how many calls it had.
                $group: {
                    _id: '$_id.series',
                    count: { $sum: '$count' },
                    days: { $push: { dayIndex: '$_id.dayIndex', count: '$count' } },
                    avgTimeConsumed: { $avg: '$avgTimeConsumed' },
                    stdDevTimeConsumed: { $avg: '$stdDevTimeConsumed' }
                }
            },
            { $sort: { count: -1 } }
        ]);

        const eventStatistics: Document[] = [];
        const requesterStatistics: Document[] = [];
        for await (const { _id, days, ...stats } of rows) {
            const dailyCounts = Array.from({ length: dayCount }, (_, i) => ({ dayIndex: i - (dayCount - 1), count: 0 }));
            for (const { dayIndex, count } of days) {
                if (dayIndex < dailyCounts.length) dailyCounts[dayIndex].count = count;
            }
            const series = 'event' in _id ? eventStatistics : requesterStatistics;
            series.push({ ..._id, ...stats, dailyCounts });
        }
        return { eventStatistics, requesterStatistics };
    }
}

