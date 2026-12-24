// Common failures have short routes to their errors, which must give the same result however often a schema has been used.
import type { SchemaObject } from '../src/index';
import { Ajv2020 } from '../src/index';

const TEXT = { type: 'string' };
const CASES: [schema: SchemaObject, value: unknown, keywords: string][] = [
    [{ ...TEXT, enum: ['a'] }, 1, 'type enum'],
    [{ ...TEXT, enum: ['a', 1] }, 1, 'type'],
    [{ ...TEXT, enum: ['a'], minimum: 2 }, 1, 'type enum minimum'],
    [{ ...TEXT, const: 'a' }, 1, 'type const'],
    [{ ...TEXT, minLength: 2 }, 'a', 'minLength'],
    [{ ...TEXT, minLength: 2 }, '😀', 'minLength'],
    [{ ...TEXT, minLength: 2, pattern: '^a' }, 'b', 'minLength pattern'],
    [{ ...TEXT, minLength: 3, maxLength: 1 }, 'ab', 'maxLength minLength'],
    [{ ...TEXT, pattern: '^a' }, 'b', 'pattern'],
    [{ ...TEXT, format: 'never' }, 'b', 'format'],
    [{ ...TEXT, pattern: '^a', format: 'never' }, 'a', 'format'],
    [{ ...TEXT, pattern: '^a', format: 'never' }, 'b', 'pattern format'],
    [{ ...TEXT, pattern: '^a', maxLength: 1 }, 'ab', 'maxLength'],
    [{ ...TEXT, pattern: '.', maxLength: 1 }, '😀', ''],
    [{ type: 'number', minimum: 1, maximum: 2 }, 0, 'minimum'],
    [{ type: 'number', minimum: 1, maximum: 2 }, 3, 'maximum'],
    [{ type: 'number', minimum: 2, maximum: 0 }, 1, 'maximum minimum'],
    [{ type: 'number', minimum: 1, exclusiveMinimum: 1 }, 1, 'exclusiveMinimum'],
    [{ type: 'number', minimum: 2, multipleOf: 2 }, 1, 'minimum multipleOf'],
    [{ anyOf: [TEXT, { type: 'null' }] }, 1, 'type type anyOf'],
    [{ oneOf: [TEXT, { minimum: 2 }] }, 1, 'type minimum oneOf'],
    [
        { anyOf: [{ minimum: 2 }, { $ref: '#/properties/a/anyOf/0' }, { $ref: '#/properties/a/anyOf/0' }] },
        1,
        'minimum minimum minimum anyOf'
    ],
    [{ oneOf: [TEXT, { type: 'number' }, { minimum: 0 }] }, 1, 'type oneOf'],
    [{ anyOf: [TEXT, { type: 'null' }], minimum: 2 }, 1, 'type type anyOf minimum'],
    [{ anyOf: [TEXT, { type: 'number' }], minimum: 2 }, 1, 'minimum'],
    [{ anyOf: [TEXT, { type: 'null' }], type: 'object' }, 1, 'type type type anyOf'],
    [{ anyOf: [TEXT, { type: 'null' }], enum: ['a'] }, 1, 'enum type type anyOf'],
    [{ anyOf: [TEXT, { type: 'null' }], not: {}, allOf: [{ minimum: 2 }] }, 1, 'not type type anyOf minimum'],
    [{ anyOf: [TEXT], oneOf: [{ minimum: 2 }] }, 1, 'type anyOf minimum oneOf'],
    [{ oneOf: [{ type: 'number' }, { minimum: 0 }], maximum: 0 }, 1, 'oneOf maximum'],
    [{ type: 'object', oneOf: [{ required: ['a'] }, TEXT], properties: { b: TEXT } }, { b: 1 }, 'required type oneOf type']
];

describe.each([false, 'always'] as const)('with eval: %s', mode => {
    const compile = (a: SchemaObject, never = () => false) =>
        new Ajv2020({ eval: mode, allErrors: true, strict: false, formats: { never } }).compile({ type: 'object', properties: { a } });

    test.each(CASES)('%j reports %j', (schema, a, keywords) => {
        const validate = compile(schema);
        const messages = () => {
            validate({ a });
            return JSON.stringify(validate.errors);
        };
        const first = messages();
        expect((validate.errors ?? []).map(error => error.keyword).join(' ')).toBe(keywords);
        expect(new Set(Array.from({ length: 2000 }, messages))).toEqual(new Set([first]));
    });

    test.each(['abcx', 'cbax', 'xbca', 'bxac', 'cxab'])('errors follow the schema when the keys come as %s', order => {
        const pair = { type: 'array', items: TEXT };
        const validate = compile({
            type: 'object',
            properties: { a: pair, b: pair, c: pair },
            required: ['d'],
            additionalProperties: false
        });
        validate({ a: Object.fromEntries([...order].map(key => [key, [0, 1]])) });
        expect(validate.errors!.map(error => `${error.keyword} ${error.instancePath}`)).toEqual([
            'required /a',
            'additionalProperties /a',
            ...['a/0', 'a/1', 'b/0', 'b/1', 'c/0', 'c/1'].map(path => `type /a/${path}`)
        ]);
    });

    test('a required property that is not enumerable counts as present', () => {
        const validate = compile({ type: 'object', properties: { a: TEXT, b: TEXT, c: TEXT, d: TEXT }, required: ['a', 'e'] });
        validate({ a: Object.defineProperty({}, 'a', { value: 'a' }) });
        expect(validate.errors!.map(error => error.params)).toEqual([{ missingProperty: 'e' }]);
    });

    test('messages: false leaves out the message and does not validate twice', () => {
        const never = vi.fn(() => false);
        const ajv = new Ajv2020({ eval: mode, allErrors: true, strict: false, messages: false, formats: { never } });
        const validate = ajv.compile({ properties: { a: { ...TEXT, format: 'never' }, b: { propertyNames: { maxLength: 1 } } } });
        for (let call = 0; call < 2000; call++) validate({ a: 'a', b: { long: 0 } });
        expect(validate.errors).toStrictEqual([
            { instancePath: '/a', schemaPath: '#/properties/a/format', keyword: 'format', params: { format: 'never' } },
            {
                instancePath: '/b',
                schemaPath: '#/properties/b/propertyNames/maxLength',
                keyword: 'maxLength',
                params: { limit: 1 },
                propertyName: 'long'
            },
            { instancePath: '/b', schemaPath: '#/properties/b/propertyNames', keyword: 'propertyNames', params: { propertyName: 'long' } }
        ]);
        const lone = ajv.compile({ type: 'object', properties: { a: { ...TEXT, format: 'never' } } });
        never.mockClear();
        expect(lone({ a: 'a' })).toBe(false);
        expect(never).toHaveBeenCalledTimes(1);
    });

    test('a format that fails is not run again to explain the failure', () => {
        const never = vi.fn(() => false);
        expect(compile({ ...TEXT, format: 'never' }, never)({ a: 'a' })).toBe(false);
        expect(never).toHaveBeenCalledTimes(1);
    });
});
