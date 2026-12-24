// What projects built on Ajv rely on, beyond its documented API.
import { Ajv as Oracle } from 'ajv';

import { addFormats, Ajv } from '../../src/index';

const TEXT = { type: 'string' };

describe.each([Oracle as unknown as typeof Ajv, Ajv])('implementation %#', Implementation => {
    test('a default that is a class instance is copied, by its toJSON if it has one', () => {
        class Box {
            n = 1;
        }
        const box = new Box();
        const properties = { a: { default: box, properties: { b: { default: 1 } } }, c: { ...TEXT, default: { toJSON: () => 'x' } } };
        const validate = new Implementation({ useDefaults: true, strict: false }).compile({ properties });
        const data: { a?: unknown }[] = [{}, {}];
        expect(data.map(item => validate(item))).toEqual([true, true]);
        expect(data[0]).toStrictEqual({ a: { n: 1, b: 1 }, c: 'x' });
        expect(data[0]!.a).not.toBe(data[1]!.a);
        expect(box).toStrictEqual(new Box());
    });

    test.each([
        ['http://x.test', 'http://x.test/'],
        ['http://x.test:80', 'http://x.test/'],
        ['http://x.test:80/s', 'http://x.test/s'],
        ['https://x.test:443/s', 'https://x.test/s'],
        ['http://x.test:/s', 'http://x.test/s'],
        ['http://x.test/%73?%7e', 'http://x.test/s?~'],
        ['a%2fb', 'a%2Fb']
    ])('%s refers to %s', (uri, $id) => {
        const validate = new Implementation().addSchema({ $id, $defs: { a: TEXT } }).compile({ $ref: `${uri}#/$defs/a` });
        expect([validate('x'), validate(1)]).toEqual([true, false]);
    });

    test.each([
        ['https://x.test:80/s', 'https://x.test/s'],
        ['http://x.test:8080/s', 'http://x.test/s'],
        ['http://x.test/s:80', 'http://x.test/s'],
        ['a%2Fb', 'a/b']
    ])('%s does not refer to %s', ($ref, $id) => {
        expect(() => new Implementation().addSchema({ $id }).compile({ $ref })).toThrow("can't resolve reference");
    });

    test.each(['a%b', '100%', 'a#b'])('the pointer to %s can be given unescaped, and is then listed in refs', key => {
        const ajv = new Implementation().addSchema({ type: 'object', properties: { [key]: TEXT } }, 'root');
        const ref = `root#/properties/${key}`;
        expect([ajv.validate(ref, 'x'), ajv.validate(ref, 1)]).toEqual([true, false]);
        expect(ajv.refs[ref]!.validate).toBe(ajv.getSchema(ref));
    });
});

test('a listed pointer goes with its schema', () => {
    const ajv = new Ajv().addSchema({ $defs: { a: TEXT } }, 'root');
    ajv.getSchema('root#/$defs/a');
    expect(ajv.removeSchema('root').refs['root#/$defs/a']).toBeUndefined();
    expect(ajv.addSchema({ $defs: { a: {} } }, 'root').validate('root#/$defs/a', 1)).toBe(true);
});

test('a listed pointer can still refer to the rest of its schema', () => {
    const ajv = new Ajv().addSchema({ $defs: { a: { allOf: [{ $ref: '#/$defs/b' }] }, b: TEXT } }, 'root');
    ajv.getSchema('root#/$defs/a');
    expect(['x', 1].map(data => ajv.validate({ $ref: 'root#/$defs/a' }, data))).toEqual([true, false]);
});

test('addFormats has the name that Fastify looks for', () => {
    expect(addFormats.name).toBe('formatsPlugin');
});

test("fast-json-stringify's keyword accepts an object only if it has toJSON", () => {
    const ajv = new Ajv({ strict: false }).addKeyword({ keyword: 'fjs_type', type: 'object', errors: false, code() {} } as never);
    const validate = ajv.compile({ type: ['string', 'object'], fjs_type: 'string' });
    expect(['x', new Date(0), { toJSON: 1 }, {}].map(data => validate(data))).toEqual([true, true, false, false]);
});
