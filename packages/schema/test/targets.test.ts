// What is built for the target of a reference is built once, and stays in proportion to the schemas.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import type { FormatsPluginOptions, Options, SchemaObject } from '../src/index';
import { addFormats, Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';

vi.setConfig({ testTimeout: 60_000 });
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
const named = (n: number, make: (i: number) => unknown) => Object.fromEntries(times(n, i => [`p${i}`, make(i)]));
const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
const instance = (options?: Options) => new Ajv2020({ strict: false, validateSchema: false, ...options });
const text = () => ({ type: 'string', maxLength: 255 });

function megabytes(retain: () => unknown): number {
    gc();
    const before = process.memoryUsage().heapUsed;
    const retained = retain();
    gc();
    const after = process.memoryUsage().heapUsed;
    expect(retained).toBeDefined();
    return (after - before) / 1e6;
}

describe('memory', () => {
    test.each([false, 'always'] as const)('models that refer to each other, with eval: %s', tier => {
        const link = (i: number) => ({ $ref: `m${i % 400}` });
        const schemas = times(400, i => ({
            $id: `m${i}`,
            properties: { ...named(10, text), parent: link(i >> 1), left: link(2 * i), right: link(2 * i + 1) }
        }));
        const ajv = instance({ schemas, eval: tier });
        expect(megabytes(() => schemas.map(schema => ajv.getSchema(schema.$id)))).toBeLessThan(tier ? 25 : 10);
    });

    test('definitions of one document, with other schemas coming and going', () => {
        const $defs = named(400, i => ({
            properties: { ...named(10, text), next: i === 0 || ref(`p${i - 1}`), half: i === 0 || ref(`p${i >> 1}`) }
        }));
        const ajv = instance().addSchema({ $defs }, 'api');
        const get = (i: number) => ajv.addSchema({}, 'other').removeSchema('other').getSchema(`api#/$defs/p${i}`);
        expect(megabytes(() => times(400, get))).toBeLessThan(10);
    });

    test('small schemas that refer to a large one, between failing compiles', () => {
        const provider = new SchemaValidator();
        provider.getValidator({ $id: 'urn:example:big', properties: { ...named(500, text), self: { $ref: '#' } } });
        const compile = (i: number) => {
            expect(() => provider.getValidator({ allOf: [{ $ref: 'urn:example:big' }, ref('missing')] })).toThrow();
            return provider.getValidator({ properties: { [`k${i}`]: { $ref: 'urn:example:big' } } });
        };
        expect(megabytes(() => times(500, compile))).toBeLessThan(20);
    });

    test('many combinations of one wide target', () => {
        const schema = {
            $defs: {
                a: { properties: named(2000, () => true) },
                b: { properties: named(400, () => true) },
                c: { properties: { z: true } }
            },
            items: { allOf: times(1000, i => ({ allOf: [ref(i % 2 ? 'a' : 'b'), ref('c')] })) }
        };
        const validate = instance({ eval: false }).compile(schema);
        expect(megabytes(() => validate(times(30, () => ({}))))).toBeLessThan(10);
    });
});

describe('compile refuses', () => {
    const wide = { anyOf: times(4000, () => false) };

    test('targets that contain each other many times over', () => {
        let nested: SchemaObject = wide;
        for (let i = 0; i < 90; i++) nested = { $anchor: `a${i}`, not: nested };
        expect(() => instance().compile({ $defs: { nested }, allOf: times(90, i => ({ $ref: `#a${i}` })) })).toThrow('too complex');
    });

    test.each([wide, { enum: times(4000, String) }])('a target under every combination of dynamic anchors', target => {
        const level = (i: number) => ({
            $id: `urn:example:${i}`,
            anyOf: [{ $ref: `urn:example:${i + 1}` }, { $id: `urn:example:via${i}`, $dynamicAnchor: `a${i}`, $ref: `urn:example:${i + 1}` }]
        });
        const $defs = { ...named(8, level), last: { $id: 'urn:example:8', ...target } };
        expect(() => instance().compile({ $defs, $ref: 'urn:example:0' })).toThrow('too complex');
    });
});

describe('a target that is used again', () => {
    const list = (items: object) => ({ $id: 'list', items, properties: { next: { $ref: '#' } } });
    const referrer = () => ({ allOf: [{ $ref: 'list' }] });

    test('is complete after a compile that failed inside it', () => {
        const ajv = instance().addSchema(list({ $ref: 'item' }));
        expect(() => ajv.compile(referrer())).toThrow("can't resolve");
        expect(() => ajv.compile(referrer())).toThrow("can't resolve");
        expect(ajv.addSchema({ type: 'string' }, 'item').validate(referrer(), { next: [1] })).toBe(false);
    });

    test('is refused again by strict mode', () => {
        const ajv = instance({ strictSchema: true }).addSchema(list({ typo: 1 }));
        for (let i = 0; i < 2; i++) expect(() => ajv.compile(referrer())).toThrow('unknown keyword');
    });

    test('follows a schema, format or keyword that has changed', () => {
        const ajv = instance({ logger: false }).addSchema(list({ $ref: 'item', format: 'short', never: true }));
        const accepts = () => ajv.validate(referrer(), ['text']);
        ajv.addSchema({ type: 'number' }, 'item');
        expect(accepts()).toBe(false);
        ajv.removeSchema('item').addSchema({ type: 'string' }, 'item');
        expect(accepts()).toBe(true);
        ajv.addFormat('short', /^.$/);
        expect(accepts()).toBe(false);
        ajv.addFormat('short', true);
        expect(accepts()).toBe(true);
        ajv.addKeyword({ keyword: 'never', validate: () => false });
        expect(accepts()).toBe(false);
    });

    test.each<FormatsPluginOptions | undefined>([undefined, {}, { mode: 'fast' }, { formats: ['date'] }])(
        'is built again after addFormats with %j',
        options => {
            const ajv = instance({ logger: false }).addSchema({ $defs: { day: { format: 'date' } } }, 'calendar');
            const accepts = () => ajv.validate({ $ref: 'calendar#/$defs/day' }, 'x');
            expect(accepts()).toBe(true);
            addFormats(ajv, options);
            expect(accepts()).toBe(false);
        }
    );

    test('keeps its custom keywords and defaults, which are compiled once', () => {
        const compile = vi.fn(() => (n: number) => n % 2 === 0);
        const ajv = instance({ useDefaults: true }).addKeyword({ keyword: 'even', compile });
        ajv.addSchema(list({ even: true })).addSchema({ properties: { n: { default: 1 } } }, 'filled');
        for (let i = 0; i < 3; i++) {
            const data = {};
            expect(ajv.validate(referrer(), { next: [3] })).toBe(false);
            expect(ajv.validate({ $ref: 'filled' }, data) && data).toEqual({ n: 1 });
        }
        expect(compile).toHaveBeenCalledTimes(1);
    });
});

test.each([{ useDefaults: true }, { verbose: true }, { discriminator: true }])('a custom keyword applies beside $ref with %j', options => {
    const ajv = instance(options).addKeyword({ keyword: 'even', validate: (_: unknown, n: number) => n % 2 === 0 });
    const validate = ajv.compile({ $defs: { n: { type: 'integer' } }, ...ref('n'), even: true });
    expect([validate(2), validate(3)]).toEqual([true, false]);
});
