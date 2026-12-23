// Common failures have short routes to their errors, which must give the same result however often a schema has been used.
import type { SchemaObject } from '../src/index';
import { Ajv2020 } from '../src/index';

const TEXT = { type: 'string' };
const CASES: [schema: SchemaObject, value: unknown, keywords: string][] = [
    [{ ...TEXT, enum: ['a'] }, 1, 'type enum'],
    [{ ...TEXT, enum: ['a', 1] }, 1, 'type'],
    [{ ...TEXT, enum: ['a'], minimum: 2 }, 1, 'type enum minimum'],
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
    [{ oneOf: [TEXT, { type: 'number' }, { minimum: 0 }] }, 1, 'type oneOf'],
    [{ anyOf: [TEXT, { type: 'null' }], minimum: 2 }, 1, 'type type anyOf minimum']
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

    test('a format that fails is not run again to explain the failure', () => {
        const never = vi.fn(() => false);
        expect(compile({ ...TEXT, format: 'never' }, never)({ a: 'a' })).toBe(false);
        expect(never).toHaveBeenCalledTimes(1);
    });
});
