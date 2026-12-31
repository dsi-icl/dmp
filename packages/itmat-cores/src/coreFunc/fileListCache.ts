import { Logger } from '@itmat-broker/itmat-commons';
import type { IDatabaseCollectionConfig } from '../database/database';

// Standalone MongoDB has no transactions or change streams. Invalidate once per
// batch, before mutating references, and bypass the cache while any writer runs.
// A lost writer or failed cleanup leaves the study on the uncached path.
export async function withFileListWrite<T>(db: IDatabaseCollectionConfig, studyId: string, write: () => Promise<T>) {
    if (typeof studyId !== 'string' || !studyId) throw new Error('Invalid study ID.');
    const studies = db.studies_collection;
    const id = { $eq: studyId };
    const started = await studies.updateOne({ 'id': id, 'life.deletedTime': null }, {
        $inc: { 'metadata.fileListRevision': 1, 'metadata.fileListWriters': 1 }
    });
    if (!started.matchedCount) throw new Error('Cannot mark study file list as changing.');
    try {
        return await write();
    } finally {
        // A failed cleanup must not cause a committed upload to be retried.
        await studies.updateOne({ id }, { $inc: { 'metadata.fileListWriters': -1 } })
            .catch(error => Logger.error(`Could not clear file list writer for ${studyId}: ${error}`));
    }
}

export type FileList = {
    ids: string[];
    pending?: string[];
    totalSize: number;
    // A search may start matching a previously unmatched uploader after a rename.
    uploaders?: Map<string, string>;
};

const maxBytes = 32 * 1024 * 1024;
const ttl = 60_000;

export class FileListCache {
    private readonly entries = new Map<string, { list: FileList; expires: number; bytes: number }>();
    private bytes = 0;

    get(key: string) {
        return this.getEntry(key)?.list;
    }

    getEntry(key: string) {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        if (entry.expires <= Date.now()) {
            this.bytes -= entry.bytes;
            return;
        }
        this.entries.set(key, entry);
        return entry;
    }

    set(key: string, list: FileList, expires = Date.now() + ttl) {
        if (expires <= Date.now()) return;
        // Budget both the key and the retained strings, not just the number of queries.
        let bytes = 256 + key.length * 2;
        for (const id of list.ids) bytes += 48 + id.length * 2;
        for (const id of list.pending ?? []) bytes += 48 + id.length * 2;
        list.uploaders?.forEach((name, id) => { bytes += 128 + (id.length + name.length) * 2; });
        if (bytes > maxBytes) return;
        const previous = this.entries.get(key);
        if (previous) {
            this.entries.delete(key);
            this.bytes -= previous.bytes;
        }
        for (const [oldKey, entry] of this.entries) {
            if (this.entries.size < 128 && this.bytes + bytes <= maxBytes) break;
            this.entries.delete(oldKey);
            this.bytes -= entry.bytes;
        }
        this.entries.set(key, { list, bytes, expires });
        this.bytes += bytes;
    }
}
