/**
 * `ClientOptions.extensions`: an extension is advertised under the client's
 * `capabilities.extensions[id]` — in `initialize` on a legacy connection, in
 * every request's `_meta` client-capabilities envelope on a 2026-07-28
 * connection — and set up at construction through a `ClientExtensionContext`,
 * which registers handlers for server-to-client requests, middleware,
 * capability settings, dependencies and accepted result kinds.
 */
import type {
    CallToolResult,
    ClientContext,
    InputRequiredResult,
    JSONRPCMessage,
    RequestMethod,
    RequestMiddleware
} from '@modelcontextprotocol/core-internal';
import {
    CLIENT_CAPABILITIES_META_KEY,
    InMemoryTransport,
    LATEST_PROTOCOL_VERSION,
    SdkErrorCode
} from '@modelcontextprotocol/core-internal';
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import * as z from 'zod/v4';

import { Client } from '../../src/client/client';
import type { ClientExtension } from '../../src/client/extension';

const MODERN = '2026-07-28';
const EXT_ID = 'com.example/gate';

const flush = () => new Promise(resolve => setTimeout(resolve, 20));

function gateExtension(log: string[]): ClientExtension {
    return {
        id: EXT_ID,
        setup(ctx) {
            log.push('set up');
            ctx.capability({ exampleData: true });
            ctx.setRequestHandler('gate/ping', { params: z.looseObject({}) }, () => ({ pong: true }));
            ctx.acceptResultType('tools/call', 'task');
        }
    };
}

const needs = (id: string, extensionId: `${string}/${string}`): ClientExtension => ({ id, setup: ctx => ctx.require(extensionId) });

/** A scripted server side: answers the handshake for the requested era and records everything the client writes. */
async function scriptedServer(era: 'modern' | 'legacy') {
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const written: JSONRPCMessage[] = [];
    serverTx.onmessage = message => {
        written.push(message);
        const request = message as { id?: number | string; method?: string };
        if (request.id === undefined) return;
        if (request.method === 'server/discover') {
            void serverTx.send(
                era === 'modern'
                    ? {
                          jsonrpc: '2.0',
                          id: request.id,
                          result: {
                              resultType: 'complete',
                              supportedVersions: [MODERN],
                              capabilities: { tools: {} },
                              _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'scripted', version: '1.0.0' } }
                          }
                      }
                    : { jsonrpc: '2.0', id: request.id, error: { code: -32_601, message: 'Method not found' } }
            );
        } else if (request.method === 'initialize') {
            void serverTx.send({
                jsonrpc: '2.0',
                id: request.id,
                result: {
                    protocolVersion: LATEST_PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'scripted', version: '1.0.0' }
                }
            });
        } else if (request.method === 'tools/call') {
            void serverTx.send({
                jsonrpc: '2.0',
                id: request.id,
                // McpServer adds `content: []` to a task handle, so it also parses as a CallToolResult.
                result: {
                    resultType: 'task',
                    content: [],
                    taskId: 't-1',
                    status: 'working',
                    createdAt: 'now',
                    lastUpdatedAt: 'now',
                    ttlMs: null
                }
            });
        } else if (request.method === 'tools/list') {
            void serverTx.send({
                jsonrpc: '2.0',
                id: request.id,
                result: era === 'modern' ? { resultType: 'complete', tools: [], ttlMs: 0, cacheScope: 'public' } : { tools: [] }
            });
        }
    };
    await serverTx.start();
    return { clientTx, serverTx, written };
}

const paramsOf = (message: JSONRPCMessage): Record<string, unknown> => (message as { params?: Record<string, unknown> }).params ?? {};

