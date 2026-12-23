import { describe, expect, test } from 'vitest';

import { meter, metered } from '../src/engine/meter';
import { stamping } from '../src/engine/stamp';
import { isUnique } from '../src/engine/values';
import { SchemaValidator } from '../src/provider';
import { loadCorpus } from './helpers';

const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));
const keyed = <T>(count: number, make: (i: number) => T) => Object.fromEntries(times(count, i => [`k${i}`, make(i)]));
const x = { $ref: '#/$defs/x' };
const STEPS = 'data could not be validated: validation takes too many steps (the "allowance" option of SchemaValidator raises this limit)';

function validate(schema: object, data: unknown, tier = 'shared') {
    stamping.reuse = tier === 'stamped';
    try {
        return new SchemaValidator({ eval: tier === 'generated' ? 'always' : false }).getValidator(structuredClone(schema))(data);
    } finally {
        stamping.reuse = false;
    }
}

describe('a subschema that is applied to a large value thousands of times', { timeout: 60_000 }, () => {
    const numbers = times(20_000, i => i);
    const dictionary = keyed(10_000, () => 0);
    const text = 'a'.repeat(200_000);
    const cases: [string, object, unknown][] = [
        ['items', { items: { minimum: 0 } }, numbers],
        ['uniqueItems', { uniqueItems: true }, times(10_000, a => ({ a }))],
        ['contains', { contains: { const: 19_999 } }, numbers],
        ['unevaluatedItems', { unevaluatedItems: { type: 'number' } }, numbers],
        ['const', { items: { const: [1, 2] } }, times(10_000, () => [1, 2])],
        ['additionalProperties', { additionalProperties: { type: 'number' } }, dictionary],
        ['propertyNames', { propertyNames: { minLength: 1 } }, dictionary],
        ['patternProperties', { patternProperties: { '^k': { type: 'number' } } }, dictionary],
        ['minProperties', { minProperties: 1 }, dictionary],
        ['unevaluatedProperties', { unevaluatedProperties: { type: 'number' } }, dictionary],
        ['minLength', { minLength: 200_000 }, text],
        ['format', { format: 'uri-reference' }, text],
        ['pattern', { pattern: '^[a-z]*$' }, text]
    ];

    test.each(cases)('%s is valid once, and runs out of steps when repeated', (_, keywords, data) => {
        const $defs = { x: keywords, all: { allOf: times(3000, () => x) } };
        const all = { $ref: '#/$defs/all' };
        expect(validate({ $defs, ...x }, data).valid).toBe(true);
        expect(validate({ $defs, ...all }, data).errorMessage).toBe(STEPS);
        expect(validate({ $defs, not: all }, data).errorMessage).toBe(STEPS);
        expect(validate({ $defs, if: all, then: false }, data).errorMessage).toBe(STEPS);
    });

    test.each(['stamped', 'generated'])('is not handed to %s code, which has no meter', tier => {
        const four = (name: string) => ({ allOf: times(4, () => ({ $ref: `#/$defs/${name}` })) });
        const $defs = { x: { items: { minimum: 0 } }, a: four('x'), b: four('a'), c: four('b') };
        expect(
            validate(
                { $defs, ...four('c') },
                times(500_000, () => 1),
                tier
            ).errorMessage
        ).toBe(STEPS);
    });
});

const padded = (i: number, length: number) => String(i).padStart(length, 'a');

test.each([
    ['enum', 100, { enum: times(16, i => padded(i, 11)) }, padded(15, 11)],
    ['multipleOf', 100, { multipleOf: 0.5 }, 1],
    ['properties', 6, { properties: keyed(200, () => ({ type: 'string' })) }, { other: 1 }],
    ['propertyNames', 6, { propertyNames: { minLength: 1 }, minProperties: 1 }, { other: 1 }]
])('many uses of %s on one value are still counted when code may be generated', (_, count, keywords, item) => {
    const schema = { type: 'array', items: { allOf: times(count, () => keywords) } };
    const data = times(20, () => item);
    const stepsLeft = (tier: string) => validate(schema, data, tier).valid && meter.left;
    expect(stepsLeft('shared')).toBeGreaterThan(0);
    expect(stepsLeft('generated')).toBe(stepsLeft('shared'));
});

