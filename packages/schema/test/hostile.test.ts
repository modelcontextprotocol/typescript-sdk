import type { AnySchema } from '../src/index';
import { addFormats, Ajv2020 } from '../src/index';
import { deepFreeze } from './helpers';

const range = (length: number) => Array.from({ length }, (_, i) => i);
const nest = <T>(depth: number, wrap: (inner: T) => T, core: T): T => range(depth).reduce(inner => wrap(inner), core);

/** Each definition refers to the next one twice, so a naive evaluation takes 2^100 steps. */
const doubling = (keyword: string, last: object) => ({
    $ref: '#/$defs/0',
    $defs: { ...range(100).map(i => ({ [keyword]: [{ $ref: `#/$defs/${i + 1}` }, { $ref: `#/$defs/${i + 1}` }] })), 100: last }
});

const CODE = '"\'`]);});globalThis.injected=1;//\u2028\\${x}*/';
const keys = range(5000).map(i => `k${i}`);
const deepObject = nest<unknown>(100, a => ({ a }), 1);
const self = { properties: { a: { $ref: '#' } } };

const CASES: [name: string, schema: AnySchema, data: unknown, valid: boolean][] = [
    ['doubling allOf', doubling('allOf', { minLength: 1 }), 'a', true],
    ['doubling anyOf', doubling('anyOf', { type: 'string' }), 1, false],
    ['doubling oneOf', doubling('oneOf', { type: 'string' }), 'a', false],
    ['doubling allOf over many bad items', doubling('allOf', { items: { type: 'string' } }), range(1000), false],
    ['doubling anyOf over many bad items', doubling('anyOf', { items: { type: 'string' } }), range(1000), false],
    ['doubling annotations', { ...doubling('anyOf', { properties: { a: true } }), unevaluatedProperties: false }, { a: 1 }, true],
    ['two recursive branches', { type: 'object', anyOf: [self, { ...self, required: ['a'] }] }, deepObject, false],
    ['a property matched twice at every depth', { ...self, patternProperties: { a: { $ref: '#' } } }, deepObject, true],
    ['unevaluatedProperties at every depth', { anyOf: [self], unevaluatedProperties: false }, deepObject, true],
    [
        'nested unevaluatedProperties',
        nest<object>(60, s => ({ anyOf: [s], unevaluatedProperties: false }), { properties: { a: true } }),
        { a: 1 },
        true
    ],
    ['nested failing anyOf', nest<object>(100, s => ({ anyOf: [s, false] }), { type: 'string' }), 1, false],
    ['nested conditions', nest<object>(100, s => ({ if: s, else: false }), { type: 'string' }), 1, false],
    ['many branches', { anyOf: range(20_000).map(i => ({ const: i })) }, 19_999, true],
    ['uniqueItems over many objects', { uniqueItems: true }, range(20_000).map(i => ({ i })), true],
    [
        'many properties in reverse',
        { properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])), required: keys },
        Object.fromEntries(keys.toReversed().map(key => [key, 1])),
        false
    ],
    [
        'long strings against formats',
        { items: { anyOf: ['uri', 'uri-template', 'url', 'email', 'hostname'].map(format => ({ format })) } },
        [`http://${'a.'.repeat(100_000)} `, `a@${'a'.repeat(100_000)} `],
        false
    ],
    [
        'code in names and values',
        {
            properties: { [CODE]: { enum: [CODE], const: CODE, $comment: CODE } },
            required: [CODE],
            dependentRequired: { [CODE]: [CODE] },
            additionalProperties: false
        },
        { [CODE]: CODE },
        true
    ],
    ['code in a pattern', { pattern: '/;globalThis.injected=1;/' }, 'a', false],
    ['inherited names are not present', { anyOf: ['toString', '__proto__', 'constructor'].map(name => ({ required: [name] })) }, {}, false],
    [
        'inherited names are not present in an operand',
        JSON.parse('{"not":{"properties":{"__proto__":{}},"required":["__proto__"]}}'),
        {},
        true
    ],
    ['inherited names are not validated', { properties: { toString: false, constructor: false } }, {}, true],
    ['inherited names are not declared', { properties: { a: true }, additionalProperties: false }, { constructor: 1 }, false],
    ['__proto__ is an ordinary name', JSON.parse('{"properties":{"__proto__":{"type":"string"}}}'), JSON.parse('{"__proto__":1}'), false],
    ['methods in data are not called', { const: { valueOf: 1, toString: 1 } }, { valueOf: 1, toString: 1 }, true]
];