describe('ClientOptions.extensions', () => {
    it('sets the extension up at construction, handing it the client', () => {
        const log: string[] = [];
        const seen: unknown[] = [];
        const client = new Client(
            { name: 'c', version: '1' },
            { extensions: [gateExtension(log), { id: 'com.example/probe', setup: ctx => void seen.push(ctx.client) }] }
        );
        expect(log).toEqual(['set up']);
        expect(seen).toEqual([client]);
    });

    it('refuses a custom method that is a core method, or one another extension already serves', () => {
        const claims = (id: string, name: string): ClientExtension => ({
            id,
            setup: ctx => ctx.setRequestHandler(name, { params: z.looseObject({}) }, () => ({}))
        });
        for (const name of ['tools/call', 'elicitation/create', 'sampling/createMessage', 'roots/list']) {
            expect(() => new Client({ name: 'c', version: '1' }, { extensions: [claims('com.example/a', name)] })).toThrow(
                `Extension "com.example/a" cannot register "${name}": it is a core method; wrap it with useIncoming() or useOutgoing() instead`
            );
        }
        expect(
            () =>
                new Client(
                    { name: 'c', version: '1' },
                    { extensions: [claims('com.example/a', 'x/ping'), claims('com.example/b', 'x/ping')] }
                )
        ).toThrow('Extension "com.example/b" cannot register "x/ping": another handler already serves it');
    });

    it('fails construction when a required extension is missing, and accepts it wherever it is listed', () => {
        expect(() => new Client({ name: 'c', version: '1' }, { extensions: [needs('com.example/b', 'com.example/a')] })).toThrow(
            'Extension "com.example/b" requires the "com.example/a" extension, which this client does not install'
        );
        const plain: ClientExtension = { id: 'com.example/a', setup: () => {} };
        expect(
            () => new Client({ name: 'c', version: '1' }, { extensions: [needs('com.example/b', 'com.example/a'), plain] })
        ).not.toThrow();
    });

    it('refuses a duplicate id before setting anything up', () => {
        const log: string[] = [];
        const make = () => new Client({ name: 'c', version: '1' }, { extensions: [gateExtension(log), gateExtension(log)] });
        expect(make).toThrow(`Extension "${EXT_ID}" is listed more than once`);
        expect(log).toEqual([]);
    });

    it('advertises {} when setup sets no capability', async () => {
        const { clientTx, written } = await scriptedServer('legacy');
        const client = new Client({ name: 'c', version: '1' }, { extensions: [{ id: 'com.example/plain', setup: () => {} }] });
        await client.connect(clientTx);
        const initialize = written.find(message => (message as { method?: string }).method === 'initialize');
        expect(paramsOf(initialize as JSONRPCMessage)['capabilities']).toMatchObject({ extensions: { 'com.example/plain': {} } });
        await client.close();
    });

    it('sends the extension in initialize on a legacy connection', async () => {
        const { clientTx, written } = await scriptedServer('legacy');
        const client = new Client({ name: 'c', version: '1' }, { extensions: [gateExtension([])] });
        await client.connect(clientTx);
        const initialize = written.find(message => (message as { method?: string }).method === 'initialize');
        expect(paramsOf(initialize as JSONRPCMessage)['capabilities']).toMatchObject({ extensions: { [EXT_ID]: { exampleData: true } } });
        await client.close();
    });

    it('stamps the extension into every request envelope on a 2026-07-28 connection', async () => {
        const { clientTx, written } = await scriptedServer('modern');
        const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, extensions: [gateExtension([])] });
        await client.connect(clientTx);
        await client.listTools();
        await flush();
        const toolsList = written.find(message => (message as { method?: string }).method === 'tools/list');
        const meta = paramsOf(toolsList as JSONRPCMessage)['_meta'] as Record<string, unknown>;
        expect(meta[CLIENT_CAPABILITIES_META_KEY]).toMatchObject({ extensions: { [EXT_ID]: { exampleData: true } } });
        await client.close();
    });

    it('receives an extension result kind the extension accepted, discriminator included', async () => {
        const { clientTx } = await scriptedServer('modern');
        const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, extensions: [gateExtension([])] });
        await client.connect(clientTx);
        const taskSchema = z.looseObject({ resultType: z.literal('task'), taskId: z.string(), status: z.string() });
        const result = await client.request({ method: 'tools/call', params: { name: 'slow', arguments: {} } }, taskSchema);
        expect(result).toMatchObject({ resultType: 'task', taskId: 't-1', status: 'working' });
        // Typed calls keep the closed vocabulary: callTool refuses the kind rather than return the handle as a tool result.
        await expect(client.callTool({ name: 'slow', arguments: {} })).rejects.toMatchObject({ code: SdkErrorCode.UnsupportedResultType });
        await client.close();
    });

    it('refuses an accepted result kind on typed calls over 2025-11-25 too', async () => {
        const { clientTx } = await scriptedServer('legacy');
        const client = new Client({ name: 'c', version: '1' }, { extensions: [gateExtension([])] });
        await client.connect(clientTx);
        await expect(client.callTool({ name: 'slow', arguments: {} })).rejects.toMatchObject({ code: SdkErrorCode.UnsupportedResultType });
        await client.close();
    });

    it('serves the handler the extension registered for a server-to-client request', async () => {
        const { clientTx, serverTx, written } = await scriptedServer('legacy');
        const client = new Client({ name: 'c', version: '1' }, { extensions: [gateExtension([])] });
        await client.connect(clientTx);
        await serverTx.send({ jsonrpc: '2.0', id: 'srv-1', method: 'gate/ping', params: {} });
        await flush();
        const response = written.find(message => 'id' in message && message.id === 'srv-1');
        expect((response as { result?: unknown }).result).toEqual({ pong: true });
        await client.close();
    });
    it('waits in connect for an async setup, so the first request already carries its capability', async () => {
        const { clientTx, written } = await scriptedServer('legacy');
        const slow: ClientExtension = {
            id: 'com.example/slow',
            async setup(ctx) {
                await new Promise(resolve => setTimeout(resolve, 5));
                ctx.capability({ loaded: true });
            }
        };
        const client = new Client({ name: 'c', version: '1' }, { extensions: [slow] });
        await client.connect(clientTx);
        const initialize = written.find(message => (message as { method?: string }).method === 'initialize');
        expect(paramsOf(initialize as JSONRPCMessage)['capabilities']).toMatchObject({
            extensions: { 'com.example/slow': { loaded: true } }
        });
        await client.close();
    });

    it.each(['auto', { pin: MODERN }] as const)('probes with the capability an async setup sets (%j)', async mode => {
        const { clientTx, written } = await scriptedServer('modern');
        const slow: ClientExtension = { id: EXT_ID, setup: ctx => flush().then(() => ctx.capability({ loaded: true })) };
        const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode }, extensions: [slow] });
        await client.connect(clientTx);
        expect(written[0]).toHaveProperty(['params', '_meta', CLIENT_CAPABILITIES_META_KEY, 'extensions', EXT_ID], { loaded: true });
        await client.close();
    });

    it.each([new Promise<void>(() => {}), Promise.resolve()])('lets transport.close() cancel the wait for setup (%#)', async ready => {
        const { clientTx } = await scriptedServer('modern');
        const slow: ClientExtension = { id: EXT_ID, setup: () => ready };
        const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, extensions: [slow] });
        const connecting = client.connect(clientTx);
        queueMicrotask(() => void clientTx.close());
        await expect(connecting).rejects.toThrow('the transport was closed');
    });

    it.each(['legacy', 'auto'] as const)('fails connect when an async setup rejects, before anything is sent (%s)', async mode => {
        const { clientTx, written } = await scriptedServer('legacy');
        const broken: ClientExtension = { id: 'com.example/broken', setup: async () => Promise.reject(new Error('no key')) };
        const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode }, extensions: [broken] });
        await expect(client.connect(clientTx)).rejects.toThrow('no key');
        expect(written).toEqual([]);
    });

    it('refuses capability entries for an installed id set anywhere but the extension', () => {
        expect(
            () =>
                new Client({ name: 'c', version: '1' }, { capabilities: { extensions: { [EXT_ID]: {} } }, extensions: [gateExtension([])] })
        ).toThrow(`Extension "${EXT_ID}" is also set in capabilities.extensions`);
        const client = new Client({ name: 'c', version: '1' }, { extensions: [gateExtension([])] });
        expect(() => client.registerCapabilities({ extensions: { [EXT_ID]: {} } })).toThrow(/belongs to the installed/);
    });
});

