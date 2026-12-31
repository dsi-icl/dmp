import { enumFileCategories, IFile, StudyFilesPageInput } from '@itmat-broker/itmat-types';
import type { IDatabaseCollectionConfig } from '../database/database';
import type { FileList, FileListCache } from './fileListCache';
import dayjs from 'dayjs';

type FileRow = Partial<IFile>;
type RunBatches = (count: number, query: (index: number) => Promise<void>) => Promise<void>;

export function studyFileFilter(studyId: string, ids: string[]) {
    // Older study uploads used a top-level deletion timestamp.
    return { 'id': { $in: ids }, 'studyId': { $eq: studyId }, 'fileCategory': enumFileCategories.STUDY_DATA_FILE, 'life.deletedTime': null, 'deleted': null };
}

export async function uploaderNames(db: IDatabaseCollectionConfig, files: FileRow[]) {
    const ids = new Set<string>();
    for (const file of files) {
        if (file.life?.createdUser) ids.add(file.life.createdUser);
    }
    return namesForIds(db, [...ids]);
}

async function namesForIds(db: IDatabaseCollectionConfig, ids: string[]) {
    const names = new Map(ids.map(id => [id, id]));
    if (ids.length) {
        const users = await db.users_collection.find({ id: { $in: ids } },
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
            if ((typeof value === 'number' && !/^\d{8}$/.test(text)) || /[T ]\d\d:\d\d.*(Z|[+-]\d\d:?\d\d)$/i.test(text)) {
                const date = new Date(typeof value === 'number' ? value : text);
                return Number.isNaN(date.valueOf()) ? 'NA' : dateFormat.format(date);
            }
            const date = dayjs(text);
            if (date.isValid()) return date.format('YYYY-MM-DD');
            // Same day-first fallbacks as tableColumnRender.
            const parts = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(text);
            return parts ? [parts[3], parts[2], parts[1]].join('-') : 'NA';
        }
        default: return file.life?.createdTime ?? 0;
    }
}

export async function studyFilesPage(db: IDatabaseCollectionConfig, references: () => Promise<{ value: unknown }[]>,
    input: StudyFilesPageInput, runBatches: RunBatches, cache: FileListCache, scopeKey?: string) {
    const { sortBy, statistics, timeZone = 'UTC' } = input;
    const keyword = input.search?.toLowerCase();
    const customRanking = keyword || sortBy || input.descending === false;
    const key = scopeKey && customRanking
        ? JSON.stringify([scopeKey, keyword, sortBy, input.descending, input.property, input.propertyType, timeZone])
        : scopeKey;
    const cached = key && cache.get(key);
    if (cached && (!cached.pending || !await db.files_collection.findOne(studyFileFilter(input.studyId, cached.pending), { projection: { _id: 1 } }))) {
        const previous = cached.uploaders;
        const current = previous && await namesForIds(db, [...previous.keys()]);
        if (!previous || ![...previous].some(([id, name]) => current?.get(id) !== name)) {
            const page = await hydrate(db, cached, input);
            if (page.files.length === page.expected) return { files: page.files, total: cached.ids.length, totalSize: cached.totalSize, byMonth: [], byUser: [] };
        }
    }
    // Only the unfiltered default order contains every candidate. Re-read file
    // metadata, including references that had no matching file at first load.
    const base = scopeKey && customRanking ? cache.getEntry(scopeKey) : undefined;
    const ids = base
        ? (base.list.pending ? base.list.ids.concat(base.list.pending) : base.list.ids)
        : [...new Set((await references()).map(row => String(row.value)))];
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
        batches[i] = await db.files_collection.find(studyFileFilter(input.studyId, batch), { projection, batchSize: batch.length + 1 }).toArray();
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
    const list: FileList = { ids: matches.map(match => match.id), totalSize, uploaders: names };
    const { files, expected } = await hydrate(db, list, input);
    // REST uploads may publish a reference first. Recheck unresolved IDs on hits,
    // but never issue an unbounded query for a large batch of missing documents.
    if (key && files.length === expected && ids.length - rows.length <= batchSize) {
        if (rows.length !== ids.length) {
            const resolved = new Set(rows.map(row => row.id));
            list.pending = ids.filter(id => !resolved.has(id));
        }
        cache.set(key, list, base?.expires);
    }
    return {
        files, total: matches.length, totalSize,
        byMonth: Array.from(months, ([x, y]) => ({ x, y })).sort((a, b) => a.x.localeCompare(b.x)),
        byUser: Array.from(users, ([userFullName, files]) => ({ userFullName, files }))
    };
}

async function hydrate(db: IDatabaseCollectionConfig, list: FileList, { studyId, skip, limit }: StudyFilesPageInput) {
    const pageIds = list.ids.slice(skip, skip + limit);
    const page = pageIds.length ? await db.files_collection.find(studyFileFilter(studyId, pageIds), {
        projection: { '_id': 0, 'id': 1, 'fileName': 1, 'fileSize': 1, 'hash': 1, 'properties': 1, 'life.createdTime': 1, 'life.createdUser': 1 }
    }).toArray() : [];
    const pageNames = list.uploaders ?? await uploaderNames(db, page);
    const byId = new Map(page.map(file => [file.id, file]));
    const files: FileRow[] = [];
    for (const id of pageIds) {
        const file = byId.get(id);
        if (!file) continue;
        if (file.life) file.life.createdUser = pageNames.get(file.life.createdUser) ?? file.life.createdUser;
        files.push(file);
    }
    return { files, expected: pageIds.length };
}
