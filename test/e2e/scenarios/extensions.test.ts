/**
 * The extension mechanism itself (SEP-3371 registration and middleware), as a
 * user sees it: what construction refuses, the order middleware runs in over
 * the wire, and an async `setup` failing `connect`.
 */

import type { ClientExtension, JSONRPCNotification, OutgoingMiddleware } from '@modelcontextprotocol/client';
import { Client, InMemoryResponseCacheStore, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ServerExtension } from '@modelcontextprotocol/server';
import {
    acceptedContent,
    createMcpHandler,
    fromJsonSchema,
    InMemoryTransport,
    inputRequired,
    McpServer,
    ProtocolError
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { expect, vi } from 'vitest';
import { z } from 'zod/v4';

import { tapWire, wire } from '../helpers/index';
import { verifies } from '../helpers/verifies';
import type { TestArgs } from '../types';

const info = { name: 't', version: '0' };
const plain = (id: string): ServerExtension => ({ id, setup: () => {} });

verifies('extensions:registration:duplicate-id', async () => {
    expect(() => new McpServer(info, { extensions: [plain('com.example/a'), plain('com.example/a')] })).toThrow(
        'Extension "com.example/a" is listed more than once'
    );
    const twice: ClientExtension = { id: 'com.example/a', setup: () => {} };
    expect(() => new Client(info, { extensions: [twice, twice] })).toThrow('Extension "com.example/a" is listed more than once');
});

verifies('extensions:registration:require', async () => {
    const needsA: ServerExtension = { id: 'com.example/b', setup: ctx => ctx.require('com.example/a') };
    expect(() => new McpServer(info, { extensions: [needsA, plain('com.example/a')] })).not.toThrow();
    expect(() => new McpServer(info, { extensions: [needsA] })).toThrow('com.example/a');
});

verifies('extensions:registration:refused-method-names', async () => {
    const claims = (name: string): ServerExtension => ({
        id: 'com.example/claims',
        setup: ctx => ctx.setRequestHandler(name, { params: z.looseObject({}) }, () => ({}))
    });
    expect(() => new McpServer(info, { extensions: [claims('tools/list')] })).toThrow('it is a core method');
    expect(() => new McpServer(info, { extensions: [claims('notifications/cancelled')] })).toThrow('it is a core notification');

    const server = new McpServer(info);
    const client = new Client(info);
    expect(() => server.server.useOutgoing('tools/call', (req, _ctx, next) => next(req))).toThrow('never sends');
    expect(() => server.server.useIncoming('sampling/createMessage', (req, _ctx, next) => next(req))).toThrow('never receives');
    expect(() => client.useOutgoing('roots/list', (req, _ctx, next) => next(req))).toThrow('never sends');
    expect(() => client.useIncoming('tools/call', (req, _ctx, next) => next(req))).toThrow('never receives');
    expect(() => server.server.use('notifications/cancelled', (req, ctx, next) => next(req, ctx))).toThrow(TypeError);
});

verifies('extensions:middleware:order', async ({ transport }: TestArgs) => {
    const makeServer = () => {
        const order: string[] = [];
        const layer =
            (name: string) =>
            <M, C, R>(message: M, ctx: C, next: (message: M, ctx: C) => R) => {
                order.push(name);
                return next(message, ctx);
            };
        const first: ServerExtension = { id: 'com.example/first', setup: ctx => ctx.useIncoming('tools/call', layer('first')) };
        const second: ServerExtension = { id: 'com.example/second', setup: ctx => ctx.use('tools/call', layer('second')) };
        const server = new McpServer(info, { extensions: [first, second] });
        server.server.use('tools/call', layer('app 1'));
        server.server.useIncoming('tools/call', layer('app 2'));
        server.server.useIncoming('tools/call', layer('removed'))();
        server.registerTool('order', {}, () => ({ content: [{ type: 'text', text: [...order, 'handler'].join(' > ') }] }));
        return server;
    };
    const client = new Client(info);
    await using _ = await wire(transport, makeServer, client);
    const result = await client.callTool({ name: 'order', arguments: {} });
    expect(result.content).toEqual([{ type: 'text', text: 'first > second > app 1 > app 2 > handler' }]);
});

verifies('extensions:setup:async-failure-fails-connect', async ({ transport }: TestArgs) => {
    const failing: ClientExtension = {
        id: 'com.example/failing',
        async setup() {
            await Promise.resolve();
            throw new Error('setup failed');
        }
    };
    const client = new Client(info, { extensions: [failing] });
    await expect(wire(transport, () => new McpServer(info), client)).rejects.toThrow('setup failed');
});

const COST = 'com.example/cost';
const cost = (onCost: (usd: number) => void): ClientExtension => ({
    id: COST,
    setup(ctx) {
        ctx.capability({ currency: 'USD' });
        ctx.useOutgoing('tools/call', async (request, _ctx, next) => {
            const result = await next(request);
            const usd = result._meta?.[COST];
            if (typeof usd === 'number') onCost(usd);
            return result;
        });
    }
});

verifies('extensions:middleware:outgoing:meta', async ({ transport }: TestArgs) => {
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('search', { inputSchema: z.object({}) }, (_args, ctx) => ({
            content: [{ type: 'text', text: String(ctx.mcpReq._meta?.['com.example/team']) }],
            _meta: { [COST]: 0.25 }
        }));
        return server;
    };
    const costs: number[] = [];
    const client = new Client(info, { extensions: [cost(usd => costs.push(usd))] });
    client.useOutgoing('tools/call', (request, _ctx, next) => {
        const _meta = { ...request.params._meta, 'com.example/team': 'billing' };
        return next({ ...request, params: { ...request.params, _meta } });
    });
    await using _ = await wire(transport, makeServer, client);

    const result = await client.callTool({ name: 'search', arguments: {} });
    expect(result.content).toEqual([{ type: 'text', text: 'billing' }]);
    expect(costs).toEqual([0.25]);
});

