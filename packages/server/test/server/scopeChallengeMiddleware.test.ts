import type { JSONRPCRequest, RequestMiddleware, ServerContext } from '@modelcontextprotocol/core-internal';
import { CLIENT_CAPABILITIES_META_KEY, InMemoryTransport, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import { createMcpHandler } from '../../src/server/createMcpHandler';
import { McpServer } from '../../src/server/mcp';
import type { ScopeChallengeHandler } from '../../src/server/scopeChallenge';
import { requireScopes } from '../../src/server/scopeChallenge';

type Params = { name?: string; uri?: string; arguments?: Record<string, unknown>; requestState?: string };

const challenged = { code: -32_600, message: 'Insufficient scope', data: { requiredScopes: ['notes'] } };

function withParams(params: Params): RequestMiddleware<ServerContext> {
    return (request, ctx, next) => next({ ...request, params: { ...request.params, ...params } }, ctx);
}

function createServer(callback: ScopeChallengeHandler = requireScopes('notes')) {
    const server = new McpServer({ name: 'notes', version: '1.0.0' });
    const scopeChallenge = vi.fn(callback);
    const run = vi.fn((_input: unknown) => ({ content: [], contents: [], messages: [] }));
    server.registerTool(
        'notes',
        { inputSchema: z.object({ folder: z.string().optional(), tags: z.array(z.string()).optional() }), scopeChallenge },
        run
    );
    server.registerPrompt('notes', { scopeChallenge }, run);
    server.registerResource('notes', 'app://notes', { scopeChallenge }, run);
    return { server, scopeChallenge, run };
}

describe.each(['2025-11-25', '2026-07-28'])('scopeChallenge with middleware on %s', version => {
    const _meta = version === '2026-07-28' ? { [PROTOCOL_VERSION_META_KEY]: version, [CLIENT_CAPABILITIES_META_KEY]: {} } : undefined;

    async function send(server: McpServer, method: string, params: Params, scopes: string[] = []) {
        const response = await createMcpHandler(() => server).fetch(
            new Request('http://localhost/mcp', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': version,
                    'mcp-method': method,
                    'mcp-name': params.name ?? params.uri!
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } })
            }),
            { authInfo: { token: 'token', clientId: 'client', scopes } }
        );
        return JSON.parse(/{.*}/.exec(await response.text())![0]) as { result?: unknown; error?: unknown };
    }

    it.each([
        ['tools/call', { name: 'memos' }, { name: 'notes' }],
        ['prompts/get', { name: 'memos' }, { name: 'notes' }],
        ['resources/read', { uri: 'app://memos' }, { uri: 'app://notes' }]
    ] as const)('applies to the %s request passed to next', async (method, sent, passed) => {
        for (const scopes of [[], ['notes']]) {
            const { server, run } = createServer();
            server.server.useIncoming(method, withParams(passed));

            const { error } = await send(server, method, sent, scopes);

            expect(error).toEqual(scopes.length === 0 ? challenged : undefined);
            expect(run).toHaveBeenCalledTimes(scopes.length);
        }
    });

    it('sees arguments changed in place', async () => {
        const { server, run } = createServer(({ request }) =>
            (request.params as Params).arguments?.folder === 'all' ? { scopes: ['notes'] } : undefined
        );
        server.server.useIncoming('tools/call', (request, ctx, next) => {
            (request.params as Params).arguments!.folder ??= 'all';
            return next(request, ctx);
        });

        expect(await send(server, 'tools/call', { name: 'notes', arguments: {} })).toMatchObject({ error: challenged });
        expect(run).not.toHaveBeenCalled();
    });

    it.each([
        ['Infinity', null, Infinity],
        ['a Date', new Date(0).toISOString(), new Date(0)],
        ['a Map', {}, new Map([['key', 1]])],
        ['an object with toJSON', 'text', { toJSON: () => 'text' }]
    ])('sees a change to %s that serializes the same', async (_name, sent, passed) => {
        const { server, scopeChallenge } = createServer();
        server.server.useIncoming('tools/call', withParams({ arguments: { value: passed } }));

        await send(server, 'tools/call', { name: 'notes', arguments: { value: sent } }, ['notes']);

        expect(scopeChallenge.mock.calls).toEqual(
            [sent, passed].map(value => [
                {
                    request: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes', arguments: { value }, _meta } },
                    authInfo: { token: 'token', clientId: 'client', scopes: ['notes'] }
                }
            ])
        );
    });

    it("answers with the callback's errorDescription", async () => {
        const { server } = createServer(() => ({ scopes: ['notes'], errorDescription: 'Notes access needed' }));
        server.server.useIncoming('tools/call', withParams({ name: 'notes' }));

        const { error } = await send(server, 'tools/call', { name: 'memos' });

        expect(error).toEqual({ ...challenged, message: 'Notes access needed' });
    });

    it('copies dates, maps and sets, and shares class instances', async () => {
        const { server, scopeChallenge, run } = createServer();
        server.registerTool('search', { inputSchema: z.looseObject({}), scopeChallenge }, run);
        const url = new URL('app://notes');
        const values = () => ({ date: new Date(0), map: new Map([['key', [1]]]), set: new Set([1]), bare: Object.create(null), url });
        server.server.useIncoming('tools/call', (request, ctx, next) => {
            const passed = values();
            const result = next({ ...request, params: { ...request.params, arguments: passed } }, ctx);
            passed.date.setTime(1);
            passed.map.get('key')!.push(2);
            passed.set.add(2);
            passed.bare.key = 1;
            return result;
        });

        await send(server, 'tools/call', { name: 'search' }, ['notes']);

        expect(run.mock.calls[0]![0]).toEqual(values());
        expect((run.mock.calls[0]![0] as { url: URL }).url).toBe(url);
    });

    it('runs once when the params are the same', async () => {
        const { server, scopeChallenge, run } = createServer();
        server.server.useIncoming('tools/call', withParams({}));

        await send(server, 'tools/call', { name: 'notes' }, ['notes']);

        expect(scopeChallenge).toHaveBeenCalledOnce();
        expect(run).toHaveBeenCalledOnce();
    });

    it('gets the same context as for a direct request', async () => {
        const [direct, renamed] = [createServer(), createServer()];
        renamed.server.server.useIncoming('tools/call', withParams({ name: 'notes' }));

        await send(direct.server, 'tools/call', { name: 'notes', requestState: 'state' });
        await send(renamed.server, 'tools/call', { name: 'memos', requestState: 'state' });

        expect(renamed.scopeChallenge.mock.calls).toEqual(direct.scopeChallenge.mock.calls);
    });

    it('keeps the params of concurrent next calls apart', async () => {
        const { server, run } = createServer();
        server.server.useIncoming('tools/call', async (request, ctx, next) => {
            const results = ['a', 'b'].map(tag => {
                ((request.params as Params).arguments!.tags as string[])[0] = tag;
                return next(request, ctx);
            });
            return (await Promise.all(results))[0]!;
        });

        await send(server, 'tools/call', { name: 'notes', arguments: { tags: [] } }, ['notes']);

        expect(run.mock.calls.map(([input]) => input)).toEqual([{ tags: ['a'] }, { tags: ['b'] }]);
    });

    it('reports a callback that throws to onerror', async () => {
        const failure = new Error('lookup failed');
        const { server, run } = createServer(() => Promise.reject(failure));
        server.server.onerror = vi.fn();
        server.server.useIncoming('tools/call', withParams({ name: 'notes' }));

        const { error } = await send(server, 'tools/call', { name: 'memos' });

        expect(error).toEqual({ code: -32_603, message: 'Internal server error' });
        expect(server.server.onerror).toHaveBeenCalledWith(failure);
        expect(run).not.toHaveBeenCalled();
    });
});

it('does not run scopeChallenge on a transport other than HTTP', async () => {
    const { server, scopeChallenge, run } = createServer();
    server.server.useIncoming('tools/call', withParams({ name: 'notes' }));
    const [client, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(transport);

    await client.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memos' } } satisfies JSONRPCRequest);

    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(scopeChallenge).not.toHaveBeenCalled();
    await server.close();
});
