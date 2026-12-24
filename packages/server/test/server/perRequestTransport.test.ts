/**
 * The per-request HTTP server transport: single-exchange contract, the
 * classification handoff into protocol dispatch, HTTP status mapping for
 * pre-handler rejections, auth-info pass-through, and the close/teardown
 * chain.
 */
import type {
    CallToolResult,
    JSONRPCNotification,
    JSONRPCRequest,
    MessageClassification,
    ServerContext
} from '@modelcontextprotocol/core-internal';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    ProtocolError,
    SdkError,
    SdkErrorCode,
    setNegotiatedProtocolVersion
} from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import { PerRequestHTTPServerTransport, perRequestFlowOf } from '../../src/server/perRequestTransport';
import { Server } from '../../src/server/server';

const MODERN_REVISION = '2026-07-28';
const MODERN: MessageClassification = { era: 'modern', revision: MODERN_REVISION };
const LEGACY: MessageClassification = { era: 'legacy' };

const ENVELOPE = {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_INFO_META_KEY]: { name: 'per-request-test-client', version: '1.0.0' },
    [CLIENT_CAPABILITIES_META_KEY]: {}
};

// `meta: null` builds an envelope-less request; the default is the full envelope.
const toolsCall = (id = 1, meta: Record<string, unknown> | null = ENVELOPE): JSONRPCRequest =>
    ({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'echo', arguments: {}, ...(meta !== null && { _meta: meta }) }
    }) as JSONRPCRequest;

const envelopedRequest = (method: string, id = 1): JSONRPCRequest =>
    ({ jsonrpc: '2.0', id, method, params: { _meta: ENVELOPE } }) as JSONRPCRequest;

interface ServerSetup {
    server: Server;
    lastCtx: () => ServerContext | undefined;
}

function modernServer(options: { toolsCallHandler?: (ctx: ServerContext) => Promise<CallToolResult> } = {}): ServerSetup {
    const server = new Server({ name: 'per-request-test', version: '1.0.0' }, { capabilities: { tools: {} } });
    let captured: ServerContext | undefined;
    const defaultHandler = async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: 'served' }] });
    server.setRequestHandler('tools/call', async (_request, ctx) => {
        captured = ctx;
        return (options.toolsCallHandler ?? defaultHandler)(ctx);
    });
    setNegotiatedProtocolVersion(server, MODERN_REVISION);
    return { server, lastCtx: () => captured };
}

async function connectedTransport(
    server: Server,
    options?: ConstructorParameters<typeof PerRequestHTTPServerTransport>[0]
): Promise<PerRequestHTTPServerTransport> {
    const transport = new PerRequestHTTPServerTransport(options ?? { classification: MODERN });
    await server.connect(transport);
    return transport;
}

const errorOf = (body: unknown) => (body as { error?: { code: number; message: string; data?: unknown } }).error;

describe('single-exchange contract', () => {
    it('throws when a message is handled before a server is connected', async () => {
        const transport = new PerRequestHTTPServerTransport({ classification: MODERN });
        await expect(transport.handleMessage(toolsCall())).rejects.toThrow(/not connected/);
    });

    it('serves exactly one exchange — a second handleMessage throws', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        const first = await transport.handleMessage(toolsCall());
        expect(first.status).toBe(200);
        await expect(transport.handleMessage(toolsCall(2))).rejects.toThrow(/exactly one exchange/);
    });

    it('cannot be started twice', async () => {
        const transport = new PerRequestHTTPServerTransport({ classification: MODERN });
        await transport.start();
        await expect(transport.start()).rejects.toThrow(/already started/);
    });

    it('answers notification POST bodies with 202 and no body', async () => {
        const { server } = modernServer();
        let delivered: string | undefined;
        server.fallbackNotificationHandler = async notification => {
            delivered = notification.method;
        };
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage({ jsonrpc: '2.0', method: 'demo/heartbeat' } as JSONRPCNotification);
        expect(response.status).toBe(202);
        expect(await response.text()).toBe('');
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(delivered).toBe('demo/heartbeat');
        await transport.close();
        await server.close();
    });
});

describe('classification handoff into dispatch', () => {
    it('serves a modern-classified request on a modern-marked instance', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/json');
        const body = (await response.json()) as { result: { content: Array<{ text: string }> } };
        expect(body.result.content[0]?.text).toBe('served');
    });

    it('answers legacy-classified traffic on a modern-marked instance with the protocol-version error and HTTP 400', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server, { classification: LEGACY });
        server.onerror = () => {
            // The mismatch is also surfaced out of band; irrelevant here.
        };
        const response = await transport.handleMessage(toolsCall(1, null));
        expect(response.status).toBe(400);
        const error = errorOf(await response.json());
        expect(error?.code).toBe(-32_022);
        expect(error?.data).toMatchObject({ requested: expect.any(String), supported: expect.any(Array) });
    });

    it('answers modern-classified traffic on an unmarked (legacy) instance with the protocol-version error', async () => {
        const server = new Server({ name: 'unmarked', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/call', async () => ({ content: [] }));
        server.onerror = () => {
            // The mismatch is also surfaced out of band; irrelevant here.
        };
        const transport = await connectedTransport(server, { classification: MODERN });
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(400);
        expect(errorOf(await response.json())?.code).toBe(-32_022);
    });
});