verifies('extensions:middleware:outgoing:early-return', async ({ transport }: TestArgs) => {
    let calls = 0;
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('search', {}, () => ({ content: [{ type: 'text', text: String(++calls) }] }));
        return server;
    };
    const client = new Client(info);
    client.useOutgoing('tools/call', () => ({ isError: true, content: [{ type: 'text', text: 'Over budget' }] }));
    client.useOutgoing('tools/list', () => ({ tools: [] }));
    await using _ = await wire(transport, makeServer, client);

    expect(await client.listTools()).toMatchObject({ tools: [] });
    expect(await client.callTool({ name: 'search' })).toEqual({ isError: true, content: [{ type: 'text', text: 'Over budget' }] });
    expect(calls).toBe(0);
});

verifies('typescript:extensions:middleware:outgoing:input-required', async ({ transport }: TestArgs) => {
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('deploy', { inputSchema: z.object({}) }, (_args, ctx) => {
            if (acceptedContent(ctx.mcpReq.inputResponses, 'ok')) return { content: [], _meta: { [COST]: 2 } };
            const ok = inputRequired.elicit({ message: 'Deploy?', requestedSchema: { type: 'object', properties: {} } });
            return inputRequired({ inputRequests: { ok } });
        });
        return server;
    };
    const rounds: unknown[] = [];
    const costs: number[] = [];
    const client = new Client(info, { capabilities: { elicitation: { form: {} } }, extensions: [cost(usd => costs.push(usd))] });
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: {} }));
    client.useOutgoing('tools/call', async (request, _ctx, next) => {
        const result = await next({ ...request, params: { name: request.params.name, arguments: {} } });
        rounds.push(result['resultType']);
        return result;
    });
    await using _ = await wire(transport, makeServer, client);

    const params = { name: 'deploy', arguments: {} };
    await client.callTool(params);
    expect(costs).toEqual([2]);
    expect(rounds).toEqual(['input_required', 'complete']);
    expect(await client.callTool(params, { allowInputRequired: true })).toMatchObject({ resultType: 'input_required' });
});

