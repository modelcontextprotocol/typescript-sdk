// Limits on what a small schema or a small payload can make the engine keep.
import { Ajv2020 } from '../src/index';

const times = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));
const keyed = (length: number, make: (i: number) => unknown) => Object.fromEntries(times(length, i => [`k${i}`, make(i)]));
const DEMANDING = { required: times(16, i => `r${i}`) };
const empty = () => ({});

const MANY: [name: string, schema: object, data: () => unknown][] = [
    ['items', { items: DEMANDING }, () => times(30_000, empty)],
    ['items after a tuple', { prefixItems: [true], items: DEMANDING }, () => times(30_000, empty)],
    ['short nested arrays', { items: { items: { items: DEMANDING } } }, () => times(30, () => times(30, () => times(30, empty)))],
    ['the members of a map', { additionalProperties: DEMANDING }, () => keyed(30_000, empty)],
    ['declared properties', { items: { properties: keyed(100, () => DEMANDING) } }, () => times(300, () => keyed(100, empty))]
];

describe.each([{ eval: false }, { eval: 'always' }, { verbose: true }] as const)('with %j', options => {
    test.each(MANY)('errors from %s stop at about 100,000', (_, schema, data) => {
        const validate = new Ajv2020({ ...options, strict: false, allErrors: true }).compile(schema);
        expect(validate(data())).toBe(false);
        expect(validate.errors!.length).toBeGreaterThan(90_000);
        expect(validate.errors!.length).toBeLessThan(110_000);
    });

    test('the limit is for each call', () => {
        const validate = new Ajv2020({ ...options, strict: false, allErrors: true }).compile({ items: DEMANDING });
        const data = times(5000, empty);
        expect(times(3, () => validate(data) || validate.errors!.length)).toEqual([80_000, 80_000, 80_000]);
    });
});

test('references in a busy combination do not multiply its memory', () => {
    const ref = (i: number) => ({ $ref: `#/$defs/${i}` });
    const level = (r: object) => ({ allOf: [r, r, r, r], anyOf: [r, r], if: { minLength: 2 }, then: r, else: r });
    const $defs = { ...times(8, i => level(ref(i + 1))), 8: { minLength: 1 } };
    const validate = new Ajv2020({ strict: false, eval: false }).compile({ type: 'object', properties: keyed(8, ref), $defs });
    for (let i = 7; i >= 0; i--) times(25, () => validate({ [`k${i}`]: 'a' }));
    const before = process.memoryUsage().heapUsed;
    expect(times(1500, () => validate({})).every(Boolean)).toBe(true);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(50e6);
});

test('code for a long enum takes linear time to generate', () => {
    const start = performance.now();
    const validate = new Ajv2020({ eval: 'always', validateSchema: false }).compile({ enum: times(100_000, i => `v${1e6 + i}`) });
    expect([validate('v1099999'), validate('v')]).toEqual([true, false]);
    expect(performance.now() - start).toBeLessThan(3000);
});

test.each([false, 'always'] as const)('an infinite exclusive limit excludes infinity with eval: %s', mode => {
    const ajv = new Ajv2020({ strict: false, eval: mode });
    const [above, below] = [ajv.compile({ exclusiveMinimum: Infinity }), ajv.compile({ exclusiveMaximum: -Infinity })];
    expect([above(Infinity), below(-Infinity), ajv.validate({ exclusiveMinimum: -Infinity }, 0)]).toEqual([false, false, true]);
});

test('many items that miss an enum do not make a later union summarise its errors', () => {
    const properties = { a: { items: { type: 'string', enum: ['x'] } }, b: { items: { oneOf: times(10, i => ({ const: i })) } } };
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile({ properties });
    validate({ a: times(20_001, () => 1), b: ['q', 'q'] });
    expect(validate.errors).toHaveLength(2 * 20_001 + 2 * 11);
});