describe('HTTP status mapping', () => {
    it('maps method-not-found for an era-removed method to HTTP 404', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        // `ping` exists on the 2025 era but has no entry on the 2026 registry.
        const response = await transport.handleMessage(envelopedRequest('ping'));
        expect(response.status).toBe(404);
        expect(errorOf(await response.json())).toMatchObject({ code: -32_601, message: 'Method not found' });
    });

    it('maps method-not-found for an unknown method with no handler to HTTP 404', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(envelopedRequest('definitely/unknown'));
        expect(response.status).toBe(404);
        expect(errorOf(await response.json())?.code).toBe(-32_601);
    });

    it('keeps handler-produced errors in-band on HTTP 200, whatever their code', async () => {
        const { server } = modernServer({
            toolsCallHandler: async () => {
                throw new ProtocolError(-32_002, 'resource missing');
            }
        });
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(200);
        // The encode seam maps −32002 → −32602 on the wire; what this test
        // pins is that the error stays IN-BAND on HTTP 200.
        expect(errorOf(await response.json())).toMatchObject({ code: -32_602, message: 'resource missing' });
    });

    it('keeps a handler-thrown method-not-found error in-band on HTTP 200 (the status table is origin-keyed)', async () => {
        // A handler relaying a downstream -32601 (a proxy/relay tool is the
        // realistic case) is a handler-produced error: it must not be
        // re-mapped to HTTP 404 just because the ladder table maps that code
        // for ladder-originated rejections.
        const { server } = modernServer({
            toolsCallHandler: async () => {
                throw new ProtocolError(-32_601, 'Method not found');
            }
        });
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(200);
        expect(errorOf(await response.json())).toMatchObject({ code: -32_601, message: 'Method not found' });
    });

    it('keeps a handler-thrown unsupported-protocol-version error in-band on HTTP 200', async () => {
        // A handler relaying a downstream peer's -32022 is not THIS server
        // rejecting the caller's version; like the -32601 relay above it must
        // not be re-mapped just because the ladder table maps that code.
        const { server } = modernServer({
            toolsCallHandler: async () => {
                throw new ProtocolError(-32_022, 'Unsupported protocol version: 2099-01-01');
            }
        });
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(200);
        expect(errorOf(await response.json())?.code).toBe(-32_022);
    });

    it('maps a post-dispatch -32021 (MissingRequiredClientCapability) to HTTP 400: the spec mandates that status per-error', async () => {
        const { server } = modernServer({
            toolsCallHandler: async () => {
                throw new ProtocolError(-32_021, 'Missing required client capabilities: sampling', {
                    requiredCapabilities: { sampling: {} }
                });
            }
        });
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(400);
        // The spec shape: `requiredCapabilities` is a ClientCapabilities
        // OBJECT, never an array.
        expect(errorOf(await response.json())).toMatchObject({ code: -32_021, data: { requiredCapabilities: { sampling: {} } } });
    });

    it('leaves a post-dispatch -32021 on the already-open HTTP 200 stream when the handler streamed first', async () => {
        // Once the lazy SSE upgrade has happened, the 200 is committed — and
        // the error must still REACH the client as the stream's terminal
        // frame rather than being swallowed by the status-mapping arm.
        const { server } = modernServer({
            toolsCallHandler: async ctx => {
                await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: 'capability-test', progress: 1 } });
                throw new ProtocolError(-32_021, 'Missing required client capabilities: sampling');
            }
        });
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('text/event-stream');
        const frames = (await response.text()).split('\n\n').filter(frame => frame.includes('data: '));
        const terminal = frames.at(-1)!;
        expect(JSON.parse(terminal.split('data: ')[1]!)).toMatchObject({ id: 1, error: { code: -32_021 } });
    });

    it('keeps handler-produced invalid-params errors in-band on HTTP 200 (never status-mapped)', async () => {
        const { server } = modernServer({
            toolsCallHandler: async () => {
                throw new ProtocolError(-32_602, 'bad arguments');
            }
        });
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage(toolsCall());
        expect(response.status).toBe(200);
        expect(errorOf(await response.json())?.code).toBe(-32_602);
    });

    it('keeps the dispatch-level envelope check in-band: only the edge classifier maps invalid params to 400', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        // Modern-classified request without the _meta envelope: the dispatch
        // layer rejects it with invalid params; the transport does not turn
        // that into an HTTP-level failure.
        const response = await transport.handleMessage(toolsCall(1, null));
        expect(response.status).toBe(200);
        expect(errorOf(await response.json())?.code).toBe(-32_602);
    });
});