describe.each([
    { eval: false, allErrors: false },
    { eval: false, allErrors: true },
    { eval: 'always', allErrors: false },
    { eval: 'always', allErrors: true }
] as const)('eval $eval, allErrors $allErrors', options => {
    const compile = (schema: AnySchema, extra = {}) =>
        addFormats(new Ajv2020({ ...options, ...extra, strict: false, validateSchema: false, logger: false })).compile(deepFreeze(schema));

    test.each(CASES)('%s', (_name, schema, data, valid) => {
        expect(compile(schema)(deepFreeze(data))).toBe(valid);
        expect(globalThis).not.toHaveProperty('injected');
    });

    test.each(['minimum', 'maxLength', 'minItems', 'multipleOf', 'type', 'required', 'enum'])(
        'code as the value of %s is refused',
        keyword => {
            expect(() => compile({ [keyword]: '(globalThis.injected=1)' })).toThrow();
            expect(globalThis).not.toHaveProperty('injected');
        }
    );

    test.each(['#/__proto__', '#/constructor', 'constructor', '__proto__'])('a $ref to %s does not resolve', $ref => {
        expect(() => compile({ $ref })).toThrow(/can't resolve reference/);
    });

    test('a default named __proto__ changes no prototype', () => {
        const data = {};
        compile(JSON.parse('{"properties":{"__proto__":{"default":{},"properties":{"injected":{"default":1}}}}}'), { useDefaults: true })(
            data
        );
        expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
        expect('injected' in data).toBe(false);
    });

    test.each([
        ['branches', { anyOf: range(2000).map(() => ({ $ref: '#/$defs/a' })), $defs: { a: { items: { type: 'string' } } } }],
        ['branches per item', { items: { anyOf: range(2000).map(i => ({ const: i })) } }],
        ['required names', { items: { required: keys } }]
    ])('many %s times many items do not multiply into errors', { timeout: 20_000 }, (_name, schema) => {
        const validate = compile(schema);
        expect(validate(range(500).map(() => ({})))).toBe(false);
        expect(validate.errors!.length).toBeLessThan(250_000);
    });

    test('doubling references throw where verdicts cannot be remembered', () => {
        expect(() => compile(doubling('allOf', { format: 'date', formatMinimum: '2020-01-01' }))('2021-01-01')).toThrow(RangeError);
        expect(() => compile(doubling('allOf', { properties: { a: { default: 1 } } }), { useDefaults: true })({})).toThrow(RangeError);
    });

    test('running out of stack throws, and leaves the validator usable', () => {
        const validate = compile({ type: 'array', items: { $ref: '#' } });
        expect(() => validate(nest<unknown>(100_000, item => [item], []))).toThrow(RangeError);
        expect([validate([[]]), validate([[1]])]).toEqual([true, false]);
        for (const loop of [{ $ref: '#' }, { not: { $ref: '#' } }]) expect(() => compile(loop)(1)).toThrow(RangeError);
    });
});

test.each([
    { name: 'tuples', level: (next: object) => ({ prefixItems: Array.from({ length: 20 }, () => next) }), wrap: (v: unknown) => [v] },
    {
        name: 'dependencies',
        level: (next: object) => ({ dependentSchemas: { a: next, b: next, c: next, d: next } }),
        wrap: () => ({ a: 1 })
    }
])('references do not multiply the work of speeding up busy $name', ({ level, wrap }) => {
    const $defs = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [i, level(i < 11 ? { $ref: `#/$defs/${i + 1}` } : { minimum: 0 })])
    );
    const validate = new Ajv2020({ strict: false, eval: false }).compile({ ...$defs[0], $defs });
    let data: unknown = 1;
    for (let depth = 0; depth < 12; depth++) data = wrap(data);
    for (let call = 0; call < 3000; call++) expect(validate(data)).toBe(true);
});

describe.each([false, 'always'] as const)('with eval %s', when => {
    const compileAll = (schema: AnySchema) => new Ajv2020({ strict: false, allErrors: true, eval: when }).compile(schema);
    const others = Array.from({ length: 12 }, (_, i) => `s${i}`);
    function nested(depth: number, inner: unknown, siblings: unknown[] = []) {
        for (let level = 0; level < depth; level++) inner = [inner, ...siblings];
        return inner;
    }

    test('thousands of required names beside a dependency are all reported', () => {
        const required = Array.from({ length: 2068 }, (_, i) => `p${i}`);
        const validate = compileAll({ required, dependentRequired: { x: ['y'] } });
        expect(validate(Object.fromEntries(required.slice(0, 20).map(name => [name, 1])))).toBe(false);
        expect(validate.errors).toHaveLength(2048);
    });

    test('uniqueItems does not look inside an item that is unlike the others', () => {
        const items = [...others, [], nested(100_000, 1)];
        expect(compileAll({ uniqueItems: true })(items)).toBe(true);
        expect(compileAll({ items: { type: 'string' }, uniqueItems: true })(items)).toBe(false);
    });

    test('uniqueItems at every level does not go through the levels below again', () => {
        let reads = 0;
        const bottom = Object.defineProperty({}, 'a', { enumerable: true, get: () => ++reads });
        expect(compileAll({ uniqueItems: true, items: { $ref: '#' } })(nested(200, bottom, [...others, []]))).toBe(true);
        expect(reads).toBe(0);
    });

    test('uniqueItems agrees with itself on short and long arrays', () => {
        const values = () => [
            0,
            '0',
            null,
            NaN,
            [],
            {},
            [0],
            [[0]],
            [{}],
            { 0: 0 },
            { a: 1, b: 2 },
            { a: 2, b: 1 },
            { a: 1, c: 2 },
            { a: { b: [1] } },
            { a: { b: [2] } },
            { a: undefined },
            new Date(0),
            new Date(1),
            /a/
        ];
        const twins = () => [...values(), -0, [-0], { b: 2, a: 1 }, Object.create(null)];
        const validate = compileAll({ uniqueItems: true });
        for (const a of twins()) {
            for (const b of twins()) expect(validate([a, ...others, b])).toBe(validate([a, b]));
            expect(validate([...values(), a])).toBe(false);
        }
        expect(validate(values())).toBe(true);
    });
});
