import { AsyncLocalStorage } from 'node:async_hooks';

import type { AuthProvider, ClientOptions } from '@modelcontextprotocol/client';
import { Client, InMemoryResponseCacheStore, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

async function connect(token: AuthProvider['token'], options?: ClientOptions, hint?: { ttlMs?: number; cacheScope?: 'public' }) {
    const cache = { ttlMs: 60_000, cacheScope: 'private' as const, ...hint };
    const onRead = vi.fn();
    const handler = createMcpHandler(({ authInfo }) => {
        const value = authInfo!.token;
        const server = new Server({ name: 's', version: '1' }, { capabilities: { resources: {}, tools: {} } });
        server.setRequestHandler('resources/read', ({ params }) => {
            onRead();
            return { contents: [{ uri: params.uri, text: value }], ...cache };
        });
        server.setRequestHandler('tools/list', () => ({
            tools: [
                {
                    name: 't',
                    title: value,
                    inputSchema: { type: 'object' as const },
                    outputSchema: { type: 'object' as const, required: ['n'] }
                }
            ],
            ...cache
        }));
        server.setRequestHandler('tools/call', () => ({ content: [], structuredContent: {} }));
        return server;
    });
    const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, ...options });
    await client.connect(
        new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
            authProvider: { token },
            fetch: async (url, init) => {
                const request = new Request(url, init);
                const bearer = request.headers.get('authorization')?.slice('Bearer '.length);
                if (!bearer) return new Response(null, { status: 401 });
                return handler.fetch(request, { authInfo: { token: bearer, clientId: 'c', scopes: [] } });
            }
        })
    );
    onTestFinished(() => client.close());
    const read = () => client.readResource({ uri: 'test://doc' }).then(({ contents }) => (contents[0] as { text: string }).text);
    const list = () => client.listTools().then(({ tools }) => tools[0]?.title);
    return { client, read, list, onRead };
}

const tokenOf = (value: string) => vi.fn<AuthProvider['token']>().mockResolvedValue(value);

describe('cached results and token changes', () => {
    it('refetches after the token changes, then caches again', async () => {
        const token = tokenOf('token-1');
        const { read, list, onRead } = await connect(token);
        expect([await read(), await read(), await list()]).toEqual(['token-1', 'token-1', 'token-1']);
        token.mockResolvedValue('token-2');
        expect([await read(), await read(), await list()]).toEqual(['token-2', 'token-2', 'token-2']);
        expect(onRead).toHaveBeenCalledTimes(2);
    });

    it('rejects when the token is gone or cannot be read', async () => {
        const token = tokenOf('token-1');
        const { read } = await connect(token);
        await read();
        token.mockRejectedValue(new Error('locked'));
        await expect(read()).rejects.toThrow('locked');
        token.mockResolvedValue(undefined);
        await expect(read()).rejects.toThrow(UnauthorizedError);
    });

    it('honours timeout and abort while token() stalls', async () => {
        const token = tokenOf('token-1');
        const { client, list } = await connect(token);
        await list();
        token.mockReturnValue(new Promise(() => {}));
        await expect(client.listTools(undefined, { timeout: 10 })).rejects.toThrow('timed out');
        await expect(client.listTools(undefined, { signal: AbortSignal.abort('stop') })).rejects.toThrow('stop');
        await expect(client.listTools(undefined, { signal: AbortSignal.timeout(10) })).rejects.toThrow('aborted');
    });

    it('refetches a result that was in flight when the token changed', async () => {
        const token = tokenOf('token-1');
        const { read, onRead } = await connect(token);
        onRead.mockImplementationOnce(() => token.mockResolvedValue('token-2'));
        expect([await read(), await read()]).toEqual(['token-1', 'token-2']);
    });

    it('follows a token chosen per call', async () => {
        const caller = new AsyncLocalStorage<string>();
        const { read } = await connect(async () => caller.getStore() ?? 'token-1');
        const values = ['token-1', 'token-2', 'token-2', 'token-1'];
        for (let round = 0; round < 3; round++) {
            expect(await Promise.all(values.map(value => caller.run(value, read)))).toEqual(values);
        }
    });

    it("serves another client's entry from a shared store only until the token changes", async () => {
        const responseCacheStore = new InMemoryResponseCacheStore();
        const token = tokenOf('token-1');
        const first = await connect(token, { responseCacheStore });
        const second = await connect(token, { responseCacheStore });
        await first.read();
        expect(await second.read()).toBe('token-1');
        expect(second.onRead).not.toHaveBeenCalled();
        token.mockResolvedValue('token-2');
        expect(await second.read()).toBe('token-2');
    });

    it.each([
        ['a public result', {}, { cacheScope: 'public' as const }],
        ['a result under a cachePartition', { cachePartition: 'token-1' }, {}]
    ])('keeps %s across a token change', async (_name, options, hint) => {
        const token = tokenOf('token-1');
        const { read, onRead } = await connect(token, options, hint);
        await read();
        token.mockResolvedValue('token-2');
        await read();
        expect(onRead).toHaveBeenCalledTimes(1);
    });

    it('keeps validating tool output after a token refresh', async () => {
        const token = tokenOf('token-1');
        const { client, read, list } = await connect(token);
        await list();
        token.mockResolvedValue('token-2');
        await read();
        await expect(client.callTool({ name: 't' })).rejects.toThrow('output schema');
    });

    it('reads the token once per request when nothing is cacheable', async () => {
        const token = tokenOf('token-1');
        const { list } = await connect(token, {}, { ttlMs: 0 });
        token.mockClear();
        await list();
        await list();
        expect(token).toHaveBeenCalledTimes(2);
    });
});
