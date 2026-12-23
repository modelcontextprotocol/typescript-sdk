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

    test('running out of stack throws, as in Ajv, and leaves the validator usable', () => {
        const validate = compile({ type: 'array', items: { $ref: '#' } });
        expect(() => validate(nest<unknown>(100_000, item => [item], []))).toThrow(RangeError);
        expect([validate([[]]), validate([[1]])]).toEqual([true, false]);
        for (const loop of [{ $ref: '#' }, { not: { $ref: '#' } }]) expect(() => compile(loop)(1)).toThrow(RangeError);
    });
});
