// Large ordinary schemas fit SchemaValidator's limits, and the allowance option raises them.
import { SchemaValidator } from '../src/provider';

vi.setConfig({ testTimeout: 60_000 });

const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
const named = (n: number, make: (i: number) => unknown) => Object.fromEntries(times(n, i => [`p${i}`, make(i)]));
const ref = (i: number) => ({ $ref: `#/$defs/p${i}` });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const compile = (schema: object, allowance?: number) => new SchemaValidator({ allowance }).getValidator(schema);
const OPTION = '"allowance" option';

const titled = (n: number) => ({ oneOf: times(n, i => ({ const: `v${i}`, title: `Value ${i}` })) });
const chain = (n: number) => ({ ...ref(0), $defs: named(n, i => ({ type: 'object', properties: { p0: nullable(ref((i + 1) % n)) } })) });

function models(n: number): object {
    const field = (i: number, j: number) =>
        [
            { type: 'string' },
            { type: 'string', maxLength: 5000 },
            { type: 'integer' },
            { enum: ['a', 'b'] },
            nullable(ref((i * 7 + j) % n))
        ][j % 5];
    return { properties: named(n, ref), $defs: named(n, i => ({ type: 'object', properties: named(15, j => field(i, j)) })) };
}

test.each([
    ['900 models that refer to each other', models(900), { p1: { p4: { p9: { p0: 'a' } } } }, { p1: { p4: { p9: { p0: 1 } } } }],
    ['30,000 titled constants', titled(30_000), 'v29999', 'v'],
    ...[39, 41, 300, 5000].map(n => [`a chain of ${n} models`, chain(n), { p0: { p0: null } }, { p0: { p0: 1 } }])
] as [string, object, unknown, unknown][])('accepts %s', (_, schema, valid, invalid) => {
    const validate = compile(schema);
    expect([validate(valid).valid, validate(invalid).valid]).toEqual([true, false]);
});

test.each([300, 5000])('every link of a chain of %i models is checked, also when it is busy', n => {
    const validate = compile(chain(n));
    const nested = (depth: number, inner: unknown): unknown => (depth === 0 ? inner : { p0: nested(depth - 1, inner) });
    for (let call = 0; call < 2000; call++) {
        const depth = 1 + (call % 100);
        expect([validate(nested(depth, null)).valid, validate(nested(depth, 1)).valid]).toEqual([true, false]);
    }
});

test.each([
    ['many subschemas', titled(45_000)],
    ['a long text', { description: 'a'.repeat(2_100_000) }],
    ['a long pattern', { pattern: 'a'.repeat(40_000) }],
    ['deep nesting', JSON.parse(`${'{"not":'.repeat(300)}{}${'}'.repeat(300)}`)]
])('the option raises the limit on %s', (_, schema) => {
    expect(() => compile(schema)).toThrow(OPTION);
    expect(compile(schema, 4)).toBeTypeOf('function');
});

test('the option raises the limit on steps, for its own instance only', () => {
    const schema = { allOf: times(4000, i => ({ items: { minimum: -i }, minItems: 1 })) };
    const data = times(20_000, () => 0);
    const [strict, generous] = [compile(schema), compile(schema, 100)];
    expect(generous(data).valid).toBe(true);
    expect(strict(data).errorMessage).toContain(OPTION);
});

test.each([0, 1.5, 1001, Number.NaN])('refuses an allowance of %d', allowance => {
    expect(() => new SchemaValidator({ allowance })).toThrow(RangeError);
});

test('refuses a very long anchor', () => {
    expect(() => compile({ $dynamicAnchor: 'a'.repeat(2000) })).toThrow('anchor is longer');
});
