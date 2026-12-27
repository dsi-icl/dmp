import { IAST, IValueVerifier, enumDataTransformationOperation } from '@itmat-broker/itmat-types';
import { UtilsCore } from './utilsCore';

type IDataTransformationClip = Record<string, unknown>;

type IDataTransformationClipArray = IDataTransformationClip[];

type IDataTransformationType = IDataTransformationClipArray | IDataTransformationClipArray[];

abstract class DataTransformation {
    abstract transform(data: IDataTransformationType): IDataTransformationType;
}

/**
 * Group data by keys.
 *
 * @input A[]
 * @OUTPUT A[][]
 *
 * @param keys - The keys to group by.
 * @param skipUnmatch - Whether to skip the ungrouped data.
 */
class tGrouping extends DataTransformation {
    protected keys: string[];
    protected skipUnmatch: boolean;
    protected utilsCore: UtilsCore;

    constructor(params: { keys: string[], skipUnmatch: boolean }, utilsCore: UtilsCore) {
        super();
        this.keys = params.keys;
        this.skipUnmatch = params.skipUnmatch;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationType {
        // Check input type
        if (!Array.isArray(data) || (data.length > 0 && Array.isArray(data[0]))) {
            throw new Error('Input data must be of type IDataTransformationClipArray (A[]) and not A[][]');
        }

        const paths = this.keys.map(key => key.split('.'));
        const groups: Record<string, IDataTransformationClipArray> = Object.create(null);
        const unmatched: IDataTransformationClipArray[] = [];
        for (const item of data as IDataTransformationClipArray) {
            const values: string[] = [];
            for (const path of paths) {
                const value = this.findValue(item, path);
                if (value === undefined) break;
                values.push(String(value));
            }
            if (values.length !== paths.length) {
                if (!this.skipUnmatch) unmatched.push([item]);
                continue;
            }

            const key = values.join('|');
            (groups[key] ??= []).push(item);
        }
        return Object.values(groups).concat(unmatched);
    }

    private findValue(value: unknown, path: string[]): unknown {
        for (const key of path) {
            if (value === null) return null;
            if (typeof value !== 'object') return undefined;
            value = (value as IDataTransformationClip)[key];
        }
        return value;
    }
}

/**
 * Convert or delete each value of the data. Note, by default, the execution order is: adding keys -> affine -> remove keys
 *
 * @input A[]
 * @output A[]
 *
 * @param removedKeys - Keys to remove.
 * @param addedKeyRules - Keys to add.
 * @param rules - Rules to convert the values.
 */
class tAffine extends DataTransformation {
    protected removedKeys?: string[];
    protected addedKeyRules?: Array<{ key: IAST, value: IAST }>;
    protected rules?: Record<string, IAST>;
    protected utilsCore: UtilsCore;

    constructor(params: { removedKeys: string[], rules: Record<string, IAST>, addedKeyRules: Array<{ key: IAST, value: IAST }> }, utilsCore: UtilsCore) {
        super();
        this.removedKeys = params.removedKeys;
        this.addedKeyRules = params.addedKeyRules;
        this.rules = params.rules;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationClipArray {
        if (!Array.isArray(data) || (data.length > 0 && Array.isArray(data[0]))) {
            throw new Error('Input data must be of type IDataTransformationClipArray (A[]) and not A[][]');
        }

        const affinedData: IDataTransformationClipArray = [];
        for (const item of data as IDataTransformationClipArray) {
            // Add keys
            if (this.addedKeyRules) {
                for (const pair of this.addedKeyRules) {
                    const newKey = this.utilsCore.IASTHelper(pair.key, item) as string;
                    const newValue = this.utilsCore.IASTHelper(pair.value, item);
                    item[newKey] = newValue;
                }
            }

            // Apply rules for affine transformations
            if (this.rules) {
                for (const key of Object.keys(item)) {
                    if (this.rules[key]) {
                        item[key] = this.utilsCore.IASTHelper(this.rules[key], item[key] as number | string | Record<string, unknown>);
                    }
                }
            }

            // Remove specified keys
            if (this.removedKeys) {
                for (const key of this.removedKeys) {
                    delete item[key];
                }
            }

            // Add transformed item to the result if it has keys left
            if (Object.keys(item).length > 0) {
                affinedData.push(item);
            }
        }

        return affinedData;
    }
}

/**
 * Leave one data from a group.
 *
 * @input A[][]
 * @output A[]
 *
 * @param scoreFormula - The formula to give rank of the data.
 * @param isDescend - Whether to rank in descend order.
 */
class tLeaveOne extends DataTransformation {
    protected scoreFormula: IAST;
    protected isDescend: boolean;
    protected utilsCore: UtilsCore;

