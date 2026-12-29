import { IFile, StudyFilesPageInput } from '@itmat-broker/itmat-types';
import type { IDatabaseCollectionConfig } from '../database/database';
import dayjs from 'dayjs';

type FileRow = Partial<IFile>;
type RunBatches = (count: number, query: (index: number) => Promise<void>) => Promise<void>;

export async function uploaderNames(db: IDatabaseCollectionConfig, files: FileRow[]) {
    const ids = new Set<string>();
    for (const file of files) {
        if (file.life?.createdUser) ids.add(file.life.createdUser);
    }
    const names = new Map<string, string>();
    if (ids.size) {
        const users = await db.users_collection.find({ id: { $in: [...ids] } },
            { projection: { _id: 0, id: 1, firstname: 1, lastname: 1 } }).toArray();
        for (const user of users) names.set(user.id, `${user.firstname} ${user.lastname}`);
    }
    return names;
}

function sortValue(file: FileRow, input: StudyFilesPageInput, dateFormat?: Intl.DateTimeFormat) {
    switch (input.sortBy) {
        case 'fileSize': return Number(file.fileSize) || 0;
        case 'fileName': return file.fileName?.toLowerCase() ?? '';
        case 'property': {
            const value = file.properties?.[input.property ?? ''];
            if (!dateFormat) return String(value ?? 'NA').toLowerCase();
            if (!value) return 'NA';
            // Calendar dates (including YYYYMMDD) have no offset. Instants follow the viewer's time zone.
            const text = String(value);
            if ((typeof value === 'number' && !/^\d{8}$/.test(text)) || /T.*(Z|[+-]\d\d:?\d\d)$/i.test(text)) {
                const date = new Date(typeof value === 'number' ? value : text);
                return Number.isNaN(date.valueOf()) ? 'NA' : dateFormat.format(date);
            }
            const date = dayjs(text);
            return date.isValid() ? date.format('YYYY-MM-DD') : 'NA';
        }
        default: return file.life?.createdTime ?? 0;
    }
}

export async function studyFilesPage(db: IDatabaseCollectionConfig, ids: string[], input: StudyFilesPageInput, runBatches: RunBatches) {
    const { skip, limit, sortBy, statistics, timeZone = 'UTC' } = input;
    const keyword = input.search?.toLowerCase();
    // Rank lightweight rows across ALL authorized batches before hydrating just one page.
    const projection = {
        '_id': 0, 'id': 1, 'fileSize': 1, 'life.createdTime': 1,
        ...(statistics || keyword ? { 'life.createdUser': 1 } : {}),
        ...(keyword || sortBy === 'fileName' ? { fileName: 1 } : {}),
        ...(keyword || sortBy === 'property' ? { properties: 1 } : {})
    };
    const batches: IFile[][] = [];
    const batchSize = 10000;
    await runBatches(Math.ceil(ids.length / batchSize), async i => {
        const batch = ids.slice(i * batchSize, (i + 1) * batchSize);
        batches[i] = await db.files_collection.find({ id: { $in: batch } }, { projection, batchSize: batch.length + 1 }).toArray();
    });
    const rows = batches.flat();
    const names = keyword || statistics ? await uploaderNames(db, rows) : undefined;
    const months = new Map<string, number>();
    const users = new Map<string, number>();
    const monthFormat = statistics ? new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', timeZone }) : undefined;
    const dateFormat = sortBy === 'property' && input.propertyType === 'TIME'
        ? new Intl.DateTimeFormat('sv-SE', { timeZone }) : undefined;

    const matches: { id: string; time: number; value: string | number }[] = [];
    let totalSize = 0;
    for (const row of rows) {
        const id = row.life?.createdUser ?? '';
        const user = names?.get(id) ?? id;
        if (keyword && !row.fileName?.toLowerCase().includes(keyword) && !user.toLowerCase().includes(keyword) &&
            !Object.values(row.properties ?? {}).some(v => String(v).toLowerCase().includes(keyword))) continue;
        const time = row.life?.createdTime ?? 0;
        if (monthFormat) {
            if (time) {
                const month = monthFormat.format(time);
                months.set(month, (months.get(month) ?? 0) + 1);
            }
            const uploader = user || 'Unknown User';
            users.set(uploader, (users.get(uploader) ?? 0) + 1);
        }
        totalSize += Number(row.fileSize) || 0;
        matches.push({ id: row.id, time, value: sortValue(row, input, dateFormat) });
    }

    const direction = (input.descending ?? (!sortBy || sortBy === 'uploadedTime')) ? -1 : 1;
    matches.sort((a, b) => a.value < b.value ? -direction : a.value > b.value ? direction :
        b.time - a.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const pageIds = matches.slice(skip, skip + limit).map(match => match.id);
    const page = pageIds.length ? await db.files_collection.find({ id: { $in: pageIds } }, {
        projection: { '_id': 0, 'id': 1, 'fileName': 1, 'fileSize': 1, 'hash': 1, 'properties': 1, 'life.createdTime': 1, 'life.createdUser': 1 }
    }).toArray() : [];
    const pageNames = names ?? await uploaderNames(db, page);
    const byId = new Map(page.map(file => [file.id, file]));
    const files: FileRow[] = [];
    for (const id of pageIds) {
        const file = byId.get(id);
        if (!file) continue;
        if (file.life) file.life.createdUser = pageNames.get(file.life.createdUser) ?? file.life.createdUser;
        files.push(file);
    }
    return {
        files, total: matches.length, totalSize,
        byMonth: Array.from(months, ([x, y]) => ({ x, y })).sort((a, b) => a.x.localeCompare(b.x)),
        byUser: Array.from(users, ([userFullName, files]) => ({ userFullName, files }))
    };
}
