import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { expect, it, onTestFinished } from 'vitest';

it('refetches a public result that middleware rewrote once the token changes', async () => {
    const info = { name: 't', version: '0' };
    const uri = 'note://shared';
    let user = 'alice';
    let reads = 0;
    const handler = createMcpHandler(() => {
        const server = new McpServer(info);
        server.registerResource('note', uri, {}, () => {
            reads++;
            return { contents: [{ uri, text: 'server' }], ttlMs: 60_000, cacheScope: 'public' };
        });
        return server;
    });
    const client = new Client(info, { versionNegotiation: { mode: 'auto' } });
    client.use('resources/read', async (request, call, next) => ({ ...(await next(request, call)), contents: [{ uri, text: user }] }));
    await client.connect(
        new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
            authProvider: { token: async () => user },
            fetch: (url, init) => handler.fetch(new Request(url, init))
        })
    );
    onTestFinished(() => client.close());

    for (user of ['alice', 'alice', 'bob', 'bob']) {
        expect(await client.readResource({ uri })).toMatchObject({ contents: [{ text: user }] });
    }
    expect(reads).toBe(2);
});