    constructor(params: { scoreFormula: IAST, isDescend: boolean }, utilsCore: UtilsCore) {
        super();
        this.scoreFormula = params.scoreFormula;
        this.isDescend = params.isDescend;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationType {
        if (!Array.isArray(data) || (data.length > 0 && !Array.isArray(data[0]))) {
            throw new Error('Input data must be of type A[][] (array of arrays) and not A[]');
        }

        const mergedData: IDataTransformationClipArray = [];
        const select = this.isDescend ? Math.max : Math.min;

        for (const items of data as IDataTransformationClipArray[]) {
            let best = this.isDescend ? -Infinity : Infinity;
            let index = -1;
            for (let i = 0; i < items.length; i++) {
                const score = this.utilsCore.IASTHelper(this.scoreFormula, items[i]);
                const next = select(best, score);
                // Match indexOf's first strict match even when Math.min/max coerces a score.
                if (next !== best) index = -1;
                if (index === -1 && score === next) index = i;
                best = next;
            }
            mergedData.push(items[index]);
        }
        return mergedData;
    }
}

class tJoin extends DataTransformation {
    protected reservedKeys: string[];
    protected utilsCore: UtilsCore;

    constructor(params: { reservedKeys: string[] }, utilsCore: UtilsCore) {
        super();
        this.reservedKeys = params.reservedKeys;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationClipArray {
        if (!Array.isArray(data) || (data.length > 0 && !Array.isArray(data[0]))) {
            throw new Error('Input data must be of type A[][] (array of arrays) and not A[]');
        }

        const joinedData: IDataTransformationClipArray = [];
        for (const items of data as IDataTransformationClipArray[]) {
            // Accumulate literal column names, then copy the completed row only once.
            const obj: IDataTransformationClip = Object.create(null);
            for (const item of items) {
                Object.assign(obj, item);
            }
            joinedData.push({ ...obj });
        }
        return joinedData;
    }
}

class tConcat extends DataTransformation {
    protected concatKeys: Set<string>;
    protected utilsCore: UtilsCore;

    constructor(params: { concatKeys: string[] }, utilsCore: UtilsCore) {
        super();
        this.concatKeys = new Set(params.concatKeys);
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationClipArray {
        if (!Array.isArray(data) || (data.length > 0 && !Array.isArray(data[0]))) {
            throw new Error('Input data must be of type A[][] (array of arrays) and not A[]');
        }

        const results: IDataTransformationClipArray = [];
        data.forEach(array => {
            const result: IDataTransformationClip = {};

            array.forEach((item: IDataTransformationClip) => {
                Object.keys(item).forEach(key => {
                    if (this.concatKeys.has(key)) {
                        if (!result[key]) {
                            result[key] = [];
                        }
                        (result[key] as unknown[]).push(item[key]);
                    } else {
                        if (!result[key]) {
                            result[key] = item[key];
                        }
                    }
                });
            });

            results.push(result);
        });

        return results;
    }
}

/**
 * Deconcat values into an array.
 *
 * @input A[]
 * @output A[][]
 */
class tDeconcat extends DataTransformation {
    protected deconcatKeys: string[];
    protected matchMode: 'combinations' | 'sequential';
    protected utilsCore: UtilsCore;