describe('auth info is strictly pass-through', () => {
    it('never derives authInfo from the inbound request headers', async () => {
        const { server, lastCtx } = modernServer();
        const transport = await connectedTransport(server);
        const request = new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { authorization: 'Bearer super-secret-token', 'content-type': 'application/json' }
        });
        const response = await transport.handleMessage(toolsCall(), { request });
        expect(response.status).toBe(200);
        const ctx = lastCtx();
        expect(ctx?.http?.req).toBe(request);
        // The Authorization header is visible on the raw request, but it is
        // never promoted to validated auth info by the transport.
        expect(ctx?.http?.req?.headers.get('authorization')).toBe('Bearer super-secret-token');
        expect(ctx?.http?.authInfo).toBeUndefined();
    });

    it('surfaces caller-provided authInfo unchanged', async () => {
        const { server, lastCtx } = modernServer();
        const transport = await connectedTransport(server);
        const authInfo = { token: 'validated-token', clientId: 'client-1', scopes: ['mcp'] };
        const response = await transport.handleMessage(toolsCall(), { authInfo });
        expect(response.status).toBe(200);
        expect(lastCtx()?.http?.authInfo).toEqual(authInfo);
    });
});

describe('teardown and the close chain', () => {
    it('close is idempotent and fires onclose exactly once', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        let closes = 0;
        const previous = transport.onclose;
        transport.onclose = () => {
            closes += 1;
            previous?.();
        };
        await transport.close();
        await transport.close();
        expect(closes).toBe(1);
    });

    it('server.close() and transport.close() do not re-enter each other', async () => {
        const first = modernServer();
        const firstTransport = await connectedTransport(first.server);
        await first.server.close();
        await firstTransport.close();

        const second = modernServer();
        const secondTransport = await connectedTransport(second.server);
        await secondTransport.close();
        await second.server.close();
    });

    it('closing mid-request rejects the pending response and aborts the handler', async () => {
        let observedSignal: AbortSignal | undefined;
        const { server } = modernServer({
            toolsCallHandler: ctx => {
                observedSignal = ctx.mcpReq.signal;
                return new Promise<never>(() => {
                    // never resolves; the exchange is torn down externally
                });
            }
        });
        const transport = await connectedTransport(server);
        const pending = transport.handleMessage(toolsCall());
        const expectation = expect(pending).rejects.toSatisfy(
            (error: unknown) => error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed
        );
        await new Promise(resolve => setTimeout(resolve, 5));
        await transport.close();
        await expectation;
        expect(observedSignal?.aborted).toBe(true);
    });

    it('an aborted request signal cancels the exchange', async () => {
        let observedSignal: AbortSignal | undefined;
        const { server } = modernServer({
            toolsCallHandler: ctx => {
                observedSignal = ctx.mcpReq.signal;
                return new Promise<never>(() => {
                    // parked until the client goes away
                });
            }
        });
        const transport = await connectedTransport(server);
        const abortController = new AbortController();
        const request = new Request('http://localhost/mcp', { method: 'POST', signal: abortController.signal });
        const pending = transport.handleMessage(toolsCall(), { request });
        const expectation = expect(pending).rejects.toSatisfy(
            (error: unknown) => error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed
        );
        await new Promise(resolve => setTimeout(resolve, 5));
        abortController.abort();
        await expectation;
        expect(observedSignal?.aborted).toBe(true);
    });

    it('rejects with the typed connection-closed error when the request signal is already aborted', async () => {
        const { server, lastCtx } = modernServer();
        const transport = await connectedTransport(server);
        const abortController = new AbortController();
        abortController.abort();
        const request = new Request('http://localhost/mcp', { method: 'POST', signal: abortController.signal });
        await expect(transport.handleMessage(toolsCall(), { request })).rejects.toSatisfy(
            (error: unknown) => error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed
        );
        // The handler never ran; the exchange was torn down before dispatch.
        expect(lastCtx()).toBeUndefined();
    });

    it('drops writes after close without raising or reporting through onerror', async () => {
        const { server } = modernServer();
        const transport = await connectedTransport(server);
        await transport.close();
        // If the closed-guard were removed, this response (for a request the
        // transport never saw) would be reported through onerror as an
        // unknown-request-id write.
        const errors: Error[] = [];
        transport.onerror = error => errors.push(error);
        await expect(transport.send({ jsonrpc: '2.0', id: 1, result: {} }, { relatedRequestId: 1 })).resolves.toBeUndefined();
        expect(errors).toHaveLength(0);
    });

    it('drops messages unrelated to the in-flight request', async () => {
        const { server } = modernServer({
            toolsCallHandler: async () => ({ content: [{ type: 'text', text: 'done' }] })
        });
        const transport = await connectedTransport(server);
        const pending = transport.handleMessage(toolsCall());
        // A session-wide notification with no related request has nowhere to
        // go on a per-request exchange.
        await transport.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        const response = await pending;
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/json');
    });
});