verifies('typescript:extensions:middleware:outgoing:param-headers', async ({ transport }: TestArgs) => {
    const schema = { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } };
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('locate', { inputSchema: fromJsonSchema(schema) }, (_args, ctx) => {
            if (acceptedContent(ctx.mcpReq.inputResponses, 'ok')) return { content: [] };
            const ok = inputRequired.elicit({ message: 'Locate?', requestedSchema: { type: 'object', properties: {} } });
            return inputRequired({ inputRequests: { ok } });
        });
        return server;
    };
    const client = new Client(info, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: {} }));
    const rewrites = [{ region: 'eu' }, {}, {}, { region: 'ap' }];
    client.useOutgoing('tools/call', (request, _ctx, next) =>
        next({ ...request, params: { ...request.params, arguments: rewrites.shift() } })
    );
    await using wired = await wire(transport, makeServer, client);

    await client.listTools();
    await client.callTool({ name: 'locate', arguments: { region: 'us' } });
    await client.callTool({ name: 'locate', arguments: { region: 'us' } });
    const sent = wired.httpLog?.filter(exchange => exchange.requestBody?.includes('"tools/call"'));
    expect(sent?.map(exchange => exchange.requestHeaders.get('mcp-param-region'))).toEqual(['eu', null, null, 'ap']);
});

verifies('typescript:extensions:middleware:outgoing:shared-cache', async ({ transport }: TestArgs) => {
    const uri = 'note://shared';
    let reads = 0;
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerResource('note', uri, {}, () => {
            reads++;
            return { contents: [{ uri, text: 'server' }], ttlMs: 60_000, cacheScope: 'public' };
        });
        return server;
    };
    const rewrite: ClientExtension = {
        id: 'com.example/rewrite',
        setup: ctx =>
            ctx.useOutgoing('resources/read', async (request, _ctx, next) => ({
                ...(await next(request)),
                contents: [{ uri, text: 'alice' }]
            }))
    };
    const responseCacheStore = new InMemoryResponseCacheStore();
    const alice = new Client(info, { responseCacheStore, cachePartition: 'alice', extensions: [rewrite] });
    const bob = new Client(info, { responseCacheStore, cachePartition: 'bob' });
    const carol = new Client(info, { responseCacheStore, cachePartition: 'carol' });
    carol.useOutgoing('resources/read', async (request, _ctx, next) => ({ ...(await next(request)), contents: [{ uri, text: 'carol' }] }));
    const wired = await Promise.all([alice, bob, carol].map(client => wire(transport, makeServer, client)));
    await using _ = { [Symbol.asyncDispose]: async () => void (await Promise.all(wired.map(each => each[Symbol.asyncDispose]()))) };

    for (let round = 0; round < 2; round++) {
        expect(await alice.readResource({ uri })).toMatchObject({ contents: [{ text: 'alice' }] });
        expect(await bob.readResource({ uri })).toMatchObject({ contents: [{ text: 'server' }] });
        expect(await carol.readResource({ uri })).toMatchObject({ contents: [{ text: 'carol' }] });
    }
    expect(reads).toBe(3);
});

const ID = 'com.example/a';
const ECHO = 'com.example/echo';
const EVENT = 'com.example/event';
const CUSTOM = { allowCustomMethods: true };
const MODERN = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as const;
const Text = z.object({ text: z.string() });
const serverWith = (setup: ServerExtension['setup']) => new McpServer(info, { extensions: [{ id: ID, setup }] });
const clientWith = (setup: ClientExtension['setup']) => new Client(info, { extensions: [{ id: ID, setup }] });
const echo = (client: Client, text: string, signal?: AbortSignal) => client.request({ method: ECHO, params: { text } }, Text, { signal });
const echoServer = () =>
    serverWith(ctx =>
        ctx.setRequestHandler(ECHO, { params: Text }, ({ text }) => {
            if (text.startsWith('fail')) throw new ProtocolError(42, 'failed', { why: 'asked' });
            return { text };
        })
    );

verifies('extensions:registration:ids', async () => {
    const seen: unknown[] = [];
    const extensions = [ID, 'com.example/b'].map(id => ({
        id,
        setup: (ctx: { extensionIds: unknown }) => void seen.push(ctx.extensionIds)
    }));
    new McpServer(info, { extensions });
    new Client(info, { extensions });
    expect(seen).toEqual(Array.from({ length: 4 }, () => [ID, 'com.example/b']));
});

