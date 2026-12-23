// An MCP client compiles whatever schema a server sends, and a server validates whatever a client sends.
import { afterEach, describe, expect, it } from 'vitest';
import { formats } from '../src/formats.ts';
import { compile, SchemaError } from '../src/index.ts';
import { reference } from './fuzz/reference.ts';
import { ENGINES, promptly } from './support/helpers.ts';

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const nest = (n: number, leaf: unknown, wrap: (inner: unknown) => unknown) => range(n).reduce(wrap, leaf);
const record = (n: number, entry: (i: number) => [string, unknown]) => Object.fromEntries(range(n).map(entry));

/** Definitions that each refer to the next. */
function chain(n: number, link: (next: () => object) => unknown, last: unknown) {
    const $defs = record(n + 1, i => [`d${i}`, i < n ? link(() => ({ $ref: `#/$defs/d${i + 1}` })) : last]);
    return { $ref: '#/$defs/d0', $defs };
}

const RUN = 'globalThis.injected=1';
const PAYLOADS = [
    ...['"', "'", '`', '\\"', "\\'", '/'].flatMap(quote => [
        `${quote}+(${RUN})+${quote}`,
        `${quote}];${RUN};//`,
        `${quote});${RUN};//`,
        `${quote}:${RUN};case ${quote}`
    ]),
    ...['\n', '\r', '\u2028', '\u2029', '*/', 'a;', 'a,', '});', '\0'].map(prefix => `${prefix}${RUN}//`),
    `\${${RUN}}`,
    '\\',
    '\ud800',
    "$&$'$`",
    '</script><!--',
    '-1',
    '01',
    '1e3',
    'class',
    'arguments',
    'eval'
];

afterEach(() => {
    expect('injected' in globalThis).toBe(false);
    expect(Object.keys(Object.prototype)).toEqual([]);
});