describe('response stream flow (package-internal)', () => {
    it('streams on a runtime without ByteLengthQueuingStrategy, such as the Next.js Edge Runtime', async () => {
        vi.stubGlobal('ByteLengthQueuingStrategy', undefined);
        try {
            const { server } = modernServer({
                toolsCallHandler: async ctx => {
                    await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: 'tok', progress: 1 } });
                    return { content: [] };
                }
            });
            const transport = await connectedTransport(server);
            const response = await transport.handleMessage(toolsCall());
            expect(await response.text()).toContain('notifications/progress');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('reports the unread bytes, resolves drained() once the consumer asks for more, and abort() drops them with the errored stream and closes the exchange', async () => {
        let ctx: ServerContext | undefined;
        const { server } = modernServer({
            toolsCallHandler: handlerCtx => {
                ctx = handlerCtx;
                return new Promise<never>(() => {
                    // parked: the exchange streams until it is aborted
                });
            }
        });
        const transport = await connectedTransport(server);
        const flow = perRequestFlowOf(transport)!;
        expect(perRequestFlowOf(undefined)).toBeUndefined();
        let closed = false;
        const onclose = transport.onclose;
        transport.onclose = () => {
            closed = true;
            onclose?.();
        };
        const pending = transport.handleMessage(toolsCall());
        await vi.waitFor(() => expect(ctx).toBeDefined());
        const progress = (n: number) =>
            ctx!.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: 'tok', progress: n } });
        expect(flow.backlog()).toBe(0);
        await expect(flow.drained()).resolves.toBeUndefined();

        await progress(1);
        await progress(2);
        const reader = (await pending).body!.getReader();
        const unread = flow.backlog();
        expect(unread).toBeGreaterThan(0);
        let drained = false;
        // Every wait of one drain epoch shares a promise, so a wait that gives up leaves nothing behind.
        const epoch = flow.drained();
        expect(flow.drained()).toBe(epoch);
        const waiting = epoch.then(() => (drained = true));
        await reader.read();
        expect(flow.backlog()).toBeLessThan(unread);
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(drained).toBe(false);
        await reader.read();
        // Nothing is queued now, so this read asks the stream for more.
        const asked = reader.read();
        await waiting;
        expect(flow.backlog()).toBe(0);

        await progress(3);
        await progress(4);
        expect((await asked).done).toBe(false);
        expect(flow.backlog()).toBeGreaterThan(0);
        expect(flow.drained()).not.toBe(epoch);
        flow.abort();
        expect(flow.backlog()).toBe(0);
        await expect(reader.read()).rejects.toThrow('The client stopped reading the response stream');
        expect(closed).toBe(true);
        expect(ctx!.mcpReq.signal.aborted).toBe(true);
    });
});

describe('custom-method requests', () => {
    it('serves custom (extension) methods registered with explicit schemas', async () => {
        const { server } = modernServer();
        server.setRequestHandler('app/echo', { params: z.looseObject({ value: z.string() }) }, async params => ({
            echoed: params.value
        }));
        const transport = await connectedTransport(server);
        const response = await transport.handleMessage({
            jsonrpc: '2.0',
            id: 4,
            method: 'app/echo',
            params: { value: 'hello', _meta: ENVELOPE }
        } as JSONRPCRequest);
        expect(response.status).toBe(200);
        const body = (await response.json()) as { result: { echoed: string } };
        expect(body.result.echoed).toBe('hello');
    });

    it.each(['json', 'sse'] as const)(
        'delivers -32603 instead of dropping the response when a tool returns an unserializable result (%s mode)',
        async responseMode => {
            const { server } = modernServer({
                toolsCallHandler: async () =>
                    ({
                        content: [{ type: 'text', text: 'ok' }],
                        structuredContent: { count: 1n }
                    }) as unknown as CallToolResult
            });
            const errors: Error[] = [];
            server.onerror = err => void errors.push(err);
            const transport = await connectedTransport(server, { classification: MODERN, responseMode });
            const response = await transport.handleMessage(toolsCall(7));
            expect(response.status).toBe(200);
            if (responseMode === 'json') {
                const body = (await response.json()) as { id: number; error: { code: number } };
                expect(body.id).toBe(7);
                expect(body.error.code).toBe(-32_603);
            } else {
                const text = await response.text();
                expect(text).toContain('"code":-32603');
                expect(text).toContain('"id":7');
            }
            expect(errors).toHaveLength(1);
        }
    );
});
