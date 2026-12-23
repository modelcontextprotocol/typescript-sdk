import { Ajv, Ajv2019, Ajv2020 } from '../src/index';
import { generate } from './ajv/checks/fuzz';

const CLASSES = { 7: Ajv, 2019: Ajv2019, 2020: Ajv2020 };
const MUTATING = [
    { coerceTypes: true },
    { coerceTypes: 'array', useDefaults: true, removeAdditional: true },
    { useDefaults: true },
    { useDefaults: 'empty', coerceTypes: true, removeAdditional: 'failing' },
    { removeAdditional: true },
    { removeAdditional: 'all', useDefaults: true },
    { coerceTypes: true, useDefaults: true, discriminator: true }
];

const first = Number(process.env.FUZZ_SEED ?? 1);
const runs = Number(process.env.FUZZ_RUNS ?? 3000);

/** A reported $comment has the walker go through every keyword, without a survey of the keys. */
function outcomes(seed: number, options: object): string[] {
    const { dialect, schema, data } = generate(seed);
    const all = { strict: false, validateSchema: false, logger: false, allErrors: seed % 2 === 0, ...MUTATING[seed % 7], ...options };
    const attempt = <T>(run: () => T) => {
        try {
            return run();
        } catch (error) {
            return (error as Error).name;
        }
    };
    const ajv = new CLASSES[dialect as 7](all as object);
    const validate = attempt(() => ajv.compile({ ...(schema as object), $comment: 'root' }));
    if (typeof validate === 'string') return [validate];
    return data.map(item => attempt(() => JSON.stringify([validate(item), validate.errors, item])));
}

test('the quick way through mutating options leaves the verdict, errors and data of the walker', () => {
    for (let seed = first; seed < first + runs; seed++) {
        const expected = outcomes(seed, { $comment: () => {} });
        for (const tier of [false, 'always']) {
            const actual = outcomes(seed, { eval: tier });
            if (String(actual) !== String(expected)) expect.soft(actual, `FUZZ_SEED=${seed}`).toEqual(expected);
        }
    }
}, 600_000);

test('a failing call leaves the properties in their order', () => {
    const options = { coerceTypes: true, useDefaults: true, removeAdditional: true, verbose: true } as const;
    const validate = new Ajv(options).compile({
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number', default: 1 }, c: { type: 'null' } },
        additionalProperties: false
    });
    const data = { c: 'text', extra: 1, a: '2' };
    expect(validate(data)).toBe(false);
    expect(JSON.stringify(data)).toBe('{"c":"text","a":2,"b":1}');
});

test('a discriminator applies beside properties that are coerced', () => {
    const oneOf = [{ properties: { tag: { const: 'a' } } }];
    const properties = { tag: true, n: { type: 'number' } };
    const schema = { type: 'object', properties, required: ['tag'], oneOf, discriminator: { propertyName: 'tag' } };
    const validate = new Ajv({ coerceTypes: true, discriminator: true }).compile(schema);
    expect([validate({ tag: 'a', n: '1' }), validate({ tag: 'b', n: '1' })]).toEqual([true, false]);
});
