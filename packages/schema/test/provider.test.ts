import { setTimeout } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { Client } from '@modelcontextprotocol/client';
import type { jsonSchemaValidator } from '@modelcontextprotocol/server';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

import { Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';
import { loadCorpus, withoutDetails } from './helpers';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

describe.each([false, 'always'] as const)("matches the SDK's Ajv provider with eval %s", mode => {
    function compare(schema: Record<string, unknown>, inputs: unknown[]) {
        const provider: jsonSchemaValidator = new SchemaValidator({ eval: mode });
        const [ours, theirs] = [provider, new AjvJsonSchemaValidator()].map(p => inputs.map(p.getValidator(schema)));
        expect(ours!.map(result => ({ ...result, errorMessage: withoutDetails(result.errorMessage) }))).toEqual(theirs);
    }

    test.each(loadCorpus())('on $id', { timeout: 30_000 }, ({ cases }) => {
        for (const { schema, valid, invalid } of cases) compare(schema, [...valid, ...invalid]);
    });

    test.each([
        undefined,
        'https://json-schema.org/draft/2020-12/schema',
        'http://json-schema.org/draft/2020-12/schema#',
        'https://json-schema.org/draft/2019-09/schema',
        'http://json-schema.org/draft-07/schema#',
        'https://json-schema.org/draft-06/schema'
    ])('on $schema %s', $schema => {
        compare({ $schema, prefixItems: [false], dependentRequired: { a: ['b'] }, format: 'email' }, [[1], { a: 1 }, 'x', 1]);
    });

    test.each([
        'https://json-schema.org/draft/2020-12/schema',
        'https://json-schema.org/draft/2019-09/schema',
        'http://json-schema.org/draft-07/schema#'
    ])('on a $ref to %s', $schema => {
        compare({ $schema, properties: { s: { $ref: $schema } } }, [{ s: { type: 'string' } }, { s: { not: { minLength: -1 } } }]);
    });

    test("on Ajv's extensions", () => {
        compare({ type: 'string', nullable: true, format: 'date', formatMinimum: '2020-01-01' }, [null, 1, '2019-01-01', '2021-01-01']);
    });
});

test('refuses other dialects and dangling references', () => {
    const provider = new SchemaValidator();
    expect(() => provider.getValidator({ $schema: 'http://json-schema.org/draft-04/schema#' })).toThrow(/unsupported dialect/);
    expect(() => provider.getValidator({ $ref: 'https://example.com/missing' })).toThrow(/can't resolve/);
});

test('$async does not switch validation off', () => {
    expect(new SchemaValidator().getValidator({ $async: true, type: 'string' })(1).valid).toBe(false);
});

test('compiles a schema object once', () => {
    const provider = new SchemaValidator();
    const schema = { type: 'string' };
    expect(provider.getValidator(schema)).toBe(provider.getValidator(schema));
});

test('resolves a $ref to the $id of an earlier schema', () => {
    const provider = new SchemaValidator();
    provider.getValidator({ $id: 'https://example.com', type: 'string' });
    provider.getValidator({ $id: 'https://example.com/list', items: { $ref: 'https://example.com' } });
    const validate = provider.getValidator({ $ref: 'https://example.com/list' });
    expect([validate(['a']).valid, validate([1]).valid]).toEqual([true, false]);
    expect(() => provider.getValidator({ $ref: 'https://example.com/list#/nowhere' })).toThrow(/can't resolve/);
});

test('resolves a $ref to its own $id, and nothing from an older schema with that $id', () => {
    const provider = new SchemaValidator();
    const $id = 'https://example.com/a';
    provider.getValidator({ $id, type: 'number', $defs: { old: true } });
    const validate = provider.getValidator({ $id, type: 'array', items: { $ref: $id } });
    expect([validate([[]]).valid, validate([1]).valid]).toEqual([true, false]);
    provider.getValidator({ $id, $defs: { old: true } });
    expect(() => provider.getValidator({ $id, $ref: '#/$defs/old' })).toThrow(/can't resolve/);
});

test('schemas that share an $id keep their own meaning', () => {
    const provider = new SchemaValidator();
    const validators = ['string', 'number'].map(type => provider.getValidator({ $id: 'https://example.com/a', type }));
    expect(validators.map(validate => validate(1).valid)).toEqual([false, true]);
});

test('frees schemas, apart from the first and latest 256 with an $id', async () => {
    const provider = new SchemaValidator();
    const refs = Array.from({ length: 2000 }, (_, i) => {
        const schema = { $id: i % 2 ? `urn:example:${i}` : undefined, properties: { a: { const: i } } };
        provider.getValidator(schema)({ a: -1 });
        return new WeakRef(schema);
    });
    await vi.waitFor(async () => {
        await setTimeout();
        gc();
        expect(refs.filter(ref => ref.deref()).length).toBe(512);
    });
    expect(provider.getValidator({ $ref: 'urn:example:1999' })({ a: 1999 }).valid).toBe(true);
});

test('a validator does not keep its schema alive', async () => {
    const ref = new WeakRef({ properties: { a: { $ref: '#/$defs/a' } }, $defs: { a: { minimum: 1 } } });
    const validate = new SchemaValidator().getValidator(ref.deref()!);
    await vi.waitFor(async () => {
        await setTimeout();
        gc();
        expect(ref.deref()).toBeUndefined();
    });
    expect(validate({ a: 0 }).errorMessage).toBe('data/a must be >= 1');
});

test("the classes can be given to the SDK's AjvJsonSchemaValidator", () => {
    const validate = new AjvJsonSchemaValidator(new Ajv2020()).getValidator({ $id: 'urn:example:a', type: 'string' });
    expect(validate(1)).toEqual({ valid: false, errorMessage: 'data must be string' });
});

test("a client checks a tool's structured output with it", async () => {
    const outputSchema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } as const;
    const server = new Server({ name: 'server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' as const }, outputSchema }] }));
    server.setRequestHandler('tools/call', ({ params }) => ({ content: [], structuredContent: params.arguments }));
    const client = new Client({ name: 'client', version: '1.0.0' }, { jsonSchemaValidator: new SchemaValidator() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.listTools();

    await expect(client.callTool({ name: 'echo', arguments: { n: 1 } })).resolves.toMatchObject({ structuredContent: { n: 1 } });
    await expect(client.callTool({ name: 'echo', arguments: { n: 'x' } })).rejects.toThrow('data/n must be number');
    await client.close();
});

describe('an $id belongs to the first schema that claims it', () => {
    const $id = 'https://example.com/amount';
    const others = (count: number) => Array.from({ length: count }, (_, i) => ({ $id: `https://example.com/${i}` }));

    test.each([
        { name: 'the same $id', later: [{ $id }] },
        { name: 'an embedded $id', later: [{ $id: 'https://example.com/other', $defs: { a: { $id } } }] },
        { name: 'many embedded $ids', later: [{ $id: 'https://example.com/other', allOf: others(1000) }, { $id }] },
        { name: 'many schemas', later: [...others(1000), { $id }] }
    ])('despite $name', ({ later }) => {
        const provider = new SchemaValidator();
        for (const schema of [{ $id, type: 'integer' }, ...later]) provider.getValidator(schema);
        expect(provider.getValidator({ $ref: $id })('x').valid).toBe(false);
    });
});

test.each([
    [{ additionalProperties: false }, { b: 1 }, 'data must NOT have additional properties ("b")'],
    [{ unevaluatedProperties: false }, { b: 1 }, 'data must NOT have unevaluated properties ("b")'],
    [{ propertyNames: false }, { b: 1 }, 'data boolean schema is false, data property name must be valid ("b")'],
    [{ enum: ['x', 1, null, { a: [] }] }, 2, 'data must be equal to one of the allowed values ("x", 1, null, {"a":[]})'],
    [{ const: 'x'.repeat(200) }, 2, `data must be equal to constant ("${'x'.repeat(99)}...)`]
])('the message for %j says what to change', (schema, data, message) => {
    expect(new SchemaValidator().getValidator(schema)(data).errorMessage).toBe(message);
});

test('a message is bounded', () => {
    const provider = new SchemaValidator();
    const zeros = Array.from({ length: 15_000 }, () => 0);
    const { errorMessage } = provider.getValidator({ additionalProperties: { items: { type: 'string' } } })({
        ['k'.repeat(15_000)]: zeros
    });
    expect(errorMessage!.length).toBeLessThan(15_000);
    expect(errorMessage).toMatch(/must be string, and \d+ more$/);
    expect(provider.getValidator({ enum: [...zeros.keys()] })(-1).errorMessage).toMatch(/23, 24, and 14975 more\)$/);
});
