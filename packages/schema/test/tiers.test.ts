import { afterEach, expect, it } from 'vitest';

import { stamping } from '../src/engine/stamp';
import { Ajv2020 } from '../src/index';

// A schema moves from the shared loops to fused, stamped or generated code as it gets busy. None of that may show in its results.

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
        () => ({ dependentSchemas: { [key()]: inner() } })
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
    const leaves = [
        () => pick([true, false, {}, { maximum: 1 }, { multipleOf: 0.5 }, { type: 'integer', multipleOf: 2 }, { minLength: 2 }]),
        () => ({ type: pick(TYPES) }),
        () => ({ type: pick(TYPES) }),
        () => ({ type: [...new Set([pick(TYPES), pick(TYPES)])] }),
        () => ({ ...maybe({ type: pick(TYPES) }), enum: [...new Set([pick(SCALARS), pick<unknown>([...SCALARS, []])])] }),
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
    if (choice === 1) return upTo(3, () => value(depth - 1));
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
            const source = schema(1 + below(3)) as object;
            const strictNumbers = below(2) === 0;
            const compile = (tier: string) => {
                stamping.reuse = tier === 'stamped';
                const when = tier === 'generated' ? 'always' : false;
                return new Ajv2020({ strict: false, validateSchema: false, allErrors, strictNumbers, eval: when }).compile(source);
            };
            const tiers = ['fused', 'stamped', 'generated'].map(tier => [tier, compile(tier)] as const);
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