describe.each(ENGINES)('%s', engine => {
    const make = (schema: any) => compile(schema, { engine, formats });

    function expectVerdicts(schema: unknown, valid: unknown[], invalid: unknown[]): void {
        promptly(() => {
            const validator = make(schema);
            for (const [values, verdict] of [
                [valid, true],
                [invalid, false]
            ] as const) {
                for (const data of values) {
                    expect(validator.check(data)).toBe(verdict);
                    const result = validator.validate(data);
                    expect(result.valid).toBe(verdict);
                    if (!result.valid) expect(result.errors.length).toBeGreaterThan(0);
                }
            }
        });
    }

    describe('code injection', () => {
        it.each(PAYLOADS)('treats %j as text', text => {
            const pattern = text.replace(/[$()*+./?[\\\]^{|}]/g, '\\$&');
            const token = text
                .replaceAll('~', '~0')
                .replaceAll('/', '~1')
                .replace(/[\0- %#]/g, encodeURIComponent);
            const branch = (tag: string) => ({
                type: 'object',
                properties: { [text]: { const: tag } },
                required: [text]
            });
            const schemas = [
                { properties: { [text]: { type: 'string' } }, required: [text] },
                { properties: { [text]: { type: 'string' } }, additionalProperties: false },
                {
                    anyOf: [{ properties: { [text]: { type: 'string' } } }, true],
                    unevaluatedProperties: false
                },
                { required: [text] },
                { dependentRequired: { [text]: ['a'], a: [text] } },
                { dependentSchemas: { [text]: false } },
                { patternProperties: { [pattern]: false } },
                { oneOf: [branch(text), branch('a'), branch('b')] },
                { pattern },
                { const: text },
                { const: { [text]: text } },
                { enum: [text, 1, [text]] },
                { enum: [text, ...range(50).map(String)] },
                {
                    type: 'string',
                    format: text,
                    title: text,
                    description: text,
                    $comment: text,
                    default: text,
                    [text]: text
                }
            ];
            const values = [text, 'other', [text], {}, { [text]: text }, { [text]: 1 }, { a: 1 }, { a: 1, [text]: 'a' }];
            for (const schema of schemas) {
                const expected = reference(schema, '2020-12');
                expectVerdicts(
                    schema,
                    values.filter(expected),
                    values.filter(data => !expected(data))
                );
            }
            expectVerdicts({ $ref: `#/$defs/${token}`, $defs: { [text]: { type: 'string' } } }, ['a'], [1]);
        });

        it.each([
            'minimum',
            'maximum',
            'exclusiveMinimum',
            'exclusiveMaximum',
            'multipleOf',
            'minLength',
            'maxLength',
            'minItems',
            'maxItems',
            'minContains',
            'maxContains',
            'minProperties',
            'maxProperties',
            'type'
        ])('refuses code as the value of %s', keyword => {
            for (const value of [`(${RUN})`, [`(${RUN})`], { valueOf: () => 1, toString: () => `(${RUN})` }]) {
                expect(() => make({ contains: { type: 'null' }, [keyword]: value })).toThrow(SchemaError);
            }
        });
    });

    describe.each(Object.getOwnPropertyNames(Object.prototype))('the name %s', name => {
        it('only counts as an own property', () => {
            expectVerdicts({ required: [name] }, [{ [name]: 1 }], [{}]);
            expectVerdicts({ properties: { [name]: { type: 'number' } } }, [{}, { [name]: 1 }], [{ [name]: {} }]);
            expectVerdicts({ properties: { [name]: true }, required: [name], additionalProperties: false }, [{ [name]: 1 }], [{}]);
            expectVerdicts({ properties: { a: true }, additionalProperties: false }, [{}], [{ [name]: 1 }]);
            expectVerdicts({ dependentRequired: { [name]: ['a'] } }, [{}], [{ [name]: 1 }]);
            expectVerdicts({ const: { [name]: {} } }, [{ [name]: {} }], [{}, { a: {} }]);
            expectVerdicts({ uniqueItems: true }, [[{ [name]: {} }, { a: {} }]], [[name, name]]);
        });

        it('is not found in lookup tables', () => {
            expectVerdicts({ enum: range(50).map(String) }, [], [name]);
            expectVerdicts({ format: name }, ['anything'], []);
            for (const schema of [{ type: name }, { $ref: `#/${name}` }, { $ref: `#${name}` }, { $ref: name }, { $schema: name }]) {
                expect(() => compile(schema, { engine, schemas: {} })).toThrow(SchemaError);
            }
        });
    });

    describe('schemas that could never finish', () => {
        it.each([
            { $ref: '#' },
            { $ref: '#/$defs/a', $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/a' } } },
            { allOf: [{ $ref: '#' }] },
            { anyOf: [{ type: 'null' }, { $ref: '#' }] },
            { not: { $ref: '#' } },
            { if: { $ref: '#' }, else: false },
            { if: { $ref: '#' }, unevaluatedProperties: false },
            { dependentSchemas: { a: { $ref: '#' } } },
            { $dynamicAnchor: 'a', $dynamicRef: '#a' },
            {
                properties: { a: { $ref: '#/$defs/a' } },
                $ref: '#/$defs/a',
                $defs: { a: { allOf: [{ $ref: '#' }] } }
            }
        ])('refuses %j', schema => {
            expect(() => promptly(() => make(schema))).toThrow(SchemaError);
        });
    });

    // Each may be refused at compile time, but none may hang or crash.
    describe('small schemas that describe enormous work', () => {
        const leaf = { type: 'object', properties: { a: { type: 'string' } } };
        const dynamic = {
            $id: 'https://example.com/root',
            $ref: 'r0',
            $defs: record(30, i => [
                `r${i}`,
                {
                    $id: `r${i}`,
                    $dynamicAnchor: `n${i}`,
                    properties: {
                        ...record(30, j => [`p${j}`, { $dynamicRef: `r${j}#n${j}` }]),
                        a: { type: 'string' }
                    }
                }
            ])
        };
        it.each(
            Object.entries({
                'doubling allOf': chain(40, next => ({ allOf: [next(), next()] }), leaf),
                'doubling anyOf': chain(40, next => ({ anyOf: [next(), next()] }), leaf),
                'doubling oneOf': chain(40, next => ({ oneOf: [next(), { ...next(), not: next() }] }), leaf),
                'doubling if': chain(40, next => ({ if: next(), else: next() }), leaf),
                'doubling properties': chain(40, next => ({ properties: { a: { type: 'string' }, b: next(), c: next() } }), leaf),
                'doubling under unevaluatedProperties': {
                    ...chain(40, next => ({ anyOf: [next(), next()] }), leaf),
                    unevaluatedProperties: false
                },
                'one object used twice at every level': nest(40, leaf, inner => ({
                    allOf: [inner, inner]
                })),
                'nested unevaluatedProperties': nest(40, leaf, inner => ({
                    anyOf: [inner, { required: ['b'], properties: { b: true } }],
                    unevaluatedProperties: false
                })),
                'nested anyOf': nest(40, leaf, inner => ({ anyOf: [inner, { required: ['b'] }] })),
                'many dynamic scopes': dynamic,
                '100,000 nested allOf': nest(100_000, leaf, inner => ({ allOf: [inner] })),
                'a chain of 20,000 references': chain(20_000, next => next(), leaf),
                '20,000 references linked backwards': {
                    ...chain(20_000, next => ({ ...next(), maxProperties: 5 }), leaf),
                    properties: record(20_000, i => [`p${i}`, { $ref: `#/$defs/d${20_000 - i}` }])
                },
                'a const nested 100,000 deep': {
                    properties: { a: { enum: ['x', nest(100_000, 1, inner => [inner])] } }
                }
            })
        )(
            '%s',
            (_, schema) => {
                try {
                    promptly(() => make(schema));
                } catch (error) {
                    expect(error).toBeInstanceOf(SchemaError);
                    return;
                }
                expectVerdicts(schema, [{ a: 'x' }], [{ a: 1 }]);
            },
            15_000
        );
    });

    describe('large inputs', { timeout: 15_000 }, () => {
        it('compiles 20,000 required properties', () => {
            const properties = record(20_000, i => [`p${i}`, { type: 'integer' }]);
            const data = record(20_000, i => [`p${i}`, i]);
            const schema = { properties, required: Object.keys(properties), additionalProperties: false };
            expectVerdicts(schema, [data], [{}, { ...data, p19999: 'x' }, { ...data, extra: 1 }]);
        });

        it('compiles an enum of 200,000 values', () => {
            expectVerdicts({ enum: range(200_000).map(String) }, ['199999'], ['200000']);
        });

        it.each(['anyOf', 'oneOf'])('compiles %s with 10,000 branches', keyword => {
            expectVerdicts({ [keyword]: range(10_000).map(i => ({ minimum: i, maximum: i })) }, [9999], [0.5]);
        });

        it('finds duplicates without comparing every pair', () => {
            for (const item of [String, (i: number) => ({ id: { i } }), (i: number) => [i]]) {
                const items = range(50_000).map(i => item(i));
                expectVerdicts({ uniqueItems: true }, [items], [[...items, item(49_999)]]);
            }
        });

        it('refuses a pattern too large for the regex engine', () => {
            expect(() => make({ pattern: 'a'.repeat(100_000) })).toThrow(SchemaError);
        });

        it('fails text that overflows the regex engine', () => {
            expectVerdicts({ pattern: '^(a|b)*$' }, ['ab'], ['a'.repeat(20_000_000) + 'c']);
        });

        it('bounds the number of errors', () => {
            const result = make({ items: { type: 'string' } }).validate(range(1_000_000));
            expect(!result.valid && result.errors.length).toBeLessThanOrEqual(100);
        });

        it('explains a failure deep in a recursive union', () => {
            const schema = {
                anyOf: [
                    { type: 'string' },
                    { type: 'array', items: { $ref: '#' } },
                    { type: 'object', additionalProperties: { $ref: '#' } }
                ]
            };
            const wrap = (inner: unknown) => ({ a: [inner] });
            expectVerdicts(schema, [nest(100, 'x', wrap)], [nest(100, 1, wrap)]);
        });

        it('evaluates a recursive schema with unevaluatedProperties once per level', () => {
            const schema = {
                anyOf: [
                    { properties: { a: { $ref: '#' } }, required: ['a'] },
                    { properties: { b: true }, required: ['b'] }
                ],
                unevaluatedProperties: false
            };
            const wrap = (a: unknown) => ({ a });
            expectVerdicts(schema, [nest(60, { b: 1 }, wrap)], [nest(60, { b: 1, c: 1 }, wrap)]);
        });
    });
});

it.each(Object.keys(formats))('checks long text against the %s format in linear time', format => {
    const { check } = compile({ format }, { formats });
    promptly(() => {
        for (const prefix of ['', 'a@', '"', 'http://', 'http://a/', '/', '{', 'P', '00:00:00.']) {
            for (const unit of ['a', '1', 'a.', 'a-', '1:', '/', '%41', 'a,', '\\a', 'é', 'a@']) {
                check(`${prefix}${unit.repeat(50_000)}\0~`);
            }
        }
    });
});
