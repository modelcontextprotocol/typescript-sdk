import type { jsonSchemaValidator } from '@modelcontextprotocol/server';
import { afterEach, expect, test, vi } from 'vitest';
import { SchemaError } from '../src/index.ts';
import { SchemaValidator, precompile } from '../src/mcp.ts';

const tool = (name: string, property: object = { type: 'string' }) => ({
    type: 'object',
    properties: { [name]: property },
    required: [name]
});

afterEach(() => void vi.unstubAllGlobals());

test("implements the SDK's interface", () => {
    const provider: jsonSchemaValidator = new SchemaValidator();
    const validate = provider.getValidator({
        type: 'object',
        properties: { a: { type: 'string' } },
        required: ['b']
    });
    expect(validate({ b: 1 })).toStrictEqual({
        valid: true,
        data: { b: 1 },
        errorMessage: undefined
    });
    expect(validate({ a: 1 })).toStrictEqual({
        valid: false,
        data: undefined,
        errorMessage: "data must have required property 'b', data/a must be string"
    });
});

test('checks formats unless told not to, without sharing validators between option sets', () => {
    const schema = { format: 'email' };
    expect(new SchemaValidator().getValidator(schema)('nope').valid).toBe(false);
    expect(new SchemaValidator({ maxErrors: 1 }).getValidator(schema)('nope').valid).toBe(false);
    expect(new SchemaValidator({ formats: {} }).getValidator(schema)('nope').valid).toBe(true);
});

test('providers share the validator for a schema object', () => {
    const schema = tool('shared');
    expect(new SchemaValidator().getValidator(schema)).toBe(new SchemaValidator().getValidator(schema));
});

test('schemas with the same $id stay separate', () => {
    const provider = new SchemaValidator();
    precompile([{ $id: 'https://example.com/a', type: 'string' }]);
    expect(provider.getValidator({ $id: 'https://example.com/a', type: 'number' })(1).valid).toBe(true);
    expect(() => provider.getValidator({ $ref: 'https://example.com/a' })).toThrow(SchemaError);
});

test('a precompiled validator serves equal schemas and no others', () => {
    precompile([tool('id', { enum: [1, 2] }), tool('id', { enum: [1, 3] })]);
    const get = (values: number[]) => new SchemaValidator().getValidator(tool('id', { enum: values }));
    expect(get([1, 2]).engine).toBe('codegen');
    expect(get([1, 3]).engine).toBe('codegen');
    expect(get([1, 4]).engine).toBe('interpreter');
    expect([2, 3, 4].map(n => get([1, n])({ id: 3 }).valid)).toEqual([false, true, false]);
});

test('changing a schema after precompile does not affect other schemas', () => {
    const property = { type: 'string' };
    precompile([tool('changed', property)]);
    property.type = 'number';
    const provider = new SchemaValidator();
    expect(provider.getValidator(tool('changed'))({ changed: 'a' }).valid).toBe(true);
    expect(provider.getValidator(tool('changed', { type: 'number' }))({ changed: 1 }).valid).toBe(true);
});

test('an instance with options can precompile', () => {
    const provider = new SchemaValidator({ formats: { even: s => s.length % 2 === 0 } });
    provider.precompile([{ format: 'even' }]);
    const validate = provider.getValidator({ format: 'even' });
    expect([validate.engine, validate('a').valid]).toEqual(['codegen', false]);
});

test.each([
    ['auto', 'interpreter', 'codegen'],
    ['interpreter', 'interpreter', 'interpreter'],
    ['codegen', 'codegen', 'codegen']
] as const)('engine %s starts as %s and is %s when hot', (engine, cold, hot) => {
    const validate = new SchemaValidator({ engine }).getValidator(tool('a'));
    expect(validate.engine).toBe(cold);
    for (let i = 0; i < 2000; i++) expect(validate({ a: i % 3 ? 'x' : 1 }).valid).toBe(i % 3 > 0);
    expect(validate.engine).toBe(hot);
});

test('a hot validator keeps working when eval is refused', async () => {
    vi.resetModules();
    const fresh = await import('../src/mcp.ts');
    const validate = new fresh.SchemaValidator().getValidator(tool('a'));
    let attempts = 0;
    vi.stubGlobal('Function', function () {
        attempts++;
        throw new EvalError('refused');
    });
    const results = Array.from({ length: 3000 }, () => validate({ a: 'x' }).valid);
    vi.unstubAllGlobals();
    expect([attempts, validate.engine, results.every(Boolean)]).toEqual([1, 'interpreter', true]);
});

test('generates code straight away in Workers', async () => {
    vi.resetModules();
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const fresh = await import('../src/mcp.ts');
    expect(new fresh.SchemaValidator().getValidator(tool('a')).engine).toBe('codegen');
});

test.each([{ pattern: '(' }, { $ref: '#/missing' }, { $schema: 'https://example.com/dialect' }])('getValidator throws for %j', schema => {
    expect(() => new SchemaValidator().getValidator(schema)).toThrow(SchemaError);
});

test('the error message stays small when the data has huge keys', () => {
    const validate = new SchemaValidator().getValidator({
        additionalProperties: { items: { type: 'string' } }
    });
    const { errorMessage } = validate({ ['k'.repeat(1e6)]: Array(100).fill(0) });
    expect(errorMessage).toHaveLength(8192);
    expect(errorMessage).toMatch(/^data\/k+…k+\/0 must be string$/);
});