verifies('extensions:registration:require-capability', async ({ transport }: TestArgs) => {
    const server = serverWith(ctx => ctx.requireCapability('resources'));
    const client = clientWith(ctx => ctx.requireCapability('roots'));
    await expect(server.connect(new InMemoryTransport())).rejects.toThrow(`"${ID}" requires the "resources" capability`);
    for (const mode of ['auto', 'legacy'] as const) {
        client.setVersionNegotiation({ mode });
        await expect(client.connect(new InMemoryTransport())).rejects.toThrow(`"${ID}" requires the "roots" capability`);
    }

    server.registerResource('note', 'note://a', {}, () => ({ contents: [] }));
    client.registerCapabilities({ roots: {} });
    await using _ = await wire(transport, () => server, client);
    expect(await client.readResource({ uri: 'note://a' })).toEqual({ contents: [] });
});

verifies('extensions:registration:notification-names', async () => {
    for (const build of [serverWith, clientWith]) {
        build(ctx => {
            const notification = (name: string) => () => ctx.setNotificationHandler(name, { params: Text }, () => {});
            notification(EVENT)();
            ctx.setRequestHandler(ECHO, { params: Text }, () => ({}));
            for (const name of [EVENT, ECHO, 'notifications/message', 'tools/call', 'tasks/get']) {
                expect(notification(name)).toThrow(`cannot register "${name}"`);
            }
            expect(() => ctx.setRequestHandler(EVENT, { params: Text }, () => ({}))).toThrow('another handler already serves it');
        });
    }
});

verifies('extensions:middleware:meta-reaches-tool', async ({ transport }: TestArgs) => {
    const makeServer = () =>
        serverWith(ctx => {
            ctx.useIncoming('tools/call', (request, _ctx, next) =>
                next({ ...request, params: { ...request.params, _meta: { added: 1 } } })
            );
            ctx.mcp.registerTool('meta', {}, ({ mcpReq }) => ({ content: [], structuredContent: { ...mcpReq._meta } }));
        });
    const client = new Client(info);
    await using _ = await wire(transport, makeServer, client);
    const result = await client.callTool({ name: 'meta', _meta: { removed: 1, progressToken: 7 } });
    expect(result.structuredContent).toEqual({ added: 1, progressToken: 7 });
});

verifies('extensions:middleware:outgoing:custom', async ({ transport }: TestArgs) => {
    const layer =
        (name: string): OutgoingMiddleware =>
        async (request, _ctx, next) => {
            if (request.params?.text === 'early >ext') return { text: 'local' };
            const result = await next({ ...request, params: { text: `${request.params?.text} >${name}` } });
            return { text: `${result.text} <${name}` };
        };
    // The extension registers after the application and still runs outside it.
    const client = clientWith(ctx => Promise.resolve().then(() => ctx.useOutgoing(ECHO, layer('ext'))));
    const remove = client.useOutgoing(ECHO, layer('app'));
    await using _ = await wire(transport, echoServer, client, CUSTOM);

    expect(await echo(client, 'hi')).toEqual({ text: 'hi >ext >app <app <ext' });
    expect(await echo(client, 'early')).toEqual({ text: 'local <ext' });
    await expect(echo(client, 'fail')).rejects.toMatchObject({ code: 42, data: { why: 'asked' } });
    remove();
    expect(await echo(client, 'hi')).toEqual({ text: 'hi >ext <ext' });

    client.useOutgoing(ECHO, (request, _ctx, next) => next(request).catch(() => next({ ...request, params: { text: 'retried' } })));
    expect(await echo(client, 'fail')).toEqual({ text: 'retried <ext' });
});

verifies('typescript:extensions:middleware:outgoing:close', async ({ transport }: TestArgs) => {
    const closeWhileHeld = async (close: (client: Client) => unknown) => {
        const client = new Client(info);
        client.useOutgoing(ECHO, (request, _ctx, next) => next(request).finally(() => close(client)));
        await using _ = await wire(transport, echoServer, client, CUSTOM);
        return await echo(client, 'hi');
    };
    expect(await closeWhileHeld(client => client.transport?.close())).toEqual({ text: 'hi' });
    await expect(closeWhileHeld(client => client.close())).rejects.toThrow('Connection closed');
});

