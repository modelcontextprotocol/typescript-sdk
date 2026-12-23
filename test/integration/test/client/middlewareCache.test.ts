import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { expect, it, onTestFinished } from 'vitest';
import * as z from 'zod/v4';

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
    client.useOutgoing('resources/read', async (request, _ctx, next) => ({ ...(await next(request)), contents: [{ uri, text: user }] }));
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

async function connected(token = () => 'alice') {
    const info = { name: 't', version: '0' };
    const handler = createMcpHandler(() => {
        const server = new McpServer(info);
        server.registerTool('count', { outputSchema: z.object({ n: z.number() }) }, () => ({ content: [], structuredContent: { n: 1 } }));
        return server;
    });
    const client = new Client(info, { versionNegotiation: { mode: 'auto' } });
    const connect = () =>
        client.connect(
            new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
                authProvider: { token: async () => token() },
                fetch: (url, init) => handler.fetch(new Request(url, init))
            })
        );
    await connect();
    onTestFinished(() => client.close());
    return { client, connect };
}

it('drops a wrapped list on list_changed and on close', async () => {
    const { client, connect } = await connected();
    let runs = 0;
    client.useOutgoing('tools/list', () => ({ tools: [], ttlMs: 60_000, run: ++runs }));
    await client.listTools();
    expect(await client.listTools()).toMatchObject({ run: 1 });
    client.transport?.onmessage?.({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    expect(await client.listTools()).toMatchObject({ run: 2 });
    await client.close();
    await connect();
    expect(await client.listTools()).toMatchObject({ run: 3 });
});

it('never serves a local answer made under another token', async () => {
    let user = 'alice';
    const { client } = await connected(() => user);
    client.useOutgoing('tools/list', () => ({ tools: [], ttlMs: 60_000, user }));
    client.useOutgoing('resources/read', () => ({ contents: [], ttlMs: 60_000, user }));
    for (const call of [() => client.listTools(), () => client.readResource({ uri: 'note://a' })]) {
        for (user of ['bob', 'alice']) expect(await call()).toMatchObject({ user });
    }
});

it('validates output against the earlier list until a wrapped one replaces it', async () => {
    const { client } = await connected();
    await client.listTools();
    client.useOutgoing('tools/list', () => ({ tools: [] }));
    client.useOutgoing('tools/call', () => ({ content: [] }));
    await expect(client.callTool({ name: 'count' })).rejects.toThrow('has an output schema');
    await client.listTools();
    expect(await client.callTool({ name: 'count' })).toEqual({ content: [] });
});

it('does not cache a result that middleware held across a reconnect', async () => {
    const uri = 'note://mine';
    const client = new Client({ name: 't', version: '0' }, { defaultCacheTtlMs: 60_000, cachePartition: 'alice' });
    const connect = (name: string) => {
        const handler = createMcpHandler(() => {
            const server = new McpServer({ name, version: '0' });
            server.registerResource(name, uri, {}, () => ({ contents: [{ uri, text: name }] }));
            return server;
        });
        return client.connect(
            new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
                fetch: (url, init) => handler.fetch(new Request(url, init))
            })
        );
    };
    const held: (() => void)[] = [];
    const hold = () => held.length < 2 && new Promise<void>(resolve => held.push(resolve));
    client.useOutgoing('resources/read', (request, _ctx, next) => next(request).finally(hold));
    client.useOutgoing('resources/list', (request, _ctx, next) => next(request).finally(hold));
    const fetchBoth = () => Promise.all([client.readResource({ uri }), client.listResources()]);
    onTestFinished(() => client.close());

    await connect('old');
    const pending = expect(fetchBoth()).rejects.toThrow('Connection closed');
    await expect.poll(() => held.length).toBe(2);
    await client.close();
    await connect('new');
    for (const release of held) release();
    await pending;
    expect(await fetchBoth()).toMatchObject([{ contents: [{ text: 'new' }] }, { resources: [{ name: 'new' }] }]);
});
