import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, isSpecType, Server } from '@modelcontextprotocol/server';
import { describe, expect, test } from 'vitest';

const info = { name: 'test', version: '1.0.0' };
const sent = { a: { b: ['NUMBER'] } };

describe.each(['1e999', '-1e999'])('%s in a free-form JSON value', literal => {
    const received = { a: { b: [Number(literal)] } };
    // JSON.stringify cannot write these numbers, so they are spliced into the text.
    const splice = (text: string) => text.replaceAll('"NUMBER"', literal);

    test.each(['legacy', { pin: '2026-07-28' }] as const)('is accepted by server and client (%j)', async mode => {
        const handler = createMcpHandler(() => {
            const server = new Server(info, { capabilities: { tools: {}, experimental: sent } });
            server.setRequestHandler('tools/list', () => ({ tools: [{ name: 't', inputSchema: { type: 'object', properties: sent } }] }));
            return server;
        });
        const transport = new StreamableHTTPClientTransport(new URL('http://localhost/'), {
            fetch: async (url, init) => {
                const response = await handler.fetch(new Request(url, { ...init, body: init?.body && splice(String(init.body)) }));
                return new Response(splice(await response.text()), response);
            }
        });
        const client = new Client(info, { capabilities: { experimental: sent }, versionNegotiation: { mode } });

        await client.connect(transport);
        const { tools } = await client.listTools();

        expect(client.getServerCapabilities()?.experimental).toEqual(received);
        expect(tools[0]?.inputSchema.properties).toEqual(received);
        await client.close();
    });

    test('is accepted by the public schema', () => {
        expect(isSpecType.JSONValue(received)).toBe(true);
    });
});