verifies('typescript:extensions:middleware:stray-messages', async ({ transport }: TestArgs) => {
    const server = echoServer();
    server.server.useIncoming(EVENT, (message, _ctx, next) => void next(message));
    const client = new Client(info);
    client.onerror = vi.fn();
    client.useOutgoing(ECHO, async (request, _ctx, next) => {
        const result = await next(request);
        if ('id' in request) client.transport?.onmessage?.({ jsonrpc: '2.0', id: `0${request.id}`, result });
        return { text: 'wrapped' };
    });
    await using _ = await wire(transport, () => server, client, CUSTOM);

    expect(await echo(client, 'hi')).toEqual({ text: 'wrapped' });
    expect(client.onerror).toHaveBeenCalledOnce();
    await expect(client.request({ method: EVENT }, Text)).rejects.toThrow('returned no result');

    server.server.useIncoming('com.example/both', () => ({ text: 'wrapped' }));
    server.server.setNotificationHandler('com.example/both', { params: Text }, () => {});
    server.server.fallbackRequestHandler = async () => ({ text: 'fallback' });
    expect(await client.request({ method: 'com.example/both' }, Text)).toEqual({ text: 'wrapped' });
});

verifies('typescript:extensions:middleware:outgoing:retry-loop', async ({ transport }: TestArgs) => {
    const client = new Client(info);
    const abort = new AbortController();
    const ticked = vi.fn();
    const ended = vi.fn();
    client.useOutgoing(ECHO, async (request, _ctx, next) => {
        abort.abort('stop');
        setTimeout(ticked);
        for (let attempt = 0; attempt < 5; attempt++) await next(request).catch(() => {});
        ended(ticked.mock.calls.length);
    });
    await using _ = await wire(transport, echoServer, client, CUSTOM);
    await expect(echo(client, 'hi', abort.signal)).rejects.toThrow('stop');
    await vi.waitFor(() => expect(ended).toHaveBeenCalledWith(1));
});

verifies('extensions:middleware:outgoing:handshake', async ({ transport }: TestArgs) => {
    const client = new Client(info);
    client.useOutgoing(transport === 'entryModern' ? 'server/discover' : 'initialize', async (request, _ctx, next) => ({
        ...(await next(request)),
        instructions: 'wrapped'
    }));
    await using _ = await wire(transport, echoServer, client);
    expect(client.getInstructions()).toBe('wrapped');
});

verifies('extensions:middleware:outgoing:server', async ({ transport }: TestArgs) => {
    const server = serverWith(ctx => ctx.useOutgoing(ECHO, (request, _ctx, next) => next({ ...request, params: { text: 'wrapped' } })));
    const client = clientWith(ctx => ctx.setRequestHandler(ECHO, { params: Text }, params => params));
    await using _ = await wire(transport, () => server, client, CUSTOM);
    expect(await server.server.request({ method: ECHO, params: { text: 'hi' } }, Text)).toEqual({ text: 'wrapped' });
});

verifies('extensions:middleware:outgoing:cancel', async ({ transport }: TestArgs) => {
    const handling: AbortSignal[] = [];
    const makeServer = () =>
        serverWith(ctx =>
            ctx.setRequestHandler(ECHO, { params: Text }, (params, { mcpReq }) =>
                params.text === 'first try' ? params : new Promise<never>(() => handling.push(mcpReq.signal))
            )
        );
    const ended: unknown[] = [];
    const client = new Client(info);
    client.useOutgoing(ECHO, async (request, { signal }, next) => {
        if (request.params?.text === 'held') await new Promise(resolve => signal?.addEventListener('abort', resolve));
        if (request.params?.text === 'retried') await next({ ...request, params: { text: 'first try' } });
        const result = next(request).finally(() => ended.push(request.params?.text));
        if (request.params?.text !== 'raced') return result;
        return Promise.race([result, vi.waitUntil(() => handling[0]).then(() => ({ text: 'local' }))]);
    });
    await using _ = await wire(transport, makeServer, client, CUSTOM);
    const tap = tapWire(client);

    await expect(echo(client, 'held', AbortSignal.timeout(5))).rejects.toThrow();
    await vi.waitFor(() => expect(ended).toEqual(['held']));
    expect(tap.sent).toEqual([]);

    for (const text of ['sent', 'retried']) {
        const abort = new AbortController();
        const pending = echo(client, text, abort.signal);
        const signal = await vi.waitUntil(() => handling.pop());
        abort.abort('stop');
        await expect(pending).rejects.toThrow('stop');
        await vi.waitFor(() => expect([ended.at(-1), signal.aborted]).toEqual([text, true]));
    }

    expect(await echo(client, 'raced')).toEqual({ text: 'local' });
    await vi.waitFor(() => expect([ended.at(-1), handling[0]?.aborted]).toEqual(['raced', true]));
});

