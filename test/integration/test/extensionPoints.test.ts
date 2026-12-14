/** SEP-3371 extension points on 2026-07-28, between a real client and each serving entry. */
import type { ClientOptions, JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ServerExtension, ServerExtensionContext } from '@modelcontextprotocol/server';
import { createMcpHandler, InMemoryTransport, inputRequired, McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as z from 'zod/v4';

const info = { name: 't', version: '0' };
const Anything = z.looseObject({});
const EVENT = 'com.example/event';
const TOOLS_CHANGED = 'notifications/tools/list_changed';
const ACK = 'notifications/subscriptions/acknowledged';
const echo = (text: string) => ({ name: 'echo', arguments: { text } });
const says = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const aborted = (signal: AbortSignal) => new Promise(resolve => signal.addEventListener('abort', resolve));
const extension = (setup: ServerExtension['setup'], id = 'com.example/a'): ServerExtension => ({ id, setup });

describe.each(['http', 'stdio'] as const)('over %s', entry => {
    function setUp(setup: ServerExtension['setup'] = () => {}, options?: ClientOptions) {
        const handled: string[] = [];
        let latest!: McpServer;
        const factory = () => {
            latest = new McpServer(info, { extensions: [extension(setup)] });
            latest.registerTool(
                'echo',
                { inputSchema: z.object({ text: z.string().meta({ 'x-mcp-header': 'Text' }) }) },
                async ({ text }, ctx) => {
                    handled.push(text);
                    if (text === 'hold') await aborted(ctx.mcpReq.signal).then(() => handled.push('cancelled'));
                    if (text === 'ask' && ctx.mcpReq.requestState() === undefined) return inputRequired({ requestState: 'state' });
                    return says(text === 'meta' ? JSON.stringify(ctx.mcpReq._meta) : text);
                }
            );
            return latest;
        };
        let transport: Transport;
        let server: { close(): Promise<void> };
        let toolsChanged = () => latest.sendToolListChanged();
        if (entry === 'http') {
            const handler = createMcpHandler(factory, { maxSubscriptions: 1 });
            transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
                fetch: (url, init) => handler.fetch(new Request(url, init))
            });
            server = handler;
            toolsChanged = () => handler.notify.toolsChanged();
        } else {
            const [near, far] = InMemoryTransport.createLinkedPair();
            transport = near;
            server = serveStdio(factory, { transport: far, maxSubscriptions: 1 });
        }
        const send = vi.spyOn(transport, 'send');
        const client = new Client(info, { versionNegotiation: { mode: { pin: '2026-07-28' } }, ...options });
        onTestFinished(async () => {
            await client.close();
            await server.close();
        });
        return {
            client,
            server,
            handled,
            toolsChanged,
            sent: (method: string): JSONRPCMessage[] =>
                send.mock.calls.map(([message]) => message).filter(message => 'method' in message && message.method === method),
            connect: async () => {
                await client.connect(transport);
                await client.listTools();
            }
        };
    }

    describe('useOutgoing', () => {
        it('answers without sending, and validates that answer', async () => {
            const { client, connect, sent } = setUp();
            await connect();
            const remove = client.useOutgoing('tools/call', () => ({ resultType: 'complete', ...says('early') }));
            expect(await client.callTool(echo('a'))).toMatchObject(says('early'));
            remove();
            client.useOutgoing('tools/call', () => ({ resultType: 'complete', content: 7 }));
            await expect(client.callTool(echo('a'))).rejects.toThrow('Invalid result');
            expect(sent('tools/call')).toEqual([]);
        });

        it('can run an input_required exchange itself by calling next again', async () => {
            const { client, connect, handled } = setUp();
            const kinds: unknown[] = [];
            client.useOutgoing('tools/call', async (request, _ctx, next) => {
                const first = await next(request);
                kinds.push(first.resultType);
                return next({ ...request, params: { ...request.params, requestState: first.requestState } });
            });
            await connect();
            expect(await client.callTool(echo('ask'))).toMatchObject(says('ask'));
            expect([kinds, handled]).toEqual([['input_required'], ['ask', 'ask']]);
        });

        it('replaces params, and the headers that mirror them, but not the method or envelope', async () => {
            const { client, connect, sent } = setUp();
            client.useOutgoing('tools/call', (_request, _ctx, next) => next({ method: 'prompts/get', params: echo('b') }));
            await connect();
            expect(await client.callTool(echo('a'))).toMatchObject(says('b'));
            expect(sent('tools/call')).toHaveLength(1);
        });

        it.each(['abort', 'timeout', 'close'])('unwinds and cancels the request on %s', async how => {
            const { client, connect, handled } = setUp();
            const cleanup = vi.fn();
            client.useOutgoing('tools/call', (request, _ctx, next) => next(request).finally(cleanup));
            await connect();
            const controller = new AbortController();
            const failed = expect(
                client.callTool(echo('hold'), { signal: controller.signal, timeout: how === 'timeout' ? 300 : 5000 })
            ).rejects.toMatchObject({ code: how === 'close' ? 'CONNECTION_CLOSED' : 'REQUEST_TIMEOUT' });
            await vi.waitFor(() => expect(handled).toContain('hold'));
            if (how === 'abort') controller.abort();
            if (how === 'close') await client.close();
            await failed;
            await vi.waitFor(() => expect(handled).toEqual(['hold', 'cancelled']));
            expect(cleanup).toHaveBeenCalledOnce();
        });

        it.each(['abort', 'close'])('never sends a request that ended by %s while a layer was busy', async how => {
            const { client, connect, sent } = setUp();
            client.useOutgoing('tools/call', (request, { signal }, next) => aborted(signal).then(() => next(request)));
            await connect();
            const controller = new AbortController();
            const failed = expect(client.callTool(echo('a'), { signal: controller.signal })).rejects.toThrow();
            await tick();
            if (how === 'abort') controller.abort();
            else await client.close();
            await failed;
            await tick();
            expect([...sent('tools/call'), ...sent('notifications/cancelled')]).toEqual([]);
        });

        it.runIf(entry === 'stdio')('does not let a later message overtake the request', async () => {
            const order: string[] = [];
            const { client, connect } = setUp(ctx => {
                ctx.use('tools/call', (request, requestCtx, next) => {
                    order.push('call');
                    return next(request, requestCtx);
                });
                ctx.useNotification(EVENT, () => void order.push('event'));
            });
            client.useOutgoing('tools/call', (request, _ctx, next) => next(request));
            await connect();
            await Promise.all([client.request({ method: 'tools/call', params: echo('a') }), client.notification({ method: EVENT })]);
            expect(order).toEqual(['call', 'event']);
        });

        it.each(['timeout', 'close'])('fails connect on %s when a layer stalls the version probe', async how => {
            const probe = { timeoutMs: how === 'timeout' ? 50 : 5000 };
            const { client, connect } = setUp(undefined, { versionNegotiation: { mode: 'auto', probe } });
            client.useOutgoing('server/discover', (request, { signal }, next) => aborted(signal).then(() => next(request)));
            const failed = expect(connect()).rejects.toMatchObject({ code: how === 'close' ? 'CONNECTION_CLOSED' : 'REQUEST_TIMEOUT' });
            await tick();
            if (how === 'close') await client.close();
            await failed;
        });

        it('cancels a request that a layer abandons', async () => {
            const { client, connect, handled } = setUp();
            client.useOutgoing('tools/call', async (request, _ctx, next) => {
                void next(request);
                await vi.waitFor(() => expect(handled).toContain('hold'));
                return { resultType: 'complete', ...says('gave up') };
            });
            await connect();
            expect(await client.callTool(echo('hold'))).toMatchObject(says('gave up'));
            await vi.waitFor(() => expect(handled).toEqual(['hold', 'cancelled']));
        });

        it('wraps the version probe, which waits for an async setup', async () => {
            const { client, connect, sent } = setUp(undefined, {
                extensions: [
                    {
                        id: 'com.example/slow',
                        async setup(ctx) {
                            await tick();
                            ctx.capability({ ready: true });
                            ctx.useOutgoing('server/discover', async (request, _ctx, next) => ({
                                ...(await next({ ...request, params: { _meta: { 'com.example/x': 1 } } })),
                                instructions: 'edited'
                            }));
                        }
                    }
                ]
            });
            await connect();
            expect(client.getInstructions()).toBe('edited');
            expect(sent('server/discover')).toMatchObject([
                {
                    params: {
                        _meta: {
                            'com.example/x': 1,
                            'io.modelcontextprotocol/clientCapabilities': { extensions: { 'com.example/slow': { ready: true } } }
                        }
                    }
                }
            ]);
        });
    });

    describe('useNotification', () => {
        it('keeps order when a layer works after next, and restores the envelope', async () => {
            const received: unknown[] = [];
            const { client, connect } = setUp(ctx =>
                ctx.setNotificationHandler(EVENT, { params: Anything }, ({ n }) => void received.push(n))
            );
            client.useNotification(EVENT, async ({ params }, _ctx, next) => {
                await next({ method: 'com.example/other', params: { n: params?.n } });
                if (params?.n === 1) await tick();
            });
            await connect();
            await Promise.all([1, 2].map(n => client.notification({ method: EVENT, params: { n } })));
            await vi.waitFor(() => expect(received).toEqual([1, 2]));
        });

        it('refuses a late next instead of reordering', async () => {
            const { client, connect, sent } = setUp();
            client.useNotification(EVENT, (event, _ctx, next) => tick().then(() => next(event)));
            await connect();
            await expect(client.notification({ method: EVENT })).rejects.toThrow('must call next() before it awaits');
            expect(sent(EVENT)).toEqual([]);
        });

        it('reports a handler error when a layer does not return next', async () => {
            const onerror = vi.fn();
            const { client, connect } = setUp(ctx => {
                ctx.mcp.server.onerror = onerror;
                ctx.setNotificationHandler(EVENT, { params: z.object({ n: z.number() }) }, () => {});
                ctx.useNotification(EVENT, (event, _ctx, next) => void next(event));
            });
            await connect();
            await client.notification({ method: EVENT, params: { n: 'text' } });
            await vi.waitFor(() => expect(onerror).toHaveBeenCalledOnce());
        });

        it('sees a notification that has no handler', async () => {
            const seen = vi.fn();
            const { client, connect } = setUp(ctx => ctx.useNotification(EVENT, seen));
            await connect();
            await client.notification({ method: EVENT });
            await vi.waitFor(() => expect(seen).toHaveBeenCalledOnce());
        });
    });

    it('shows a tool the _meta that middleware put on the request', async () => {
        const { client, connect } = setUp(ctx =>
            ctx.use('tools/call', (request, requestCtx, next) =>
                next({ ...request, params: { ...request.params, _meta: { 'com.example/x': 1 } } }, requestCtx)
            )
        );
        await connect();
        expect(await client.callTool(echo('meta'))).toMatchObject(says('{"com.example/x":1}'));
    });

    describe('subscriptions/listen', () => {
        it.each(['client', 'server'])('passes every message through both sides until the %s ends it', async closer => {
            const log: string[] = [];
            const around = <T>(side: string, next: () => Promise<T>) => {
                log.push(`${side} open`);
                return next().finally(() => log.push(`${side} done`));
            };
            const watch = (side: string, target: Pick<ServerExtensionContext, 'useNotification'>) => {
                for (const method of [ACK, TOOLS_CHANGED]) {
                    target.useNotification(method, (notification, _ctx, next) => {
                        log.push(`${side} ${method}`);
                        return next(notification);
                    });
                }
            };
            const { client, server, connect, toolsChanged } = setUp(ctx => {
                ctx.use('subscriptions/listen', (request, requestCtx, next) => around('server', () => next(request, requestCtx)));
                watch('server', ctx);
            });
            client.useOutgoing('subscriptions/listen', (request, _ctx, next) => around('client', () => next(request)));
            watch('client', client);
            await connect();

            const subscription = await client.listen({ toolsListChanged: true });
            toolsChanged();
            await vi.waitFor(() =>
                expect(log).toEqual([
                    'client open',
                    'server open',
                    `server ${ACK}`,
                    `client ${ACK}`,
                    `server ${TOOLS_CHANGED}`,
                    `client ${TOOLS_CHANGED}`
                ])
            );
            await (closer === 'client' ? subscription : server).close();
            expect(await subscription.closed).toBe(closer === 'client' ? 'local' : 'graceful');
            await vi.waitFor(() => expect(log.slice(6).toSorted()).toEqual(['client done', 'server done']));
        });

        it('keeps the subscription id, and aborts the signal when it ends', async () => {
            const { client, connect } = setUp(ctx =>
                ctx.useNotification(ACK, (ack, _ctx, next) => next({ ...ack, params: { ...ack.params, _meta: {} } }))
            );
            let signal!: AbortSignal;
            client.useOutgoing('subscriptions/listen', (request, ctx, next) => {
                signal = ctx.signal;
                return Promise.allSettled([next(request), aborted(signal)]).then(() => ({}));
            });
            await connect();
            const subscription = await client.listen({ toolsListChanged: true });
            expect(signal.aborted).toBe(false);
            await subscription.close();
            expect(signal.aborted).toBe(true);
        });

        it.each(['client', 'server'])('fails at once, and frees its slot, when %s middleware throws on the acknowledgement', async side => {
            let calls = 0;
            const throwOnce = (target: Pick<ServerExtensionContext, 'useNotification'>) =>
                target.useNotification(ACK, (ack, _ctx, next) => {
                    if (calls++ === 0) throw new Error('broken layer');
                    return next(ack);
                });
            const { client, connect } = setUp(side === 'server' ? throwOnce : undefined);
            if (side === 'client') throwOnce(client);
            await connect();
            await expect(client.listen({ toolsListChanged: true })).rejects.toThrow('broken layer');
            await vi.waitFor(() => client.listen({ toolsListChanged: true }));
        });

        it('can be refused or narrowed by server middleware', async () => {
            const { client, connect } = setUp(ctx =>
                ctx.use('subscriptions/listen', (request, requestCtx, next) => {
                    if ('promptsListChanged' in (request.params?.notifications as object)) throw new ProtocolError(3371, 'no');
                    return next({ ...request, params: { notifications: {} } }, requestCtx);
                })
            );
            await connect();
            await expect(client.listen({ promptsListChanged: true })).rejects.toMatchObject({ code: 3371 });
            const { honoredFilter } = await client.listen({ toolsListChanged: true });
            expect(honoredFilter).toEqual({});
        });

        it('stays open when a change is suppressed, and still counts toward the limit', async () => {
            let changes = 0;
            const { client, connect, toolsChanged } = setUp(ctx =>
                ctx.useNotification(TOOLS_CHANGED, (change, _ctx, next) => (changes++ === 0 ? undefined : next(change)))
            );
            const received = vi.fn();
            client.setNotificationHandler(TOOLS_CHANGED, received);
            await connect();
            const subscription = await client.listen({ toolsListChanged: true });
            toolsChanged();
            toolsChanged();
            await expect(client.listen({ toolsListChanged: true })).rejects.toThrow('Subscription limit reached');
            await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
            await subscription.close();
            await vi.waitFor(() => client.listen({ toolsListChanged: true }));
        });
    });
});