async function connected(era: 'modern' | 'legacy', extensions: ClientExtension[] = []) {
    const server = await scriptedServer(era);
    const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, extensions });
    await client.connect(server.clientTx);
    onTestFinished(() => client.close());
    return { client, ...server };
}

describe.each(['modern', 'legacy'] as const)('middleware on requests the client sends (%s)', era => {
    it('nests extensions in order, outside removable application middleware', async () => {
        const order: string[] = [];
        const tier = (id: string): ClientExtension => ({
            id: 'com.example/' + id,
            setup: ctx =>
                ctx.useOutgoing('tools/list', (request, _ctx, next) => {
                    order.push(id);
                    return next(request).finally(() => order.push(id));
                })
        });
        const { client } = await connected(era, [tier('a'), tier('b')]);
        const remove = client.useOutgoing('tools/list', (request, _ctx, next) => {
            order.push('app');
            return next(request);
        });
        await client.listTools();
        remove();
        await client.listTools();
        expect(order.join(' ')).toBe('a b app b a a b b a');
    });

    it('retries under a new id, and cancels that one when the call times out', async () => {
        const { client, serverTx, written } = await connected(era);
        client.useOutgoing('tools/list', async (request, _ctx, next) => {
            await next(request);
            serverTx.onmessage = message => written.push(message);
            return next(request);
        });
        await expect(client.listTools(undefined, { timeout: 50 })).rejects.toThrow('timed out');
        await vi.waitFor(() => expect(written.at(-1)).toMatchObject({ method: 'notifications/cancelled' }));
        const [first, retry, cancelled] = written.slice(-3) as { id?: number }[];
        expect(retry?.id).not.toBe(first?.id);
        expect(cancelled).toMatchObject({ params: { requestId: retry?.id } });
    });

    it('refuses a second next while the first is pending', async () => {
        const { client } = await connected(era);
        client.useOutgoing('prompts/get', (request, _ctx, next) => Promise.race([next(request), next(request)]));
        await expect(client.getPrompt({ name: 'unanswered' })).rejects.toThrow('one at a time');
    });

    it('still cancels when the caller aborts', async () => {
        const { client, written } = await connected(era);
        client.useOutgoing('prompts/get', (request, _ctx, next) => next(request));
        await expect(client.getPrompt({ name: 'unanswered' }, { signal: AbortSignal.timeout(5) })).rejects.toThrow();
        await vi.waitFor(() => expect(written.at(-1)).toMatchObject({ method: 'notifications/cancelled' }));
    });

    it('rejects an already aborted call that middleware would have answered', async () => {
        const { client } = await connected(era);
        client.useOutgoing('tools/call', () => ({ content: [] }));
        await expect(client.callTool({ name: 'x' }, { signal: AbortSignal.abort('stop') })).rejects.toThrow('stop');
    });

    it("gives a local answer the cache fields its era requires, for the caller's own schema too", async () => {
        const { client } = await connected(era);
        const list = () => client.request({ method: 'tools/list' }, z.looseObject({}));
        const fromPeer = await list();
        client.useOutgoing('tools/list', () => ({ tools: [] }));
        const local = await list();
        expect(local).toEqual(era === 'modern' ? { tools: [], ttlMs: 0, cacheScope: 'private' } : { tools: [] });
        expect(new Set(Object.keys(local))).toEqual(new Set(Object.keys(fromPeer)));
    });

    it('refuses a result of the wrong type, at compile time too', async () => {
        const { client } = await connected(era);
        // @ts-expect-error content must be an array
        client.useOutgoing('tools/call', _request => ({ content: 'nope' }));
        await expect(client.callTool({ name: 'x' })).rejects.toMatchObject({ code: SdkErrorCode.InvalidResult });
    });

    it('keeps the method, and rejects a result that does not fit it', async () => {
        const { client, written } = await connected(era);
        client.useOutgoing('tools/list', async (request, _ctx, next) => {
            await next({ ...request, method: 'tools/call' as never });
            return undefined as never;
        });
        await expect(client.listTools()).rejects.toMatchObject({ code: SdkErrorCode.InvalidResult });
        expect(written.at(-1)).toMatchObject({ method: 'tools/list' });
    });

    it("applies the caller's own result schema once, after middleware", async () => {
        const { client } = await connected(era, [gateExtension([])]);
        let seen: unknown;
        client.useOutgoing('tools/call', async (request, _ctx, next) => (seen = await next(request)));
        const taskId = z.object({ taskId: z.string() }).transform(task => task.taskId);
        expect(await client.request({ method: 'tools/call', params: { name: 'slow' } }, taskId)).toBe('t-1');
        expect(seen).toMatchObject({ resultType: 'task', status: 'working' });
    });
});

