import { afterEach, expect, it } from 'vitest';

import { stamping } from '../src/engine/stamp';
import { Ajv2020 } from '../src/index';

// A schema moves from the shared loops to indexed unions and stamped or generated code as it gets busy. None of that may show in its results.

let seed = 1;
const below = (n: number) => Math.floor(((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647) * n);
const pick = <T>(choices: T[]) => choices[below(choices.length)]!;
const upTo = <T>(n: number, make: () => T) => Array.from({ length: below(n + 1) }, make);

const KEYS = ['a', 'b', 'c', 'd/', '0', 'long', 'g"', 'h', 'i', 'j', 'constructor', '__proto__'];
const SCALARS = [0, 1, 2.5, -1, '', 'a', 'ab', '😀', true, null];
const TYPES = ['string', 'string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];
const key = () => KEYS[below(pick([2, 3, 4, KEYS.length]))]!;

function schema(depth: number): unknown {
    const inner = () => schema(depth - 1);
    const member = () => (below(12) === 0 ? { $ref: '#' } : inner());
    const maybe = (part: object) => (below(3) === 0 ? part : {});
    const rare = [
        () => ({ patternProperties: Object.fromEntries(upTo(2, () => [pick(['^[ab]', '[b-h]', 'o']), member()])) }),
        () => ({ dependentRequired: { [key()]: [key()] } }),
        () => ({ dependentRequired: Object.fromEntries(upTo(7, () => [key(), [...new Set(upTo(5, key))]])) }),
        () => ({ dependentSchemas: { [key()]: inner() } }),
        () => ({ unevaluatedProperties: below(2) === 0 && member() })
    ];
    const object = () => ({
        ...pick([{ type: 'object' }, { type: 'object' }, { type: ['object', 'null'] }, {}]),
        properties: Object.fromEntries(upTo(pick([2, 4, 4, 30]), () => [key(), member()])),
        required: [...new Set(upTo(2, key))],
        ...maybe({ additionalProperties: below(2) === 0 && member() }),
        ...maybe(maybe(pick([{ minProperties: 1 }, { propertyNames: { type: 'string' } }, { propertyNames: { maxLength: 1 } }]))),
        ...maybe(pick<() => object>(rare)())
    });
    const branches = () => [inner(), ...upTo(2, inner)];
    const tagged = (tag = key()) => ({
        if: { properties: { [tag]: pick([{ const: pick(SCALARS) }, { enum: SCALARS.slice(below(8)) }]) }, ...maybe({ required: [tag] }) },
        ...Object.fromEntries(['then', 'else'].map(name => [name, inner()]))
    });
    const leaves = [
        () => pick([true, false, {}, { maximum: 1 }, { multipleOf: 0.5 }, { type: 'integer', multipleOf: 2 }, { minLength: 2 }]),
        () => ({ type: pick(TYPES) }),
        () => ({ type: pick(TYPES) }),
        () => ({ type: [...new Set([pick(TYPES), pick(TYPES)])] }),
        () => ({ ...maybe({ type: pick(TYPES) }), enum: [...new Set([pick(SCALARS), pick<unknown>([...SCALARS, [], [1], {}])])] }),
        () => ({ const: pick(SCALARS), ...maybe({ minLength: 1 }) }),
        () => ({
            type: pick(TYPES),
            ...pick([{ minimum: 1 }, { exclusiveMaximum: 1 }, { minLength: 2 }, { maxLength: 1 }, { pattern: 'a' }])
        })
    ];
    const containers = [
        object,
        object,
        object,
        () => ({ ...pick([{ type: 'array' }, { type: ['array', 'object'] }, {}]), items: member(), ...maybe({ minItems: 1 }) }),
        () => ({ ...object(), items: member() }),
        () => ({ ...pick([{ prefixItems: branches() }, { uniqueItems: true }]), ...maybe({ items: member() }) }),
        () => ({
            prefixItems: [...branches(), ...branches()],
            ...maybe({ items: member() }),
            ...maybe({ contains: inner() }),
            ...maybe({ minItems: 2 })
        }),
        () => ({ ...pick([tagged(), { allOf: [tagged(), tagged()] }]), ...maybe(object()) }),
        () => ({ [pick(['anyOf', 'oneOf', 'allOf'])]: [object(), inner()], unevaluatedProperties: false }),
        () => Object.assign({}, ...upTo(4, inner)),
        () => ({ ...(inner() as object), [pick(['unevaluatedProperties', 'unevaluatedItems'])]: below(2) === 0 && inner() }),
        () => ({ ...(inner() as object), ...pick([{ $ref: '#/$defs/shared' }, { contains: inner() }]) }),
        () => ({ anyOf: [object(), inner()] }),
        () => ({ [pick(['anyOf', 'oneOf', 'allOf'])]: branches(), ...maybe(object()) }),
        () => ({ ...pick([{ not: inner() }, Object.fromEntries(['if', 'then', 'else'].map(name => [name, inner()]))]), ...maybe(object()) })
    ];
    return pick<() => unknown>(depth > 0 && below(depth + 2) > 0 ? containers : leaves)();
}

/** Mostly JSON, with some of what JSON cannot hold: undefined, infinities, and properties that are inherited or not enumerable. */
function value(depth: number): unknown {
    const choice = below(depth > 0 ? 6 : 1);
    if (choice === 0) return pick<unknown>(below(6) === 0 ? [undefined, Number.NaN, Infinity, value] : SCALARS);
    if (choice === 1) return upTo(pick([3, 3, 7]), () => value(depth - 1));
    const object = below(4) > 0 ? {} : Object.create(pick([null, {}, class {}.prototype]));
    for (const name of upTo(pick([2, 4, 8]), key)) {
        const odd = below(10) === 0;
        const parent = Object.getPrototypeOf(object);
        const holder = odd && parent && parent !== Object.prototype ? parent : object;
        Object.defineProperty(holder, name, { value: value(depth - 1), enumerable: !odd || below(3) === 0, configurable: true });
    }
    return object;
}

afterEach(() => {
    stamping.reuse = false;
});

it.each([true, false])(
    'every tier gives the same results (allErrors: %s)',
    allErrors => {
        for (let round = 0; round < 1000; round++) {
            const source = {
                ...(schema(1 + below(3)) as object),
                $defs: { shared: pick([schema(0), { properties: { a: schema(0) } }, { maxItems: 1 }]) }
            };
            const strictNumbers = below(2) === 0;
            const compile = (tier: string) => {
                stamping.reuse = tier === 'stamped';
                const when = tier === 'generated' ? 'always' : false;
                return new Ajv2020({ strict: false, validateSchema: false, allErrors, strictNumbers, eval: when }).compile(source);
            };
            const tiers = ['indexed', 'stamped', 'generated'].map(tier => [tier, compile(tier)] as const);
            const values = Array.from({ length: 30 }, () => value(3));
            for (const data of values) tiers[0]![1](data);
            for (const data of values) {
                const fresh = compile('shared');
                const expected = JSON.stringify([fresh(data), fresh.errors]);
                for (const [tier, validate] of tiers) {
                    const actual = JSON.stringify([validate(data), validate.errors]);
                    if (actual !== expected) expect(actual, `${tier}: ${JSON.stringify(source)}`).toBe(expected);
                }
            }
        }
    },
    60_000
);

it.each(['hot', 'eager', false] as const)('results stay the same while more schemas get busy than there are blanks (eval: %s)', when => {
    const ajv = new Ajv2020({ allErrors: true, eval: when });
    for (let i = 0; i < 220; i++) {
        const name = `p${i}`;
        const validate = ajv.compile({
            type: 'object',
            properties: { [name]: { type: 'array', items: { type: 'integer' } } },
            required: [name]
        });
        const results = () => [{ [name]: [1] }, { [name]: [1, 'x'] }, { [name]: 1 }, {}].map(data => [validate(data), validate.errors]);
        const first = results();
        for (let call = 0; call < 300; call++) results();
        expect(results()).toEqual(first);
    }
});

it.each([0, 1, 2, 3, 4, 5])('without eval, a tuple of %i items checks every position', size => {
    stamping.reuse = true;
    const prefixItems = Array.from({ length: size }, (_, i) => ({ const: i }));
    const ajv = new Ajv2020({ strict: false, validateSchema: false, eval: false });
    const validate = ajv.compile({ prefixItems, items: { type: 'string' } });
    const items = Array.from({ length: 7 }, (_, i) => (i < size ? i : 'rest'));
    for (let i = 0; i < items.length; i++) {
        expect(validate(items.slice(0, i))).toBe(true);
        expect(validate([...items.slice(0, i), null])).toBe(false);
    }
});

it.each(['hot', 'always', false] as const)('a busy tuple keeps the keywords that are combined with it (eval: %s)', when => {
    const source = { type: 'array', prefixItems: [{ type: 'string' }], allOf: [{ maxItems: 1 }], unevaluatedProperties: false };
    stamping.reuse = when === false;
    const validate = new Ajv2020({ strict: false, eval: when }).compile(source);
    for (let call = 0; call < 1100; call++) validate(['a']);
    expect([validate(['a']), validate(['a', 1, 2])]).toEqual([true, false]);
});

it.each(['shared', 'stamped', 'generated'])('rare keywords give exact verdicts in %s code', tier => {
    stamping.reuse = tier === 'stamped';
    const when = tier === 'generated' && 'always';
    const text = { type: 'string' };
    const cases: [object, valid: unknown[], invalid: unknown[]][] = [
        [{ patternProperties: { '^a': text } }, [{}, [1], { a: '' }, { a: '', b: 1 }], [{ a: 1 }, { b: 1, a: 1 }]],
        [{ patternProperties: { '^a': text }, additionalProperties: false }, [{ a: '', ab: '' }], [{ a: '', b: '' }, { ab: 1 }]],
        [
            { properties: { c: true }, patternProperties: { a: text, b: { maxLength: 1 } }, additionalProperties: false },
            [{ c: 1, ab: 'x' }, { b: 1 }],
            [{ ab: 'xy' }, { ab: 1 }, { c: 1, d: 1 }]
        ],
        [
            { dependentRequired: { a: ['b', 'constructor'] }, dependentSchemas: { b: { maxProperties: 3 } } },
            [{}, { b: 1 }, { a: 1, b: 1, constructor: 1 }],
            [
                { a: 1, b: 1 },
                { b: 1, c: 1, d: 1, e: 1 }
            ]
        ],
        [
            { contains: text, minContains: 2, maxContains: 3, maxItems: 5 },
            [{}, ['', 1, ''], ['', '', '']],
            [[], ['', 1], ['', '', '', ''], ['', '', 1, 1, 1, 1]]
        ],
        [{ patternProperties: { '^a': false }, additionalProperties: text }, [{}, { b: '' }], [{ a: '' }, { b: 1 }]],
        [
            {
                allOf: [{ properties: { a: text }, required: ['r'] }],
                anyOf: [{ properties: { b: text } }, true],
                unevaluatedProperties: { const: 0 }
            },
            [{ r: 0 }, { r: 0, a: '' }, { r: 0, b: '' }, { r: 0, b: 0 }],
            [{ r: 1 }, { r: 0, a: 0 }, { r: 0, b: 1 }, { r: 0, c: '' }]
        ]
    ];
    for (const [source, valid, invalid] of cases) {
        const validate = new Ajv2020({ strict: false, eval: when }).compile(source);
        expect([...valid, ...invalid].filter(data => validate(data))).toEqual(valid);
    }
});

it('a name that is only required is not taken for the tag of a union', () => {
    const branch = (n: number) => ({ required: ['b'], patternProperties: { b: { type: 'string' } }, additionalProperties: { const: n } });
    const validate = new Ajv2020({ strict: false, eval: false }).compile({ oneOf: [branch(1), { ...branch(2), maxProperties: 0 }] });
    for (let call = 0; call < 30; call++) expect(validate({ b: 'x' })).toBe(true);
});

it.each([false, 'always'] as const)('a string is tested for its pattern where other types are allowed too (eval: %s)', when => {
    for (const type of TYPES.slice(2)) {
        const source = { properties: { a: { type: ['string', type], pattern: '^a' } } };
        stamping.reuse = true;
        const validate = new Ajv2020({ strict: false, eval: when }).compile(source);
        expect([validate({ a: 'a' }), validate({ a: 'b' })]).toEqual([true, false]);
    }
});
