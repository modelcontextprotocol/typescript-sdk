/**
 * Regression test for https://github.com/modelcontextprotocol/typescript-sdk/issues/2084
 */

import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import * as z4 from 'zod/v4';
import { zodTestMatrix } from '../../src/__fixtures__/zodTestMatrix.js';
import { Client } from '../../src/client/index.js';
import { InMemoryTransport } from '../../src/inMemory.js';
import { McpServer } from '../../src/server/mcp.js';
import type { AnyObjectSchema } from '../../src/server/zod-compat.js';
import { AjvJsonSchemaValidator } from '../../src/validation/ajv-provider.js';

const DRAFT_07 = 'http://json-schema.org/draft-07/schema#';
const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

async function listAndCallEcho(schema: AnyObjectSchema, value: Record<string, unknown>, ajv?: Ajv) {
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    server.registerTool('echo', { inputSchema: schema, outputSchema: schema }, () => ({ content: [], structuredContent: value }));
    const client = new Client({ name: 'test', version: '1.0.0' }, { jsonSchemaValidator: new AjvJsonSchemaValidator(ajv) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const { tools } = await client.listTools();
    const result = await client.callTool({ name: 'echo', arguments: value });
    expect(result.structuredContent).toEqual(value);
    return tools[0];
}

describe('Issue #2084: tool schema dialect', () => {
    describe.each(zodTestMatrix)('$zodVersionLabel', ({ z }) => {
        describe.each([
            { dialect: '2020-12', Engine: Ajv2020 },
            { dialect: 'draft-07', Engine: Ajv }
        ])('client that only supports $dialect', ({ Engine }) => {
            test('calls a tool, whose schemas have no $schema', async () => {
                const tool = await listAndCallEcho(z.object({ items: z.array(z.string()) }), { items: ['a'] }, new Engine());

                expect(tool.inputSchema).not.toHaveProperty('$schema');
                expect(tool.outputSchema).not.toHaveProperty('$schema');
            });

            test('calls a tool with a recursive schema', async () => {
                const tree: z4.ZodType = z.object({ children: z.array(z.lazy(() => tree)) });
                const ajv = new Engine();

                const tool = await listAndCallEcho(z.object({ tree }), { tree: { children: [{ children: [] }] } }, ajv);

                expect(ajv.validate(tool.outputSchema!, { tree: { children: [{ children: 1 }] } })).toBe(false);
            });
        });

        test('a default value with type and items keys is not taken for a tuple', async () => {
            const page = z.object({ type: z.string(), items: z.array(z.string()) }).default({ type: 'list', items: [] });

            const tool = await listAndCallEcho(z.object({ page }), { page: { type: 'list', items: ['a'] } }, new Ajv2020());

            expect(tool.inputSchema).not.toHaveProperty('$schema');
        });

        const withTuple = z.object({ rows: z.array(z.tuple([z.string(), z.number()]).nullable()) });

        test('an outputSchema with a tuple stays draft-07, which the default client validates', async () => {
            const tool = await listAndCallEcho(withTuple, { rows: [['a', 1]] });

            expect(tool.outputSchema?.$schema).toBe(DRAFT_07);
            expect(new AjvJsonSchemaValidator().getValidator(tool.outputSchema!)({ rows: [[1, 'a']] }).valid).toBe(false);
        });

        test('an inputSchema with a tuple stays draft-07', async () => {
            const tool = await listAndCallEcho(withTuple, { rows: [['a', 1]] });

            expect(tool.inputSchema.$schema).toBe(DRAFT_07);
            const validate = new Ajv({ strictTuples: false }).compile(tool.inputSchema);
            expect(validate({ rows: [['a', 1]] })).toBe(true);
            expect(validate({ rows: [[1, 'a']] })).toBe(false);
        });
    });

    test('Zod 4 subschemas are listed under $defs', async () => {
        const tool = await listAndCallEcho(z4.object({ payload: z4.json() }), { payload: { a: [1] } });

        expect(tool.inputSchema).toHaveProperty('$defs');
        expect(tool.outputSchema).toHaveProperty('$defs');
        expect(JSON.stringify(tool)).not.toContain('definitions');
    });

    test('hand-written $defs on a Zod 4 root are kept beside generated ones', async () => {
        const schema = z4
            .object({ id: z4.any().meta({ $ref: '#/$defs/Id' }), payload: z4.json() })
            .meta({ $defs: { Id: { type: 'string' } } });

        const tool = await listAndCallEcho(schema, { id: 'a', payload: [1] });

        expect(new Ajv().validate(tool.inputSchema, { id: 1, payload: [1] })).toBe(false);
    });

    test.each([
        [DRAFT_07, Ajv],
        [DRAFT_2020_12, Ajv2020]
    ])('%s set through Zod 4 metadata picks the dialect', async ($schema, Engine) => {
        const plain = z4.object({ a: z4.string() }).meta({ $schema });
        const tuple = z4.object({ a: z4.tuple([z4.string(), z4.number()]) }).meta({ $schema });

        for (const tool of [
            await listAndCallEcho(plain, { a: 'a' }, new Engine()),
            await listAndCallEcho(tuple, { a: ['a', 1] }, new Engine({ strictTuples: false }))
        ]) {
            expect(tool).toMatchObject({ inputSchema: { $schema }, outputSchema: { $schema } });
            expect(new Engine({ strictTuples: false }).validate(tool.inputSchema, { a: [1, 'a'] })).toBe(false);
        }
    });
});