describe('middleware direction on a client', () => {
    it('still compiles an override with the incoming signature, and a generic method', () => {
        class Subclass extends Client {
            override use(method: RequestMethod | (string & {}), middleware: RequestMiddleware<ClientContext>) {
                return super.use(method, middleware);
            }
        }
        const client: Client = new Subclass({ name: 'c', version: '1' });
        const wrap = <M extends RequestMethod>(method: M) => client.use(method, (request, ctx, next) => next(request, ctx));
        expect(wrap('ping')).toBeTypeOf('function');
    });

    it('types middleware by the core method it wraps', () => {
        const client = new Client({ name: 'c', version: '1' });
        client.useOutgoing('tools/call', async (request, { signal }, next) => {
            expectTypeOf(request.params.name).toEqualTypeOf<string>();
            expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
            expectTypeOf(await next(request)).toEqualTypeOf<CallToolResult | InputRequiredResult>();
            return { content: [{ type: 'text', text: 'local' }] };
        });
        client.useIncoming('ping', (request, ctx, next) => {
            expectTypeOf(ctx).toEqualTypeOf<ClientContext>();
            return next(request);
        });
        // @ts-expect-error a request needs its result returned
        client.useOutgoing('tools/list', async (request, _ctx, next) => void (await next(request)));
        // @ts-expect-error a request needs its result returned
        client.useIncoming('ping', async (request, _ctx, next) => void (await next(request)));
    });

    it('never sends a request that middleware held across a reconnect', async () => {
        const { client } = await connected('modern');
        const { clientTx, written } = await scriptedServer('legacy');
        const ended = vi.fn();
        client.useOutgoing('tools/list', async (request, _ctx, next) => {
            await client.close();
            await client.connect(clientTx);
            return next(request).finally(ended);
        });
        await expect(client.listTools()).rejects.toMatchObject({ code: SdkErrorCode.ConnectionClosed });
        await vi.waitFor(() => expect(ended).toHaveBeenCalled());
        expect(written).not.toContainEqual(expect.objectContaining({ method: 'tools/list' }));
    });

    it('never runs outgoing middleware for a request the server sends under that name', async () => {
        const { client, serverTx, written } = await connected('legacy');
        client.useOutgoing('tools/call', () => ({ content: [] }));
        await serverTx.send({ jsonrpc: '2.0', id: 'srv-1', method: 'tools/call', params: { name: 'x' } });
        await vi.waitFor(() => expect(written.at(-1)).toMatchObject({ id: 'srv-1', error: { code: -32_601 } }));
    });

    it.each(['ping', 'x/custom'])('wraps %s only when received', async method => {
        const { client, serverTx, written } = await connected('legacy');
        client.useIncoming(method, () => ({ wrapped: true }));
        await expect(client.request({ method }, z.looseObject({}), { timeout: 5 })).rejects.toThrow('timed out');
        await serverTx.send({ jsonrpc: '2.0', id: 'srv-1', method });
        await vi.waitFor(() => expect(written.at(-1)).toMatchObject({ id: 'srv-1', result: { wrapped: true } }));
    });

    it('wraps a request sent from inside a handler', async () => {
        const { client, serverTx, written } = await connected('legacy');
        client.useOutgoing('tools/list', () => ({ tools: [], nextCursor: 'wrapped' }));
        client.setRequestHandler('x/relay', { params: z.looseObject({}) }, (_params, ctx) => ctx.mcpReq.send({ method: 'tools/list' }));
        await serverTx.send({ jsonrpc: '2.0', id: 'srv-1', method: 'x/relay', params: {} });
        await vi.waitFor(() => expect(written.at(-1)).toMatchObject({ id: 'srv-1', result: { nextCursor: 'wrapped' } }));
    });
});

