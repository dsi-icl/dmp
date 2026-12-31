/** @jest-environment node */
import { DataTransformationCore } from '../src/coreFunc/transformationCore';
import { UtilsCore } from '../src/coreFunc/utilsCore';

const core = new DataTransformationCore(new UtilsCore());
const group = (keys: string[], skipUnmatch = false) => ({ operationName: 'GROUP', params: { keys, skipUnmatch } });
const leaveOne = (isDescend: boolean) => ({
    operationName: 'LEAVEONE',
    params: { scoreFormula: { type: 'VARIABLE', value: 'score' }, isDescend }
});

test.each([[true, true], [true, false], [false, true], [false, false]])(
    'flattens properties without mutating rows (keepFlattened=%s, keepFlattenedKey=%s)',
    (keepFlattened, keepFlattenedKey) => {
        const properties = Object.freeze({ visit: 'A', value: 2, properties: 'nested' });
        const row = Object.freeze({ value: 1, properties, fieldId: 'field' });
        const params = { flattenedKey: 'properties', keepFlattened, keepFlattenedKey };
        const [result] = core.transformationCompose([row], [{ operationName: 'FLATTEN', params }]);
        expect(result).toStrictEqual({
            value: keepFlattened ? 1 : 2,
            ...(keepFlattenedKey ? { properties: keepFlattened ? properties : 'nested' } : {}),
            fieldId: 'field',
            visit: 'A'
        });
        expect(Object.keys(result)).toEqual(keepFlattenedKey ? ['value', 'properties', 'fieldId', 'visit'] : ['value', 'fieldId', 'visit']);
    }
);

test('flattens grouped arrays and leaves missing, scalar and null columns untouched', () => {
    const rows = [{ source: ['a', 'b'] }, { source: null }, { source: 'text' }, {}];
    const params = { flattenedKey: 'source', keepFlattened: true, keepFlattenedKey: false };
    const result = core.transformationCompose(rows, [group([]), { operationName: 'FLATTEN', params }]);
    expect(result).toStrictEqual([[{ 0: 'a', 1: 'b' }, ...rows.slice(1)]]);
});

test('selects a row from a group too large to pass as function arguments', () => {
    const rows = Array.from({ length: 200000 }, (_, score) => ({ score }));
    const result = core.transformationCompose(rows, [group([]), leaveOne(true)]);
    expect(result).toEqual([rows[rows.length - 1]]);
});

test('groups nested properties once and keeps missing rows separate at the end', () => {
    const first = { properties: { subject: 'A', visit: 0 } };
    const missing = { properties: { subject: 'A' } };
    const other = { properties: { subject: 'B', visit: 0 } };
    const empty = { properties: null };
    const last = { properties: { subject: 'A', visit: 0 }, score: 1 };
    const rows = [first, missing, other, empty, last, {}];
    const keys = ['properties.subject', 'properties.visit'];
    const matched = [[first, last], [other], [empty]];
    expect(core.transformationCompose(rows, [group(keys)])).toEqual([...matched, [missing], [{}]]);
    expect(core.transformationCompose(rows, [group(keys, true)])).toEqual(matched);
});

test('joins rows in group order without changing inputs or losing literal column names', () => {
    const a = { subject: '10', first: 1, shared: 'old' };
    const b = { subject: '2', first: 2 };
    const c = { subject: '10', second: 3, shared: 'new', ['__proto__']: 'column' };
    const result = core.transformationCompose([a, b, c], [group(['subject']), { operationName: 'JOIN', params: {} }]);
    expect(result).toStrictEqual([{ ...b }, { ...a, ...c }]);
    expect(result[1]).toHaveProperty('__proto__', 'column');
    expect(a).toEqual({ subject: '10', first: 1, shared: 'old' });
    expect(result[0]).not.toBe(b);
});

test.each([true, false])('selects the first tied score and preserves missing scores (descending: %s)', descending => {
    const rows = [
        { id: 'a', score: 3 }, { id: 'a', score: -1 }, { id: 'a', score: 3 }, { id: 'a', score: -1 },
        { id: 'b', score: 0 }, { id: 'b' }, { id: 'c', score: '2' }, { id: 'c', score: 2 }
    ];
    const result = core.transformationCompose(rows, [group(['id']), leaveOne(descending)]);
    expect(result[0]).toBe(rows[descending ? 0 : 1]);
    expect(result[1]).toBeUndefined();
    expect(result[2]).toBe(rows[7]);
});

test('concatenates only requested columns and expands each row with its own shared keys', () => {
    const rows = [{ id: 'a', x: 1, y: 3 }, { id: 'a', x: 2, y: 4 }, { id: 'b', x: 5, site: 'B' }];
    const concat = { operationName: 'CONCAT', params: { concatKeys: ['x', 'y'] } };
    const grouped = [group(['id']), concat];
    expect(core.transformationCompose(rows, grouped)).toStrictEqual([
        { id: 'a', x: [1, 2], y: [3, 4] }, { id: 'b', x: [5], site: 'B' }
    ]);
    const expand = { operationName: 'DECONCAT', params: { deconcatKeys: ['x', 'y'], matchMode: 'sequential' } };
    expect(core.transformationCompose(rows, [...grouped, expand])).toStrictEqual([
        [rows[0], rows[1]], [{ ...rows[2], y: undefined }]
    ]);
});

test('keeps combination order, shared columns and empty products when expanding arrays', () => {
    const rows = [{ id: 'a', x: [1, 2], y: [3, 4] }, { id: 'b', x: [], y: [5] }];
    const expand = { operationName: 'DECONCAT', params: { deconcatKeys: ['x', 'y'] } };
    expect(core.transformationCompose(rows, [expand])).toStrictEqual([[
        { id: 'a', x: 1, y: 3 }, { id: 'a', x: 1, y: 4 },
        { id: 'a', x: 2, y: 3 }, { id: 'a', x: 2, y: 4 }
    ], []]);
});

test('expands three columns in order without reusing output rows or flattening nested values', () => {
    const row = { id: 'a', x: [0, 1], y: [[2], [3]], z: [false, true] };
    const expand = { operationName: 'DECONCAT', params: { deconcatKeys: ['x', 'y', 'z'] } };
    const result = core.transformationCompose([row, { x: [1], y: [2] }, { ...row, z: [] }], [expand]);
    const expected = row.x.flatMap(x => row.y.flatMap(y => row.z.map(z => ({ id: 'a', x, y, z }))));
    expect(result).toStrictEqual([expected, [], []]);
});

test('keeps the empty selection and skips sparse entries, not explicit undefined values', () => {
    const x = new Array<number | undefined>(3);
    x[1] = undefined;
    x[2] = 2;
    const row = { id: 'a', x };
    const expand = (deconcatKeys: string[]) => ({ operationName: 'DECONCAT', params: { deconcatKeys } });
    expect(core.transformationCompose([row], [expand([])])).toStrictEqual([[row]]);
    expect(core.transformationCompose([row], [expand(['x'])])).toStrictEqual([
        [{ id: 'a', x: undefined }, { id: 'a', x: 2 }]
    ]);
});