test('a long formatMinimum counts each time it is compared', () => {
    const items = { format: 'date-time', formatMinimum: `2020-01-01T00:00:00.${'1'.repeat(100_000)}Z` };
    const data = times(10_000, () => '2021-01-01T00:00:00Z');
    expect(validate({ items }, data.slice(0, 2)).valid).toBe(true);
    expect(validate({ items }, data).errorMessage).toBe(STEPS);
});

test('long keys count when uniqueItems sorts them', () => {
    const object = (value: number) => Object.fromEntries(times(50, i => [padded(i, 8000), value]));
    const items = [object(0), object(1), ...times(12, i => i)];
    metered(() => true, items);
    const free = meter.left;
    expect(metered(() => isUnique(items), items)).toBe(true);
    expect(free - meter.left).toBeGreaterThan(100_000);
});

test('real payloads take fewer steps than their size earns', () => {
    const provider = new SchemaValidator();
    for (const { cases } of loadCorpus()) {
        for (const { schema, valid } of cases) {
            if (JSON.stringify(schema).includes('"$ref"') || valid.length === 0) continue;
            const check = provider.getValidator({ type: 'array', items: schema });
            check([]);
            const free = meter.left;
            const data = times(50, i => valid[i % valid.length]);
            expect(check(data).valid).toBe(true);
            expect(free - meter.left).toBeLessThan(2 * JSON.stringify(data).length);
        }
    }
});

test('a wide union can be applied to a long list', () => {
    const branch = (i: number) => ({
        type: 'object',
        properties: { kind: { const: `k${i}` }, size: { type: 'number' } },
        required: ['kind']
    });
    const data = times(20_000, i => ({ kind: `k${i % 40}`, size: i }));
    expect(validate({ type: 'array', items: { oneOf: times(40, branch) } }, data).valid).toBe(true);
});

test('a long list of titled choices can be applied to many rows', () => {
    const country = { type: 'string', oneOf: times(250, i => ({ const: `c${i}`, title: `Country ${i}` })) };
    const data = times(50_000, i => ({ country: `c${i % 250}` }));
    expect(validate({ type: 'array', items: { properties: { country } } }, data).valid).toBe(true);
}, 30_000);

test('long lists with unevaluatedItems are not kept level upon level', () => {
    let schema: object = { unevaluatedItems: false };
    for (let i = 0; i < 10; i++) schema = { anyOf: [{ minItems: 1 }, schema], unevaluatedItems: false };
    expect(
        validate(
            schema,
            times(300_000, () => 0)
        ).errorMessage
    ).toMatch(/too much memory/);
});

test('a metered call finds the same duplicates in a long list', () => {
    const distinct = times(300, i => [i, `${i}`, i + 0.5, 2 ** 40 + i, [i], { a: i, b: [null, true] }][i % 6]);
    const pairs: [unknown, unknown, boolean][] = [
        [0, -0, false],
        [1e300, 1e300, false],
        ['😀', '😀', false],
        [{ p: 1, q: [2] }, { q: [2], p: 1 }, false],
        [null, 'null', true],
        [-1, '-1', true],
        [[], {}, true],
        [{ p: 1, q: 2 }, { p: 2, q: 1 }, true],
        [[-1, -2], [-2, -1], true]
    ];
    for (const [first, second, unique] of pairs) {
        const items = [first, ...distinct.slice(1), second];
        expect([isUnique(items), metered(() => isUnique(items), items)]).toEqual([unique, unique]);
    }
    expect(validate({ uniqueItems: true }, [...distinct, distinct[5]]).errorMessage).toBe(
        'data must NOT have duplicate items (items ## 5 and 300 are identical)'
    );
});