describe('registration', () => {
    it('lists every extension before any setup runs', () => {
        let ids: string[] = [];
        const server = new McpServer(info, {
            extensions: [extension(ctx => void (ids = ctx.mcp.server.getExtensionIds())), extension(() => {}, 'com.example/b')]
        });
        expect(ids).toEqual(['com.example/a', 'com.example/b']);
        expect(server.server.getExtensionIds()).toEqual(ids);
        expect(new Client(info).getExtensionIds()).toEqual([]);
    });

    it('checks a required capability at connect, so it can be enabled later', async () => {
        const server = new McpServer(info, { extensions: [extension(ctx => ctx.requireCapability('resources'))] });
        const [, far] = InMemoryTransport.createLinkedPair();
        await expect(server.connect(far)).rejects.toThrow('Extension "com.example/a" requires the "resources" capability');
        server.registerResource('r', 'r://1', {}, () => ({ contents: [] }));
        await server.connect(far);
        await server.close();
    });

    it('sends nothing from a client with an unmet requirement', async () => {
        const client = new Client(info, {
            versionNegotiation: { mode: 'auto' },
            extensions: [{ id: 'com.example/a', setup: ctx => ctx.requireCapability('elicitation') }]
        });
        const [near] = InMemoryTransport.createLinkedPair();
        const send = vi.spyOn(near, 'send');
        await expect(client.connect(near)).rejects.toThrow('requires the "elicitation" capability');
        expect(send).not.toHaveBeenCalled();
    });

    it('refuses a name that is already a request, a notification or a core method', () => {
        const request = (name: string) => (ctx: ServerExtensionContext) => ctx.setRequestHandler(name, { params: Anything }, () => ({}));
        const notification = (name: string) => (ctx: ServerExtensionContext) =>
            ctx.setNotificationHandler(name, { params: Anything }, () => {});
        const install =
            (...setups: ServerExtension['setup'][]) =>
            () =>
                new McpServer(info, { extensions: setups.map((setup, index) => extension(setup, `com.example/${index}`)) });
        expect(install(notification(EVENT), notification(EVENT))).toThrow('another handler already serves it');
        expect(install(request(EVENT), notification(EVENT))).toThrow('another handler already serves it');
        expect(install(notification(EVENT), request(EVENT))).toThrow('another handler already serves it');
        expect(install(notification(TOOLS_CHANGED))).toThrow('it is a core notification');
        expect(install(notification('tools/call'))).toThrow('it is a core method');
    });
});

it('still falls back to a 2025 server when middleware rethrows the failed probe', async () => {
    const client = new Client(info, { versionNegotiation: { mode: 'auto' } });
    client.useOutgoing('server/discover', (request, _ctx, next) =>
        next(request).catch(() => {
            throw new Error('wrapped');
        })
    );
    const [near, far] = InMemoryTransport.createLinkedPair();
    await new McpServer(info).connect(far);
    await client.connect(near);
    expect(client.getProtocolEra()).toBe('legacy');
    await client.close();
});