describe('methods middleware can never wrap', () => {
    const cinfo = { name: 'c', version: '1' };
    const cases: [string, string][] = [
        ['notifications/progress', 'use: "notifications/progress" is a notification; wrap it with useIncoming() or useOutgoing()'],
        ['initialize', 'use: this client never receives "initialize"; wrap it with useOutgoing()'],
        ['tools/call', 'use: this client never receives "tools/call"; wrap it with useOutgoing()']
    ];

    it.each(cases)('use(%s) throws a TypeError', (method, message) => {
        const client = new Client(cinfo);
        expect(() => client.use(method, (req, reqCtx, next) => next(req, reqCtx))).toThrow(new TypeError(message));
    });

    it.each(cases)('ctx.use(%s) fails construction with a TypeError', (method, message) => {
        const wraps: ClientExtension = { id: 'com.example/wrap', setup: ctx => ctx.use(method, (req, reqCtx, next) => next(req, reqCtx)) };
        expect(() => new Client(cinfo, { extensions: [wraps] })).toThrow(new TypeError(message));
    });

    it('still takes requests the client receives', () => {
        const client = new Client(cinfo);
        expect(() => client.use('elicitation/create', (req, reqCtx, next) => next(req, reqCtx))).not.toThrow();
    });

    it('ctx.setRequestHandler refuses a core notification name', () => {
        const claims: ClientExtension = {
            id: 'com.example/a',
            setup: ctx => ctx.setRequestHandler('notifications/progress', { params: z.looseObject({}) }, () => ({}))
        };
        expect(() => new Client(cinfo, { extensions: [claims] })).toThrow(
            'Extension "com.example/a" cannot register "notifications/progress": it is a core notification'
        );
    });
});