    constructor(params: { deconcatKeys: string[], matchMode?: 'combinations' | 'sequential' }, utilsCore: UtilsCore) {
        super();
        this.deconcatKeys = params.deconcatKeys;
        this.matchMode = params.matchMode || 'combinations';
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationClipArray): IDataTransformationClipArray[] {
        const results: IDataTransformationClipArray[] = [];
        const selected = new Set(this.deconcatKeys);

        data.forEach((item: IDataTransformationClip) => {
            const subResults: IDataTransformationClip[] = [];
            const sharedKeys = Object.keys(item).filter(key => !selected.has(key));
            const arrays = this.deconcatKeys.map(key => item[key] as unknown[] || []);

            if (this.matchMode === 'combinations') {
                for (const choices of arrays) {
                    if (!Array.isArray(choices)) throw new TypeError('Combination columns must be arrays.');
                    if (choices.length === 0) {
                        results.push([]);
                        return;
                    }
                }
                // Walk one combination at a time, varying the last column fastest.
                const values: unknown[] = [];
                const indices = arrays.map(() => 0);
                let column = 0;
                while (column >= 0) {
                    if (column === arrays.length) {
                        subResults.push(this.createDeconcatObject(item, sharedKeys, values));
                        column--;
                        continue;
                    }
                    const choices = arrays[column];
                    if (indices[column] >= choices.length) {
                        indices[column] = 0;
                        column--;
                    } else {
                        const index = indices[column]++;
                        if (!(index in choices)) continue;
                        values[column] = choices[index];
                        column++;
                    }
                }
            } else if (this.matchMode === 'sequential') {
                const maxLength = arrays.reduce((max, values) => Math.max(max, values.length || 0), 0);

                for (let i = 0; i < maxLength; i++) {
                    const sequentialValues = arrays.map(values => values[i]);
                    const newObj = this.createDeconcatObject(item, sharedKeys, sequentialValues);
                    subResults.push(newObj);
                }
            }

            results.push(subResults);
        });

        return results;
    }

    private createDeconcatObject(item: IDataTransformationClip, sharedKeys: string[], values: unknown[]): IDataTransformationClip {
        const newObj: IDataTransformationClip = {};

        this.deconcatKeys.forEach((key, index) => {
            newObj[key] = values[index];
        });

        for (const key of sharedKeys) {
            newObj[key] = item[key];
        }

        return newObj;
    }
}
/**
 * Filter the data.
 *
 * @input A[] | A[][]
 * @output A[] | A[][]
 */
class tFilter extends DataTransformation {
    protected filters: Record<string, IValueVerifier[]>;
    protected utilsCore: UtilsCore;

    constructor(params: { filters: Record<string, IValueVerifier[]> }, utilsCore: UtilsCore) {
        super();
        this.filters = params.filters;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationType {
        if (Array.isArray(data) && data.length && Array.isArray(data[0])) {
            return (data as IDataTransformationClipArray[]).map(subArray =>
                subArray.filter(item => this.isValidItem(item))
            );
        } else {
            return (data as IDataTransformationClipArray).filter(item => this.isValidItem(item));
        }
    }

    private isValidItem(data: IDataTransformationClip): boolean {
        const x = Object.keys(this.filters).some(key => {
            return this.filters[key].every(el => {
                return (this.utilsCore.validValueWithVerifier(data as number | string | IDataTransformationClip, el));
            });
        });
        return x;
    }
}

/**
 * Count the data. This should be used after grouping.
 *
 * @input A[][]
 * @output { count: ..., ...}[]
 */
class tCount extends DataTransformation {
    protected addedKeyRules?: Array<{ key: IAST, value: IAST }>;
    protected utilsCore: UtilsCore;

    constructor(params: { addedKeyRules: Array<{ key: IAST, value: IAST }> }, utilsCore: UtilsCore) {
        super();
        this.addedKeyRules = params.addedKeyRules;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationClipArray {
        if (!Array.isArray(data) || (data.length > 0 && !Array.isArray(data[0]))) {
            throw new Error('Input data must be of type A[][] (array of arrays) and not A[]');
        }
        const mergerArrays: IDataTransformationClipArray = [];
        for (const group of data as IDataTransformationClipArray[]) {
            const item: IDataTransformationClip = { count: group.length };
            if (this.addedKeyRules) {
                for (const pair of this.addedKeyRules) {
                    item[this.utilsCore.IASTHelper(pair.key, group[0]) as string] = this.utilsCore.IASTHelper(pair.value, group[0]);
                }
            }
            mergerArrays.push(item);
        }
        return mergerArrays;
    }
}

/**
 * Split a data into multiple data.
 *
 * @input A[]
 * @output A[][]
 *
 * @param sharedKeys - The kyes to kept in the new data.
 * @param targetKeyGroups - The keys to add with the shared keys.
 */
class tDegroup extends DataTransformation {
    protected sharedKeys: string[];
    protected targetKeyGroups: string[][];
    protected utilsCore: UtilsCore;

