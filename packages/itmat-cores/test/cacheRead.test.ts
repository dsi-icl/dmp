/** @jest-environment node */
import { Readable } from 'node:stream';
import { ObjectStore } from '@itmat-broker/itmat-commons';
import { getJsonFileContents } from '../src/utils/cache';

async function readCache(stream: Readable) {
    const store = new ObjectStore();
    jest.spyOn(store, 'downloadFile').mockResolvedValue(stream);
    return getJsonFileContents(store, 'bucket', 'cache.json');
}

test('uses a single cache buffer without concatenating it', async () => {
    const data = Buffer.from('{"value":42}');
    const stream = Readable.from([data]);
    const concat = jest.spyOn(Buffer, 'concat');
    try {
        const result = await readCache(stream);
        expect(concat).not.toHaveBeenCalledWith([data]);
        expect(result).toEqual({ value: 42 });
    } finally {
        concat.mockRestore();
    }
});

test('decodes UTF-8 characters split across cache chunks', async () => {
    const data = { label: 'café 🧪' };
    const bytes = Buffer.from(JSON.stringify(data));
    const chunks = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
    await expect(readCache(Readable.from(chunks))).resolves.toEqual(data);
});

test.each(['{"missing":', '\uFEFF{}'])('rejects invalid or BOM-prefixed JSON (case %#)', async text => {
    await expect(readCache(Readable.from([Buffer.from(text)]))).rejects.toThrow('Failed to fetch and parse JSON file.');
});

test('reports an interrupted download even after receiving valid JSON', async () => {
    function* interrupted() {
        yield Buffer.from('{}');
        throw new Error('Connection lost');
    }
    await expect(readCache(Readable.from(interrupted()))).rejects.toThrow('Failed to fetch and parse JSON file.');
});
