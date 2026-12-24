import { describe, expect, test } from 'vitest';

import { Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';

const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));
const parsed = (value: unknown) => JSON.parse(JSON.stringify(value));
const validate = (schema: object, data: unknown) => new SchemaValidator({ eval: false }).getValidator(parsed(schema))(parsed(data));

describe('a long list is valid against', () => {
    const variant = (i: number) => ({
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' }, at: { type: 'string', format: 'date-time' }, type: { const: `e${i}` } },
        required: ['id', 'at', 'type']
    });
    const event = (i: number) => ({ id: '123e4567-e89b-42d3-a456-426614174000', at: '2024-12-28T10:11:12Z', type: `e${i}` });

    test.each([
        ['a union whose tag comes last', { oneOf: times(80, variant) }, 20_000, (i: number) => event(i % 80)],
        ['such a union or null', { anyOf: [{ oneOf: times(25, variant) }, { type: 'null' }] }, 70_000, (i: number) => event(i % 25)],
        ['a union of literals', { anyOf: times(100, i => ({ const: `c${i}` })) }, 500_000, (i: number) => `c${i % 100}`],
        ['a long enum of numbers', { enum: times(5000, i => i) }, 200_000, (i: number) => i % 5000]
    ])('%s', (_, items, count, item) => {
        expect(validate({ items }, times<unknown>(count, item)).errorMessage).toBeUndefined();
    });
});

test('choosing among branches by a literal changes no verdict', () => {
    let seed = 1;
    const below = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const pick = <T>(values: T[]) => values[below(values.length)]!;
    const literal = () => pick<unknown>(['a', 'b', 'c', '', '1', '#1', '!1', 1, 0, -0, 0.5, true, null, [1], {}]);
    const literals = (): object =>
        pick([{ const: literal() }, { const: literal() }, { enum: times(1 + below(5), literal) }, { $ref: '#/$defs/a' }]);
    const tagged = (): object => ({
        properties: { [pick(['t', 't', 't', 'u', 'constructor'])]: literals() },
        ...pick([{}, { required: ['t'] }])
    });
    const value = () =>
        pick<unknown>([literal(), { t: literal() }, { t: literal(), u: literal() }, { u: literal() }, { constructor: literal() }]);
    for (let round = 0; round < 1500; round++) {
        const usual = pick([literals, tagged]);
        const branch = () =>
            pick([usual(), usual(), usual(), usual(), { allOf: [usual(), usual()] }, pick([{ type: 'number' }, { not: usual() }])]);
        const union = { [pick(['anyOf', 'oneOf'])]: times(4 + below(6), branch) };
        const $defs = { a: { enum: [literal(), literal()] } };
        const last = pick([union, { anyOf: [union, { type: 'null' }] }, { not: union }]);
        const expected = new Ajv2020({ strict: false, validateSchema: false }).compile({ ...last, $defs });
        // The first item makes the call a long one.
        const actual = new SchemaValidator({ eval: false }).getValidator({ prefixItems: [{ items: { not: { const: 1 } } }, last], $defs });
        for (const v of times(12, value)) expect(actual([times(100, () => 0), v]).valid, JSON.stringify([last, v])).toBe(expected(v));
    }
}, 60_000);

describe('comparing strings takes steps', () => {
    const alike = (length: number, i: number) => 'a'.repeat(length) + (1000 + i) + (i % 2 ? 'Ā' : 'b');
    const short = (i: number) => alike(250, i);
    const long = (i: number) => alike(16_384, i);
    const x = { $ref: '#/$defs/x' };

    test.each([
        [
            'in a combined enum',
            { allOf: [{ items: { enum: times(30, short) } }, { items: { type: 'string' } }] },
            times(200, () => short(0))
        ],
        ['in a long enum', { items: { enum: times(40, long) } }, times(4, () => long(39))],
        ['in a long enum of lists', { items: { enum: times(100, i => [short(i)]) } }, times(10, () => [short(99)])]
    ])('%s', (_, repeated, data) => {
        const all = { allOf: [...times(2500, () => x), ...times(31, () => ({ minItems: 1 }))] };
        expect(validate({ $defs: { x: repeated }, ...all }, data).errorMessage).toMatch('too many steps');
    });

    test('when verdicts are remembered', () => {
        const union = { anyOf: [...times(31, i => ({ allOf: [{ const: `s${i}` }, { minLength: 1 }] })), { minLength: 1 }] };
        const schema = { $defs: { x: union }, allOf: times(300, () => ({ minItems: 1, items: x })) };
        expect(validate(schema, times(100, long)).errorMessage).toMatch('too many steps');
    });
});