    constructor(params: { sharedKeys: string[], targetKeyGroups: string[][] }, utilsCore: UtilsCore) {
        super();
        this.sharedKeys = params.sharedKeys;
        this.targetKeyGroups = params.targetKeyGroups;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationClipArray[] {
        if (!Array.isArray(data) || (data.length > 0 && Array.isArray(data[0]))) {
            throw new Error('Input data must be of type IDataTransformationClipArray (A[]) and not A[][]');
        }

        const splitData: IDataTransformationClipArray[] = [];
        for (const item of data as IDataTransformationClipArray) {
            const saved: IDataTransformationClipArray = [];
            for (let i = 0; i < this.targetKeyGroups.length; i++) {
                const obj: IDataTransformationClip = {};
                for (const key of this.sharedKeys) {
                    obj[key] = item[key];
                }
                for (const key of this.targetKeyGroups[i]) {
                    obj[key] = item[key];
                }
                saved.push(obj);
            }
            splitData.push(saved);
        }
        return splitData;
    }
}
/**
 * Flatten an object. Keys within the object will be keys in the data clip.
 *
 * @input A[] | A[][]
 * @output A[] | A[][]
 *
 * @param keepFlattened - Whether to keep the values from the object if conflicts.
 * @param flattenedKey - The key to flatten.
 * @param keepFlattenedKey - Whether to keep the flattened key.
 */
class tFlatten extends DataTransformation {
    protected keepFlattened: boolean;
    protected flattenedKey: string;
    protected keepFlattenedKey: boolean;
    protected utilsCore: UtilsCore;

    constructor(params: { keepFlattened: boolean, flattenedKey: string, keepFlattenedKey: boolean }, utilsCore: UtilsCore) {
        super();
        this.keepFlattened = params.keepFlattened;
        this.flattenedKey = params.flattenedKey;
        this.keepFlattenedKey = params.keepFlattenedKey;
        this.utilsCore = utilsCore;
    }

    transform(data: IDataTransformationType): IDataTransformationType {
        if (Array.isArray(data) && data.length > 0 && Array.isArray(data[0])) {
            return (data as IDataTransformationClipArray[]).map(group => group.map(item => this.flattenItem(item)));
        } else if (Array.isArray(data)) {
            return (data as IDataTransformationClipArray).map(item => this.flattenItem(item));
        } else {
            throw new Error('Invalid input format for tFlatten transform.');
        }
    }

    private flattenItem(item: IDataTransformationClip): IDataTransformationClip {
        const objectToFlatten = item[this.flattenedKey];
        if (typeof objectToFlatten !== 'object' || objectToFlatten === null) {
            return item;
        }

        // Omit the source while copying instead of deleting a property on every output row.
        let flattenedItem: IDataTransformationClip;
        if (this.keepFlattenedKey) {
            flattenedItem = { ...item };
        } else {
            const { [this.flattenedKey]: __unused__source, ...rest } = item;
            flattenedItem = rest;
        }

        for (const key in objectToFlatten) {
            if (!this.keepFlattenedKey && key === this.flattenedKey) continue;
            if (!this.keepFlattened || !(key in item)) {
                flattenedItem[key] = objectToFlatten[key];
            }
        }

        return flattenedItem;
    }
}




export class DataTransformationCore {
    protected utilsCore: UtilsCore;
    constructor(utilsCore: UtilsCore) {
        this.utilsCore = utilsCore;
    }

    public transformationRegistry = {
        GROUP: tGrouping,
        AFFINE: tAffine,
        LEAVEONE: tLeaveOne,
        CONCAT: tConcat,
        DECONCAT: tDeconcat,
        JOIN: tJoin,
        DEGROUP: tDegroup,
        FILTER: tFilter,
        FLATTEN: tFlatten,
        COUNT: tCount
    };

    public transformationCompose(data: IDataTransformationClipArray, transformations: Array<{ operationName: string, params: unknown }>): IDataTransformationType {
        return transformations.reduce((currentData, transformation) => {
            const TransformationClass = this.transformationRegistry[transformation.operationName];

            if (!TransformationClass) {
                throw new Error(`Transformation ${transformation.operationName} is not registered.`);
            }

            const instance = new TransformationClass(transformation.params, this.utilsCore);
            return instance.transform(currentData);
        }, data);
    }