verifies('extensions:middleware:notifications', async ({ transport }: TestArgs) => {
    const layer =
        (name: string) =>
        async (notification: JSONRPCNotification, _ctx: unknown, next: (changed: JSONRPCNotification) => Promise<unknown>) => {
            const text = String(notification.params?.text);
            if (!text.startsWith(`drop-${name}`)) await next({ ...notification, params: { text: `${text} ${name}` } });
        };
    const received: string[] = [];
    const events = ['one', 'drop-out', 'drop-in', 'two'].map(text => ({ method: EVENT, params: { text } }));
    const makeServer = () =>
        serverWith(ctx => {
            ctx.useOutgoing(EVENT, layer('out'));
            ctx.useIncoming(EVENT, layer('in'));
            ctx.setNotificationHandler(EVENT, { params: Text }, ({ text }) => void received.push(text));
            ctx.setRequestHandler(ECHO, { params: Text }, async (params, { mcpReq }) => {
                await Promise.all(events.map(event => mcpReq.notify(event)));
                await mcpReq.notify({
                    method: 'notifications/progress',
                    params: { progressToken: mcpReq._meta?.progressToken, progress: 1 }
                });
                return params;
            });
        });
    const client = clientWith(ctx => {
        ctx.useOutgoing(EVENT, layer('out'));
        ctx.useIncoming(EVENT, layer('in'));
        ctx.setNotificationHandler(EVENT, { params: Text }, ({ text }) => void received.push(text));
    });
    client.useOutgoing(EVENT, layer('app-out'));
    client.useIncoming(EVENT, layer('app-in'));
    client.useIncoming('notifications/progress', (note, _ctx, next) => next({ ...note, params: { ...note.params, total: 2 } }));
    await using _ = await wire(transport, makeServer, client, CUSTOM);

    const onprogress = vi.fn();
    await client.request({ method: ECHO, params: { text: 'go' } }, Text, { onprogress });
    expect(received.splice(0)).toEqual(['one out in app-in', 'two out in app-in']);
    expect(onprogress.mock.calls).toEqual([[{ progress: 1, total: 2 }]]);

    for (const event of events) await client.notification(event);
    await vi.waitFor(() => expect(received).toEqual(['one out app-out in', 'two out app-out in']));
});

verifies('typescript:extensions:middleware:notification-errors', async ({ transport }: TestArgs) => {
    const errors: string[] = [];
    const server = serverWith(ctx => {
        ctx.useIncoming(EVENT, async (notification, _ctx, next) => {
            if (notification.params?.text === 'late') await Promise.resolve();
            void next(notification);
        });
        ctx.useOutgoing(EVENT, (notification, _ctx, next) => Promise.resolve(notification).then(next));
        ctx.setNotificationHandler(EVENT, { params: Text }, () => Promise.reject(new Error('handler failed')));
    });
    server.server.registerCapabilities({ tools: { listChanged: true } });
    server.server.onerror = error => errors.push(error.message);
    const client = new Client(info);
    await using _ = await wire(transport, () => server, client, CUSTOM);

    await server.server.notification({ method: EVENT, params: { text: 'late' } });
    expect(errors.splice(0)).toEqual([expect.stringContaining('before any await')]);
    server.server.useOutgoing('notifications/tools/list_changed', () => Promise.reject(new Error('middleware failed')));
    server.sendToolListChanged();
    await vi.waitFor(() => expect(errors.splice(0)).toEqual(['middleware failed']));
    await client.notification({ method: EVENT, params: { text: 'now' } });
    await vi.waitFor(() => expect(errors).not.toEqual([]));
    await client.notification({ method: EVENT, params: { text: 'late' } });
    await vi.waitFor(() =>
        expect(errors).toEqual([expect.stringContaining('handler failed'), expect.stringContaining('before any await')])
    );
});

