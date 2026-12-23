import { Ajv2020 as Reference } from 'ajv/dist/2020.js';

import { Ajv2020 } from '../src/index';

const TIERS = [false, 'hot', 'eager', 'always'] as const;
const OPTIONS = { strict: false, validateSchema: false, allErrors: true } as const;
const CALLS = 3000;

/** The distinct results of enough calls to reach every optimisation. */
function results(validate: { (data: unknown): unknown; errors?: unknown }, data: unknown): string[] {
    return [...new Set(Array.from({ length: CALLS }, () => JSON.stringify([validate(data), validate.errors])))];
}

class Point {
    readonly #x: unknown;
    y = 1;

    constructor(x: unknown) {
        this.#x = x;
    }

    get x(): unknown {
        return this.#x;
    }
}

const point = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } };
const SCHEMAS = {
    optional: point,
    required: { ...point, required: ['x'] },
    closed: { ...point, required: ['x'], additionalProperties: false },
    nested: { type: 'array', items: { ...point, required: ['x'] } },
    combined: {
        oneOf: [
            { ...point, required: ['x'] },
            { properties: { x: { type: 'null' } }, required: ['x', 'y'] }
        ]
    },
    rare: { ...point, required: ['x'], patternProperties: { '^z': false } }
};
const values = () => [
    new Point(1),
    new Point('one'),
    new Point(null),
    new Point(undefined),
    Object.create({ x: 1, y: 1 }),
    Object.create({ x: 'one' }),
    Object.assign(Object.create(null), { x: 1, y: 1 }),
    Object.defineProperty({ y: 1 }, 'x', { value: 1 }),
    { x: undefined, y: 1 },
    { x: 1, y: 1, constructor: 1 }
];

describe.each(TIERS)('with eval: %s', tier => {
    const compile = (schema: object) => new Ajv2020({ ...OPTIONS, eval: tier }).compile(schema);

    test.each(Object.entries(SCHEMAS))('objects that are not JSON get the results of Ajv on every call: %s', (name, schema) => {
        const reference = new Reference(OPTIONS).compile(schema);
        const shared = compile(schema);
        for (const value of values()) {
            const data = name === 'nested' ? [value] : value;
            const expected = [JSON.stringify([reference(data), reference.errors])];
            expect(results(compile(schema), data)).toEqual(expected);
            expect(results(shared, data)).toEqual(expected);
        }
    });

    test('editing a schema after compile changes nothing', () => {
        const make = () => ({
            type: ['object', 'null'],
            properties: {
                a: { enum: ['x', { deep: [1] }] },
                b: { const: { deep: [1] } },
                c: { type: 'array', items: { $ref: '#/$defs/item' }, minItems: 1 },
                d: { anyOf: [{ type: ['string', 'null'] }, { minimum: 3 }] }
            },
            required: ['a'],
            dependentRequired: { b: ['c'] },
            $defs: { item: { type: 'string', pattern: '^a' } }
        });
        const erase = (value: unknown): void => {
            if (typeof value !== 'object' || value === null) return;
            for (const [key, member] of Object.entries(value)) {
                erase(member);
                Reflect.set(value, key, 0);
            }
        };
        const schema = make();
        const validate = compile(schema);
        erase(schema);
        const reference = new Reference(OPTIONS).compile(make());
        for (const data of [1, {}, { a: 'y', b: { deep: [1] } }, { a: { deep: [1] }, c: ['a'], d: 3 }, { a: 'x', b: 0, c: ['b'], d: 1 }]) {
            expect(results(validate, data)).toEqual([JSON.stringify([reference(data), reference.errors])]);
        }
    });

    test('editing the errors of one schema does not reach another', () => {
        const make = () => compile({ properties: { a: { type: ['string', 'null'] } } });
        const [first, second] = [make(), make()];
        first({ a: 1 });
        first.errors![0]!.params.type.push('edited');
        second({ a: 1 });
        expect(second.errors![0]).toMatchObject({ params: { type: ['string', 'null'] }, message: 'must be string,null' });
    });

    test('a format can call the validator that is running', () => {
        const ajv = new Ajv2020({ ...OPTIONS, eval: tier });
        ajv.addFormat('json', text => validate(JSON.parse(text)));
        const validate: ReturnType<typeof compile> = ajv.compile({ properties: { inner: { format: 'json' }, n: { type: 'number' } } });
        expect(results(validate, { inner: '{"n":1}' })).toEqual(['[true,null]']);
        expect(results(validate, { inner: '{"n":""}', n: '' })).toHaveLength(1);
        expect(validate.errors!.map(error => error.instancePath)).toEqual(['/inner', '/n']);
    });

    test.each([{ $ref: '#/$defs/missing' }, { pattern: '(' }, { type: 'text' }, { minimum: '1' }, { required: true }, { nullable: true }])(
        'compile throws for %j, however deep it is',
        fault => {
            const schema = { properties: { a: { items: { anyOf: [{ type: 'null' }, { additionalProperties: fault }] } } } };
            expect(() => new Reference(OPTIONS).compile(schema)).toThrow();
            expect(() => compile(schema)).toThrow();
        }
    );
});
