// Differences from Ajv that allowed.ts does not excuse, because a rule wide enough to match them would hide too much.
import { expect, test } from 'vitest';
import { addFormats, Ajv, Ajv2019, Ajv2020 } from '../../src/index';
import { observe, oracle, ours, type Case } from './harness';

const [x, y] = [{ $ref: '#/$defs/x' }, { $ref: '#/$defs/y' }];
const proto = () => JSON.parse('{"__proto__": 1}');

// Each row has the behaviour here, the schema, the data, the options, the keywords that fail here, and the data afterwards if it changes.
const rows: [string, object, unknown, Case['options'], string[], unknown?][] = [
    [
        'a recursive $ref evaluates only the items that its target does',
        { properties: { a: { $ref: '#', unevaluatedItems: false } } },
        { a: [1] },
        {},
        ['unevaluatedItems']
    ],
    [
        'a recursive $ref that fails adds no unevaluatedProperties error',
        { properties: { a: { const: 1 }, b: { $ref: '#', unevaluatedProperties: false } } },
        { b: { a: 0 } },
        { allErrors: true },
        ['const']
    ],
    [
        'coercing a property name leaves the data alone',
        { propertyNames: y, $defs: { x: {}, y: { type: 'array', items: x } } },
        { a: 1 },
        { coerceTypes: 'array' },
        []
    ],
    ['a default keeps all of its properties', { properties: { a: { default: proto() } } }, {}, { useDefaults: true }, [], { a: proto() }],
    [
        'contains evaluates only the items that it matches in a coerced array',
        { type: 'array', contains: { const: 2 }, unevaluatedItems: false },
        1,
        { coerceTypes: 'array', allErrors: true },
        ['const', 'contains', 'unevaluatedItems']
    ],
    [
        'each failing pattern property is reported beside if',
        { patternProperties: { '.': { $ref: '#' } }, type: 'object', if: { unevaluatedProperties: false }, else: { minItems: 1 } },
        { a: 1, b: 1 },
        {},
        ['type', 'type']
    ],
    [
        'propertyName is set on both routes to a target',
        { propertyNames: { oneOf: [y, x] }, $defs: { x: { const: 1 }, y: { anyOf: [x] } } },
        { a: 1 },
        {},
        ['const', 'anyOf', 'const', 'oneOf', 'propertyNames']
    ],
    ['multipleOf divides in decimal', { multipleOf: 1 / 3 }, 1, {}, ['multipleOf']]
];

test.for(rows)('%s', ([, schema, data, options, keywords, after = data]) => {
    const c: Case = { dialect: 2020, schema, data: [data], options: { strict: false, ...options } };
    const got = observe(ours, c).calls[0]!;
    expect(got).not.toEqual(observe(oracle, c).calls[0]);
    expect(got.errors?.map((error: { keyword: string }) => error.keyword) ?? []).toEqual(keywords);
    expect(got.data).toEqual(after);
});

test('addFormats works on Ajv itself', () => {
    const ajv = addFormats(new oracle.Ajv({ $data: true }));
    const date = (formatMinimum: unknown) => ({ type: 'object', properties: { a: { type: 'string', format: 'date', formatMinimum } } });
    for (const schema of [date('2020-01-01'), date({ $data: '1/b' })])
        expect(['2019-01-01', '2021-01-01', 'a'].map(a => ajv.validate(schema, { a, b: '2020-01-01' }))).toEqual([false, true, false]);
});

test('a default import has the class as a property, as it does with a CommonJS module', () => {
    expect([Ajv.Ajv, Ajv2019.Ajv2019, Ajv2020.Ajv2020]).toEqual([Ajv, Ajv2019, Ajv2020]);
});