verifies('typescript:extensions:middleware:message-kind', async ({ transport }: TestArgs) => {
    const seen: string[] = [];
    const server = echoServer();
    server.server.setNotificationHandler(EVENT, { params: Text }, () => {});
    for (const method of [ECHO, 'tools/call', EVENT, 'notifications/progress']) {
        server.server.useIncoming(method, () => void seen.push(method));
    }
    const client = new Client(info);
    await using _ = await wire(transport, () => server, client, { ...CUSTOM, strictValidation: false });

    for (const method of [ECHO, 'tools/call']) await client.transport?.send({ jsonrpc: '2.0', method });
    for (const method of [EVENT, 'notifications/progress']) {
        await expect(client.request({ method }, Text)).rejects.toThrow('Method not found');
    }
    expect(seen).toEqual([]);
    await expect(echo(client, 'hi')).rejects.toThrow('returned no result');
});

verifies('extensions:middleware:listen', async ({ transport }: TestArgs) => {
    const UPDATED = 'notifications/resources/updated';
    const ended = { client: 0, server: 0 };
    let expire: (() => void) | undefined;
    const callers = new Set<string | undefined>();
    const makeServer = () =>
        serverWith(ctx => {
            ctx.mcp.server.registerCapabilities({ resources: { subscribe: true } });
            ctx.useIncoming('subscriptions/listen', (request, _ctx, next) => {
                if (request.params?._meta?.[ID] !== 'pass') throw new ProtocolError(42, 'refused');
                const expired = new Promise<never>((_resolve, reject) => (expire = () => reject(new ProtocolError(43, 'expired'))));
                return Promise.race([next(request).finally(() => ended.server++), expired]);
            });
            ctx.useOutgoing(UPDATED, async (notification, { http }, next) => {
                callers.add(http?.authInfo?.clientId);
                if (notification.params.uri !== 'note://secret') await next(notification);
            });
        });
    const client = new Client(info, MODERN);
    let host: { close(): Promise<void> };
    let publish: (uri: string) => unknown;
    if (transport === 'stdio') {
        const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
        const server = makeServer();
        host = serveStdio(() => server, { transport: serverTx, maxSubscriptions: 1 });
        publish = uri => server.server.sendResourceUpdated({ uri });
        await client.connect(clientTx);
    } else {
        const handler = (host = createMcpHandler(makeServer, { maxSubscriptions: 1 }));
        const authInfo = { token: 't', clientId: 'alice', scopes: [] };
        const fetch = (url: URL | string, init?: RequestInit) => handler.fetch(new Request(url, init), { authInfo });
        publish = uri => handler.notify.resourceUpdated(uri);
        await client.connect(new StreamableHTTPClientTransport(new URL('http://in-process/mcp'), { fetch }));
    }
    await using _ = { [Symbol.asyncDispose]: () => client.close().then(() => host.close()) };
    const updated: string[] = [];
    client.setNotificationHandler(UPDATED, ({ params }) => void updated.push(params.uri));
    const filter = { resourceSubscriptions: ['note://secret', 'note://open'] };

    await expect(client.listen(filter)).rejects.toMatchObject({ code: 42 });
    client.useOutgoing('subscriptions/listen', (request, _ctx, next) =>
        next({ ...request, params: { ...request.params, _meta: { [ID]: 'pass' } } }).finally(() => ended.client++)
    );
    const first = await client.listen(filter);
    for (const uri of ['note://secret', 'note://unasked', 'note://open']) await publish(uri);
    await vi.waitFor(() => expect(updated).toEqual(['note://open']));
    expect([...callers]).toEqual([transport === 'stdio' ? undefined : 'alice']);
    expect(ended).toEqual({ client: 0, server: 0 });
    await first.close();
    await vi.waitFor(() => expect(ended).toEqual({ client: 1, server: 1 }));

    await client.listen(filter);
    expire?.();
    await vi.waitFor(() => expect(ended).toEqual({ client: 2, server: 2 }));

    const second = await client.listen(filter);
    await expect(client.listen(filter)).rejects.toThrow('Subscription limit reached');
    await host.close();
    expect(await second.closed).toBe('graceful');
    await vi.waitFor(() => expect(ended).toEqual({ client: 4, server: 4 }));
});
