// The ways of naming a schema that Ajv can resolve.
import { runInNewContext } from 'node:vm';

import { Ajv2020 as Oracle } from 'ajv/dist/2020.js';

import { Ajv2020 } from '../../src/index';
import { SchemaValidator } from '../../src/provider';

const TEXT = { type: 'string' };
const OPTIONS = { strict: false, validateSchema: false };
const IMPLEMENTATIONS = [Oracle as unknown as typeof Ajv2020, Ajv2020];
const verdicts = (validate: (data: unknown) => unknown) => [validate('x'), validate(1)];

const CASES: [name: string, schema: object, added?: object, key?: string][] = [
    ...['#/components/schemas/Pet', '#/definitions/Pet', 'api.json#/components/schemas/Pet', 'https://example.com'].map(
        (key): [string, object, object, string] => [`the key ${key}`, { $ref: key }, TEXT, key]
    ),
    ['a key beside another $id', { $ref: 'https://example.com' }, { ...TEXT, $id: 'pet' }, 'https://example.com'],
    ['a pointer inside a schema with a fragment for a key', { $ref: '#/a' }, { allOf: [{ $ref: '#/$defs/b' }], $defs: { b: TEXT } }, '#/a'],
    ['a root $id that is a fragment', { $ref: '#foo' }, { ...TEXT, $id: '#foo' }],
    ['a root $id with a fragment', { $ref: 'http://x/s#Cat' }, { ...TEXT, $id: 'http://x/s#Cat' }],
    ['a pointer with a second #', { $ref: '#/$defs/User#id', $defs: { User: { type: 'object' }, 'User#id': TEXT } }],
    ['a host without its slash', { $id: 'https://example.com/', allOf: [{ $ref: 'https://example.com#/$defs/x' }], $defs: { x: TEXT } }],
    ['an unescaped space', { $id: 'file:///a%20b/s.json', allOf: [{ $ref: 'file:///a b/s.json#/$defs/x' }], $defs: { x: TEXT } }],
    ['an empty $id', { allOf: [{ $id: '', $ref: '#/$defs/x' }], $defs: { x: TEXT } }],
    ['an $id that is only #', { allOf: [{ $id: '#', $ref: '#/$defs/x' }], $defs: { x: TEXT } }],
    ['an $id under an unknown keyword', { $ref: 'http://x/pet', components: { schemas: { Pet: { ...TEXT, $id: 'http://x/pet' } } } }],
    ['an $anchor under an unknown keyword', { $ref: '#pet', components: { schemas: { Pet: { ...TEXT, $anchor: 'pet' } } } }],
    [
        'an $id under an unknown keyword elsewhere',
        { $ref: 'http://x/pet' },
        { components: { Pet: { ...TEXT, $id: 'pet' } } },
        'http://x/api'
    ]
];

test.each(CASES)('resolves %s', (_, ...given) => {
    for (const Implementation of IMPLEMENTATIONS) {
        const [schema, added, key] = structuredClone(given.slice(0, 3)) as [object, object?, string?];
        const ajv = new Implementation(OPTIONS);
        if (added) ajv.addSchema(added, key);
        expect(verdicts(ajv.compile(schema))).toEqual([true, false]);
    }
});

test('a bare fragment names part of the latest schema without a name', () => {
    for (const Implementation of IMPLEMENTATIONS) {
        const ajv = new Implementation(OPTIONS).addSchema({ definitions: { a: TEXT } });
        expect(verdicts(data => ajv.validate('#/definitions/a', data))).toEqual([true, false]);
        ajv.compile({ definitions: { b: TEXT } });
        expect(verdicts(data => ajv.validate('#/definitions/b', data))).toEqual([true, false]);
    }
});

test('SchemaValidator knows the meta-schema by its versionless name', () => {
    const validate = new SchemaValidator().getValidator({ $ref: 'http://json-schema.org/schema#' });
    expect([validate(TEXT).valid, validate({ type: 1 }).valid]).toEqual([true, false]);
});

const withMethod = {
    pattern: /a/,
    validate(text: string) {
        return this.pattern.test(text);
    }
};

test.each([
    ['any object with a test method', { validate: { test: (text: string) => text === 'a' } }],
    ['an expression from another realm', { validate: runInNewContext('/a/') }],
    ['a method that uses this', withMethod]
])('a format can be %s', (_, format) => {
    for (const ajv of [...IMPLEMENTATIONS.map(Implementation => new Implementation()), new Ajv2020({ eval: 'always' })]) {
        const validate = ajv.addFormat('f', format as never).compile({ ...TEXT, format: 'f' });
        expect([validate('a'), validate('b')]).toEqual([true, false]);
    }
});
