import { execFileSync } from 'node:child_process';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { compile, SchemaError, type Options, type Schema } from '../src/index';
import { ENGINES, promptly } from './support/helpers';

describe('choosing an engine', () => {
    it('generates code where eval is allowed', () => {
        expect(compile({ required: ['a'] }).engine).toBe('codegen');
    });

    it('falls back to the interpreter where it is not', () => {
        const script = `
      import { compile } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url))};
      const { engine, check } = compile({ required: ["a"] });
      process.stdout.write([engine, check({ a: 1 }), check({})].join());`;
        const args = ['--disallow-code-generation-from-strings', '--import=tsx', '--input-type=module', '--eval', script];
        expect(execFileSync(process.execPath, args, { encoding: 'utf8' })).toBe('interpreter,true,false');
    });
});

it('narrows the type of valid data', () => {
    const { check, validate } = compile<string>({ type: 'string' });
    const data: unknown = 'text';
    if (check(data)) expectTypeOf(data).toEqualTypeOf<string>();
    const result = validate(data);
    if (result.valid) expectTypeOf(result.data).toEqualTypeOf<string>();
    expect(result).toEqual({ valid: true, data });
});

describe.each(ENGINES)('%s', engine => {
    const make = (schema: Schema, options?: Options) => compile(schema, { engine, ...options });

    function errors(schema: Schema, data: unknown, options?: Options): string[] {
        const result = make(schema, options).validate(data);
        return result.valid ? [] : result.errors.map(e => `data${e.instancePath} ${e.message} (${e.keyword})`);
    }

    it('has a check that works as an array callback', () => {
        const { check } = make({ type: ['array', 'string'], items: { $ref: '#' } });
        expect(['a', 1, ['b'], [2]].filter(check)).toEqual(['a', ['b']]);
    });

    it('asserts formats only when they are passed', () => {
        expect(make({ format: 'email' }).check('nope')).toBe(true);
        const { check } = make({ format: 'upper' }, { formats: { upper: s => s === s.toUpperCase() } });
        expect(['A', 'a', 1].map(data => check(data))).toEqual([true, false, true]);
    });

    it('can be called again from inside a format', () => {
        const schema = {
            properties: { inner: { format: 'json' }, id: { type: 'integer' } },
            required: ['id'],
            additionalProperties: false
        };
        const { check } = make(schema, {
            formats: { json: (text): boolean => check(JSON.parse(text)) }
        });
        expect(check({ inner: '{"id":1}', id: 2 })).toBe(true);
        expect(check({ inner: '{"id":1}' })).toBe(false);
        expect(check({ id: 2, inner: '{}' })).toBe(false);
    });

    it('does not share an $id between schemas', () => {
        const $id = 'https://example.com/shared';
        expect(make({ $id, type: 'string' }).check(1)).toBe(false);
        expect(make({ $id, type: 'number' }).check(1)).toBe(true);
        expect(() => make({ $ref: $id })).toThrow(SchemaError);
    });

    describe('values that are not JSON', () => {
        it.each([undefined, NaN, Infinity, -Infinity, 1n, Symbol('s'), () => {}])('%s has no JSON type', data => {
            const types = ['null', 'boolean', 'integer', 'number', 'string', 'array', 'object'];
            for (const type of [...types, types]) {
                expect(make({ type }).check(data)).toBe(false);
                expect(make({ items: { type } }).check([data])).toBe(false);
            }
            for (const schema of [{ minimum: 0 }, { maximum: 0 }, { multipleOf: 0.1 }]) {
                expect(make({ type: 'number', ...schema }).check(data)).toBe(false);
            }
        });

        it('counts an undefined property as absent, as JSON.stringify does', () => {
            const data = { a: undefined, extra: undefined };
            expect(
                make({
                    properties: { a: { type: 'string' } },
                    additionalProperties: false,
                    maxProperties: 0
                }).check(data)
            ).toBe(true);
            expect(make({ required: ['a'] }).check(data)).toBe(false);
        });
    });

    // Generated code changes how it reads an object with many optional properties once layouts vary.
    it('gives the same verdicts before and after seeing many layouts', () => {
        const names = ['a', 'b', 'c', 'd'];
        const { check } = make({
            type: 'object',
            properties: Object.fromEntries(['message', ...names].map(name => [name, { type: 'string' }])),
            required: ['message'],
            additionalProperties: false
        });
        class Field {
            message = '';
        }
        class Getter {
            get message() {
                return '';
            }
        }
        const cases: [unknown, boolean][] = [
            [{ message: '' }, true],
            [{ message: 1 }, false],
            [new Field(), true],
            [new Getter(), false],
            [new Error('not enumerable'), false],
            [Object.assign(new Error('not enumerable'), { extra: 1 }), false],
            [{ message: '', extra: undefined }, true],
            [{ message: '', extra: 1 }, false],
            [{ d: '', message: '' }, true],
            [{ message: '', d: 1 }, false],
            [{ a: '' }, false]
        ];
        const verdicts = () => cases.map(([data]) => [data, check(data)]);

        expect(verdicts()).toEqual(cases);
        for (let i = 0; i < 1000; i++) {
            const present = names.filter((_, bit) => i & (1 << bit));
            expect(check(Object.fromEntries([...present, 'message'].map(name => [name, ''])))).toBe(true);
        }
        expect(verdicts()).toEqual(cases);
    });

    describe('data nested deeper than the stack', () => {
        const list = { type: 'array', items: { $ref: '#/$defs/list' } };
        const deep: unknown = JSON.parse('['.repeat(200_000) + ']'.repeat(200_000));
        const circular: unknown[] = [];
        circular.push(circular);

        it.each([{ $ref: '#/$defs/list' }, { not: list }, { not: { not: list } }])('fails %j without throwing', schema => {
            const { check, validate } = make({ ...schema, $defs: { list } });
            for (const data of [deep, circular]) {
                expect(promptly(() => check(data))).toBe(false);
                expect(promptly(() => validate(data).valid)).toBe(false);
            }
        });

        it('fails uniqueItems without throwing', () => {
            expect(errors({ uniqueItems: true }, [deep, circular])).toEqual(['data is too large or too deeply nested to validate (depth)']);
        });
    });

    describe('errors', () => {
        it('names every problem and where it is', () => {
            const schema = {
                type: 'object',
                properties: {
                    state: { enum: ['open', 'closed'] },
                    labels: { items: { type: 'string' } },
                    'a/b~c': { minimum: 1 }
                },
                required: ['owner'],
                additionalProperties: false
            };
            expect(errors(schema, { state: 'merged', labels: ['bug', 7], 'a/b~c': 0, extra: true })).toEqual([
                "data must have required property 'owner' (required)",
                'data/state must be one of "open", "closed" (enum)',
                'data/labels/1 must be string (type)',
                'data/a~1b~0c must be >= 1 (minimum)',
                "data must NOT have additional property 'extra' (additionalProperties)"
            ]);
        });

        it('reports only the branch that a tag selects', () => {
            const block = (type: string, field: string) => ({
                type: 'object',
                properties: { type: { const: type } },
                required: ['type', field]
            });
            const schema = { oneOf: [block('text', 'text'), block('image', 'data')] };
            expect(errors(schema, { type: 'image' })).toEqual(["data must have required property 'data' (required)"]);
            expect(errors(schema, { type: 'video' })).toEqual(['data/type must be one of "text", "image" (oneOf)']);
        });

        it('stops at maxErrors', () => {
            expect(errors({ items: { type: 'string' } }, [1, 2, 3], { maxErrors: 2 })).toHaveLength(2);
        });

        it('keeps a missing property when other errors would reach maxErrors', () => {
            const schema = { items: { required: ['id'], additionalProperties: { type: 'string' } } };
            expect(errors(schema, [{ id: '' }, { a: 1, b: 2, c: 3 }], { maxErrors: 2 })).toEqual([
                "data/1 must have required property 'id' (required)",
                'data/1/a must be string (type)'
            ]);
        });

        it('leaves earlier results alone', () => {
            const { validate } = make({ items: { required: ['a'] } });
            const first = validate([{}]);
            const copy = structuredClone(first);
            validate([{ a: 1 }, {}]);
            expect(first).toEqual(copy);
        });
    });

    describe('malformed schemas', () => {
        it.each<unknown>([
            null,
            'string',
            [[]],
            { type: 'text' },
            { pattern: '(' },
            { patternProperties: { '(': false } },
            { required: 'a' },
            { enum: 'a' },
            { anyOf: {} },
            { properties: { a: 1 } },
            { multipleOf: 0 },
            { minLength: -1 },
            { minimum: NaN },
            { $ref: 1 },
            { $ref: '#/$defs/missing' },
            { $ref: '#/%' },
            { $ref: 'https://example.com/never-fetched' },
            { $schema: 'https://example.com/unknown-dialect' }
        ])('refuses %j', schema => {
            expect(() => make(schema as Schema)).toThrow(SchemaError);
        });

        it('says where the fault is', () => {
            expect(() => make({ properties: { a: { items: { type: 'text' } } } })).toThrow(
                expect.objectContaining({ schemaPath: '/properties/a/items/type' })
            );
        });
    });
});