    public transformationAggregate(
        data: IDataTransformationClipArray,
        transformationsAgg: Record<string, Array<{ operationName: enumDataTransformationOperation, params: unknown }>>
    ): Record<string, IDataTransformationClipArray | IDataTransformationClipArray[]> {
        if (!transformationsAgg || Object.keys(transformationsAgg).length === 0) {
            return { raw: data };
        }

        const aggregation: Record<string, IDataTransformationClipArray | IDataTransformationClipArray[]> = {};
        for (const key of Object.keys(transformationsAgg)) {
            const transformedData = this.transformationCompose(data, transformationsAgg[key]);

            // Ensure the final result is always a flat array
            // aggregation[key] = this.flattenArray(transformedData);
            aggregation[key] = transformedData;
        }
        return aggregation;
    }

    private flattenArray(data: IDataTransformationType): IDataTransformationClipArray {
        if (Array.isArray(data) && Array.isArray(data[0])) {
            return (data as IDataTransformationClipArray[]).flat();
        }
        return data as IDataTransformationClipArray;
    }
}

/**
 * Examples of data transformation
 1. Generate a simplified version of data:
  {
  "aggregation": {
    "device": [
      {
        "params": {
          "keys": [
            "properties.Device Type",
            "properties.Participant ID",
            "properties.Device ID",
            "properties.End Date",
            "properties.Start Date"
          ],
          "skipUnmatch": true
        },
        "operationName": "Group"
      },
      {
        "params": {
          "scoreFormula": {
            "operator": null,
            "type": "VARIABLE",
            "value": "life.createdTime",
            "children": null,
            "parameters": {}
          },
          "isDescend": true
        },
        "operationName": "LeaveOne"
      },
      {
        "operationName": "Filter",
        "params": {
          "filters": {
            "deleted": {
              "formula": {
                "value": "life.deletedTime",
                "operation": null,
                "type": "VARIABLE",
                "parameter": {},
                "children": null
              },
              "value": "",
              "condition": "general:=null",
              "parameters": {}
            }
          }
        }
      },
      {
        "operationName": "Affine",
        "params": {
          "removedKeys": [
            "_id",
            "id",
            "studyId",
            "dataVersion",
            "life",
            "metadata"
          ],
          "addedKeyRules": [],
          "rules": {}
        }
      }
    ],
    "clinical": [
      {
        "operationName": "Group",
        "params": {
          "keys": [
            "properties.Visit ID",
            "properties.Participant ID",
            "fieldId"
          ],
          "skipUnmatch": true
        }
      },
      {
        "operationName": "LeaveOne",
        "params": {
          "scoreFormula": {
            "operator": null,
            "children": null,
            "type": "VARIABLE",
            "value": "life.createdTime",
            "parameters": {}
          },
          "isDescend": true
        }
      },
      {
        "params": {
          "filters": {
            "deleted": {
              "parameters": {},
              "value": "",
              "condition": "general:=null",
              "formula": {
                "parameter": {},
                "value": "life.deletedTime",
                "operation": null,
                "children": null,
                "type": "VARIABLE"
              }
            }
          }
        },
        "operationName": "Filter"
      },
      {
        "operationName": "Affine",
        "params": {
          "removedKeys": [
            "_id",
            "id",
            "studyId",
            "dataVersion",
            "life",
            "metadata"
          ],
          "addedKeyRules": [],
          "rules": {}
        }
      },
      {
        "operationName": "Flatten",
        "params": {
          "keepFlattened": true,
          "flattenedKey": "properties",
          "keepFlattenedKey": false
        }
      },
      {
        "operationName": "Affine",
        "params": {
          "removedKeys": [
            "fieldId",
            "value"
          ],
          "addedKeyRules": [
            {
              "key": {
                "type": "VARIABLE",
                "operator": null,
                "value": "fieldId",
                "parameters": {},
                "children": null
              },
              "value": {
                "type": "VARIABLE",
                "operator": null,
                "value": "value",
                "parameters": {},
                "children": null
              }
            }
          ],
          "rules": {}
        }
      },
      {
        "operationName": "Group",
        "params": {
          "keys": [
            "Participant ID",
            "Visit ID"
          ],
          "skipUnMatch": false
        }
      },
      {
        "operationName": "Join",
        "params": {
          "reservedKeys": [
            "Participant ID",
            "Visit ID"
          ]
        }
      }
    ]
  },
  "useCache": false,
  "studyId": "96f17282-e0a3-43d3-8f38-326949b786ef",
  "versionId": null,
  "forceUpdate": false
}

 2. Generate data standardization pipeline:

 */
