import { IField, IStandardization, IStudy, StandardizationRuleSource } from '@itmat-broker/itmat-types';
import { dataGrouping, standardize } from '../src/utils/query';

const study = { id: 'study' } as IStudy;
const fields = [{ fieldId: 'score' } as IField];

function rule(path: string[]): IStandardization {
    return {
        id: 'standardization',
        studyId: study.id,
        type: 'test',
        dataVersion: null,
        metadata: {},
        life: { createdTime: 0, createdUser: 'owner', deletedTime: null, deletedUser: null },
        field: ['$score'],
        path,
        stdRules: [{ id: 'rule', source: StandardizationRuleSource.data, entry: 'value', parameter: [] }]
    };
}

test.each(['rows', 'toString', 'constructor'])('standardizes rows under the literal key %s', key => {
    const data = { subject: { visit: { score: 'abc' } } };
    const result = standardize(study, fields, data, [rule(['m_subjectId', 'm_visitId', key])]);
    expect(result).toEqual({ subject: { visit: { [key]: [{ value: 'abc' }] } } });
});

test('joins matching rows and keeps distinct values', () => {
    const data = { subject: { a: { score: 1 }, b: { score: 1 }, c: { score: 2 } } };
    const result = standardize(study, fields, data, [{ ...rule(['rows']), joinByKeys: ['value'] }]);
    expect(result).toEqual({ rows: [{ value: 1 }, { value: 2 }] });
});

test('keeps nested subject and visit names as data keys', () => {
    const data = { constructor: { toString: { score: 1 } } };
    const result = standardize(study, fields, data, [rule(['m_subjectId', 'm_visitId', 'rows'])]);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ constructor: { toString: { rows: [{ value: 1 }] } } });
});

test('groups fields and visits by literal name and counts missing values', () => {
    const data = { a: { toString: { constructor: 'abc' } }, b: { toString: { constructor: '99999' } } };
    expect(dataGrouping(data, 'grouped')).toEqual({
        constructor: { toString: { totalNumOfRecords: 2, validNumOfRecords: 1, data: ['abc', '99999'] } }
    });
});
