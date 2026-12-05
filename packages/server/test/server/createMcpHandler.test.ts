/**
 * createMcpHandler: the dual-era HTTP entry.
 *
 * Covers the two legacy postures ('stateless' — the default — and 'reject' →
 * modern-only strict), the isLegacyRequest predicate and the user-land routing
 * pattern that replaces the removed handler-valued legacy option, the handler
 * faces, the per-request era write + client-identity backfill, notification
 * routing, the response-mode knob, and close() teardown of the modern leg.
 */
import type { SdkLogger } from '@modelcontextprotocol/core-internal';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import type { McpRequestContext } from '../../src/server/createMcpHandler';
import { createMcpHandler, isLegacyRequest } from '../../src/server/createMcpHandler';
import { McpServer } from '../../src/server/mcp';
import { PerRequestHTTPServerTransport } from '../../src/server/perRequestTransport';

const MODERN_REVISION = '2026-07-28';

const ENVELOPE = {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_INFO_META_KEY]: { name: 'entry-test-client', version: '3.2.1' },
    [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } }
};

interface JSONRPCErrorBody {
    jsonrpc: string;
    id: unknown;
    error: { code: number; message: string; data?: Record<string, unknown> };
}

function modernToolsCall(name: string, args: Record<string, unknown>, envelope: Record<string, unknown> = ENVELOPE): unknown {
    return {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args, _meta: envelope }
    };
}

/**
 * The SEP-2243 standard headers a conformant client derives from the body it
 * sends. Only emitted for a body carrying a modern envelope claim, so legacy
 * test cells stay byte-untouched; spread before any explicit `headers` so a
 * caller that needs to test a stripped or disagreeing header can override.
 */
function bodyDerivedStandardHeaders(body: unknown): Record<string, string> {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return {};
    const b = body as { method?: unknown; params?: { name?: unknown; uri?: unknown; _meta?: Record<string, unknown> } };
    const claimedVersion = b.params?._meta?.[PROTOCOL_VERSION_META_KEY];
    if (b.params === undefined || typeof claimedVersion !== 'string') return {};
    const out: Record<string, string> = { 'mcp-protocol-version': claimedVersion };
    if (typeof b.method === 'string') out['mcp-method'] = b.method;
    const name = b.method === 'resources/read' ? b.params.uri : b.params.name;
    if (typeof name === 'string') out['mcp-name'] = name;
    return out;
}

function postRequest(body: unknown, headers: Record<string, string> = {}): Request {
    return new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...bodyDerivedStandardHeaders(body),
            ...headers
        },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    });
}

interface TestFactoryState {
    contexts: McpRequestContext[];
    products: McpServer[];
    oninitializedCalls: number;
}

function testFactory(): { factory: (ctx: McpRequestContext) => McpServer; state: TestFactoryState } {
    const state: TestFactoryState = { contexts: [], products: [], oninitializedCalls: 0 };
    const factory = (ctx: McpRequestContext): McpServer => {
        state.contexts.push(ctx);
        const mcpServer = new McpServer({ name: 'entry-test-server', version: '1.0.0' });
        mcpServer.server.oninitialized = () => {
            state.oninitializedCalls += 1;
        };
        mcpServer.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
            content: [{ type: 'text', text }]
        }));
        mcpServer.registerTool('whoami', { inputSchema: z.object({}) }, async (_args, ctx2) => ({
            content: [{ type: 'text', text: ctx2.http?.authInfo?.clientId ?? 'anonymous' }]
        }));
        mcpServer.registerTool('progress-then-echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }, ctx2) => {
            await ctx2.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: 'tok', progress: 1 } });
            return { content: [{ type: 'text', text }] };
        });
        mcpServer.registerTool('park', { inputSchema: z.object({}) }, async (_args, ctx2) => {
            await new Promise<void>(resolve => {
                ctx2.mcpReq.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return { content: [{ type: 'text', text: 'aborted' }] };
        });
        state.products.push(mcpServer);
        return mcpServer;
    };
    return { factory, state };
}

describe('createMcpHandler — modern path', () => {
    it('serves an envelope-carrying request on a fresh modern instance', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'hello' })));
        expect(response.status).toBe(200);
        const body = (await response.json()) as { result: { content: Array<{ text: string }> } };
        expect(body.result.content[0]?.text).toBe('hello');

        expect(state.contexts).toHaveLength(1);
        expect(state.contexts[0]?.era).toBe('modern');
        expect(state.contexts[0]?.requestInfo).toBeInstanceOf(Request);
    });

    it('serves server/discover on the modern path with the modern supported list', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(
            postRequest({ jsonrpc: '2.0', id: 5, method: 'server/discover', params: { _meta: ENVELOPE } })
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
            result: { supportedVersions: string[]; _meta: Record<string, { name: string }> };
        };
        expect(body.result.supportedVersions).toEqual([MODERN_REVISION]);
        // #3002: identity in the result `_meta`, never the body.
        expect(body.result._meta['io.modelcontextprotocol/serverInfo']!.name).toBe('entry-test-server');
    });

    it('backfills the deprecated accessors and the negotiated revision from the validated envelope (per-request instance state)', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'x' })));
        expect(response.status).toBe(200);

        const server = state.products[0]!.server;
        expect(server.getClientVersion()).toEqual({ name: 'entry-test-client', version: '3.2.1' });
        expect(server.getClientCapabilities()).toEqual({ elicitation: { form: {} } });
        expect(server.getNegotiatedProtocolVersion()).toBe(MODERN_REVISION);
    });

    it('never fires oninitialized on the modern path and never needs setProtocolVersion on the per-request transport', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        // A 2026-classified `notifications/initialized` (modern header, no body claim)
        // is acknowledged but the era registry has no such notification, so the
        // legacy lifecycle callback structurally cannot fire.
        const response = await handler.fetch(
            postRequest(
                { jsonrpc: '2.0', method: 'notifications/initialized' },
                { 'mcp-protocol-version': MODERN_REVISION, 'mcp-method': 'notifications/initialized' }
            )
        );
        expect(response.status).toBe(202);
        expect(state.oninitializedCalls).toBe(0);

        // The legacy transport's setProtocolVersion side effect is moot by construction:
        // the per-request transport does not implement the optional hook at all.
        const transport = new PerRequestHTTPServerTransport({ classification: { era: 'modern', revision: MODERN_REVISION } });
        expect((transport as { setProtocolVersion?: unknown }).setProtocolVersion).toBeUndefined();
    });

    it('passes caller-supplied authInfo through to handler context and never derives it from headers', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const withAuth = await handler.fetch(postRequest(modernToolsCall('whoami', {})), {
            authInfo: { token: 'verified', clientId: 'client-7', scopes: [] }
        });
        const withAuthBody = (await withAuth.json()) as { result: { content: Array<{ text: string }> } };
        expect(withAuthBody.result.content[0]?.text).toBe('client-7');

        const withoutAuth = await handler.fetch(postRequest(modernToolsCall('whoami', {}), { authorization: 'Bearer raw-header-token' }));
        const withoutAuthBody = (await withoutAuth.json()) as { result: { content: Array<{ text: string }> } };
        expect(withoutAuthBody.result.content[0]?.text).toBe('anonymous');
    });

    it('answers era-removed and unknown methods with method-not-found over HTTP 404', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const eraRemoved = await handler.fetch(
            postRequest({ jsonrpc: '2.0', id: 2, method: 'logging/setLevel', params: { level: 'info', _meta: ENVELOPE } })
        );
        expect(eraRemoved.status).toBe(404);
        const eraRemovedBody = (await eraRemoved.json()) as JSONRPCErrorBody;
        expect(eraRemovedBody.error.code).toBe(-32_601);
        expect(eraRemovedBody.id).toBe(2);

        const unknown = await handler.fetch(postRequest({ jsonrpc: '2.0', id: 3, method: 'no/such-method', params: { _meta: ENVELOPE } }));
        expect(unknown.status).toBe(404);
        const unknownBody = (await unknown.json()) as JSONRPCErrorBody;
        expect(unknownBody.error.code).toBe(-32_601);
        expect(unknownBody.id).toBe(3);
    });

    it('rejects an envelope claiming a revision the endpoint does not serve with the supported list', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(
            postRequest(modernToolsCall('echo', { text: 'x' }, { ...ENVELOPE, [PROTOCOL_VERSION_META_KEY]: '2030-01-01' }))
        );
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_022);
        expect(body.error.data?.['supported']).toEqual([MODERN_REVISION]);
        expect(body.error.data?.['requested']).toBe('2030-01-01');
        expect(body.id).toBe(1);
        expect(state.contexts).toHaveLength(0);
    });

    it('rejects a header/body protocol-version mismatch with -32020 (HeaderMismatch) over HTTP 400', async () => {
        const { factory } = testFactory();
        const onerror = vi.fn();
        const handler = createMcpHandler(factory, { onerror });

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'x' }), { 'mcp-protocol-version': '2025-11-25' }));
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_020);
        // The rejection echoes the request id.
        expect(body.id).toBe(1);
        expect(onerror).toHaveBeenCalled();
    });

    it('rejects a modern-classified request without a _meta envelope with -32602 naming the missing key over HTTP 400', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        // The MCP-Protocol-Version header names the modern revision but the body
        // carries no per-request envelope: invalid params naming what is missing,
        // not a version error and not silent legacy serving.
        const response = await handler.fetch(
            postRequest(
                { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
                { 'mcp-protocol-version': MODERN_REVISION, 'mcp-method': 'tools/list' }
            )
        );
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_602);
        expect(JSON.stringify(body.error.data)).toContain('_meta');
        expect(body.id).toBe(11);
        expect(state.contexts).toHaveLength(0);
    });

    it('answers entry-internal failures with 500/-32603 and reports them through onerror', async () => {
        const onerror = vi.fn();
        const handler = createMcpHandler(
            () => {
                throw new Error('factory exploded');
            },
            { onerror }
        );

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'x' })));
        expect(response.status).toBe(500);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_603);
        expect(body.id).toBe(1);
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: 'factory exploded' }));
    });

    it('restores a reused server onclose handler after each modern exchange', async () => {
        const reused = new McpServer({ name: 'entry-test-server', version: '1.0.0' });
        reused.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
            content: [{ type: 'text', text }]
        }));

        const originalOnClose = vi.fn();
        reused.server.onclose = originalOnClose;

        const handler = createMcpHandler(() => reused);

        for (let i = 0; i < 3; i++) {
            const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: `hello-${i}` })));
            expect(response.status).toBe(200);
            await response.text();
            expect(reused.server.onclose).toBe(originalOnClose);
        }

        expect(originalOnClose).toHaveBeenCalledTimes(3);
    });

    it('keeps an onclose handler that was installed during the exchange', async () => {
        const reused = new McpServer({ name: 'entry-test-server', version: '1.0.0' });
        const installedDuringExchange = vi.fn();
        let chained: (() => void) | undefined;
        reused.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => {
            if (chained === undefined) {
                const previous = reused.server.onclose;
                chained = () => {
                    installedDuringExchange();
                    previous?.();
                };
                reused.server.onclose = chained;
            }
            return { content: [{ type: 'text', text }] };
        });

        const handler = createMcpHandler(() => reused);

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'hello' })));
        expect(response.status).toBe(200);
        await response.text();

        expect(reused.server.onclose).toBe(chained);
        expect(installedDuringExchange).toHaveBeenCalledTimes(1);
    });

    it('closes and releases the per-request instance when a modern exchange fails internally', async () => {
        const { factory, state } = testFactory();
        const onerror = vi.fn();
        let closeCalls = 0;
        const failingFactory = (ctx: McpRequestContext): McpServer => {
            const product = factory(ctx);
            vi.spyOn(product.server, 'connect').mockRejectedValue(new Error('connect exploded'));
            const realClose = product.server.close.bind(product.server);
            product.server.close = async () => {
                closeCalls += 1;
                await realClose();
            };
            return product;
        };
        const handler = createMcpHandler(failingFactory, { onerror });

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'x' })));
        expect(response.status).toBe(500);
        expect(((await response.json()) as JSONRPCErrorBody).error.code).toBe(-32_603);
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: 'connect exploded' }));
        expect(state.contexts).toHaveLength(1);

        // The failed exchange's instance was closed and released from the
        // in-flight set: the handler's own close() finds nothing to tear down.
        expect(closeCalls).toBe(1);
        await handler.close();
        expect(closeCalls).toBe(1);
    });

    it('rejects a malformed envelope behind a present claim with invalid params naming the offending key', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(
            postRequest(modernToolsCall('echo', { text: 'x' }, { [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION }))
        );
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_602);
        // clientCapabilities is the missing REQUIRED key; clientInfo is a
        // SHOULD since spec PR #3002 and its absence is never an error.
        expect(JSON.stringify(body.error.data)).toContain('clientCapabilities');
        expect(JSON.stringify(body.error.data)).not.toContain('clientInfo');
        expect(body.id).toBe(1);
        expect(state.contexts).toHaveLength(0);
    });
});

describe("createMcpHandler — modern-only strict (legacy: 'reject')", () => {
    it('rejects envelope-less requests with the unsupported-protocol-version error and the supported list', async () => {
        const { factory, state } = testFactory();
        const onerror = vi.fn();
        const handler = createMcpHandler(factory, { legacy: 'reject', onerror });

        const response = await handler.fetch(
            postRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } })
        );
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_022);
        expect(body.error.data?.['supported']).toEqual([MODERN_REVISION]);
        expect(body.id).toBe(1);
        expect(state.contexts).toHaveLength(0);
        expect(onerror).toHaveBeenCalled();
    });

    it('rejects an envelope-less initialize naming the supported and requested versions', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });

        const response = await handler.fetch(
            postRequest({
                jsonrpc: '2.0',
                id: 'init-1',
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', clientInfo: { name: 'legacy', version: '1.0' }, capabilities: {} }
            })
        );
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_022);
        expect(body.error.data?.['supported']).toEqual([MODERN_REVISION]);
        expect(body.error.data?.['requested']).toBe('2025-11-25');
        expect(body.id).toBe('init-1');
    });

    it('answers GET and DELETE with 405 Method not allowed', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });

        for (const method of ['GET', 'DELETE']) {
            const response = await handler.fetch(new Request('http://localhost/mcp', { method }));
            expect(response.status).toBe(405);
            const body = (await response.json()) as JSONRPCErrorBody;
            expect(body.error.code).toBe(-32_000);
            expect(body.error.message).toBe('Method not allowed.');
            // Body-less methods carry no request id to echo.
            expect(body.id).toBeNull();
        }
    });

    it('rejects batch and response-body POSTs as invalid requests', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });

        const batch = await handler.fetch(postRequest([{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }]));
        expect(batch.status).toBe(400);
        const batchBody = (await batch.json()) as JSONRPCErrorBody;
        expect(batchBody.error.code).toBe(-32_600);
        // A whole-array rejection corresponds to no single request: id stays null.
        expect(batchBody.id).toBeNull();

        const responseBody = await handler.fetch(postRequest({ jsonrpc: '2.0', id: 9, result: { ok: true } }));
        expect(responseBody.status).toBe(400);
        const responseBodyJson = (await responseBody.json()) as JSONRPCErrorBody;
        expect(responseBodyJson.error.code).toBe(-32_600);
        // A posted response is not a request; there is no request id to echo.
        expect(responseBodyJson.id).toBeNull();
    });

    it('answers unparseable JSON with a parse error', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });

        const response = await handler.fetch(postRequest('{not json'));
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_700);
        // The id could not be read from the malformed body, so it stays null.
        expect(body.id).toBeNull();
    });

    it('acknowledges and drops legacy-classified notifications (202, never dispatched)', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });

        const response = await handler.fetch(
            postRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-method': 'something/else' })
        );
        expect(response.status).toBe(202);
        expect(await response.text()).toBe('');
        // Never dispatched: no instance was even constructed, and the Mcp-Method
        // header is never enforced on legacy notifications.
        expect(state.contexts).toHaveLength(0);
    });

    it('routes a notification POST by the modern header when the body carries no claim', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });

        const response = await handler.fetch(
            postRequest(
                { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
                { 'mcp-protocol-version': MODERN_REVISION }
            )
        );
        expect(response.status).toBe(202);
        expect(state.contexts).toHaveLength(1);
        expect(state.contexts[0]?.era).toBe('modern');
    });

    it('names the modern revisions in the strict rejection data so legacy clients can discover the endpoint era', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'reject' });
        const response = await handler.fetch(postRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
        const body = (await response.json()) as JSONRPCErrorBody;
        // The strict rejection deliberately names the modern revisions so a legacy
        // client can discover what the endpoint serves from the error alone.
        expect(JSON.stringify(body.error.data)).toContain(MODERN_REVISION);
    });
});

describe('createMcpHandler — stateless legacy fallback (the default)', () => {
    it('serves a 2025-era client by default through the frozen stateless idiom with a fresh instance per request', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const initialize = await handler.fetch(
            postRequest({
                jsonrpc: '2.0',
                id: 'init-1',
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', clientInfo: { name: 'legacy-client', version: '1.0' }, capabilities: {} }
            })
        );
        expect(initialize.status).toBe(200);
        expect(await initialize.text()).toContain('"protocolVersion":"2025-11-25"');

        const toolsCall = await handler.fetch(
            postRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: 'legacy hello' } } })
        );
        expect(toolsCall.status).toBe(200);
        expect(await toolsCall.text()).toContain('legacy hello');

        expect(state.contexts).toHaveLength(2);
        expect(state.contexts.every(ctx => ctx.era === 'legacy')).toBe(true);
        expect(state.products[0]).not.toBe(state.products[1]);
        // Hand-shaped legacy serving never marks instances as modern.
        expect(state.products[0]!.server.getNegotiatedProtocolVersion()).not.toBe(MODERN_REVISION);
    });

    it("serves the same legacy traffic when 'stateless' is passed explicitly (the explicit value of the default)", async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory, { legacy: 'stateless' });

        const initialize = await handler.fetch(
            postRequest({
                jsonrpc: '2.0',
                id: 'init-2',
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', clientInfo: { name: 'legacy-client', version: '1.0' }, capabilities: {} }
            })
        );
        expect(initialize.status).toBe(200);
        expect(await initialize.text()).toContain('"protocolVersion":"2025-11-25"');
        expect(state.contexts[0]?.era).toBe('legacy');
    });

    it('answers GET and DELETE like the canonical stateless example (405, Method not allowed.)', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        for (const method of ['GET', 'DELETE']) {
            const response = await handler.fetch(new Request('http://localhost/mcp', { method }));
            expect(response.status).toBe(405);
            expect(response.headers.get('Allow')).toBe('POST');
            const body = (await response.json()) as JSONRPCErrorBody;
            expect(body.error.code).toBe(-32_000);
            expect(body.error.message).toBe('Method not allowed.');
        }
    });

    it('routes legacy notification POSTs to the legacy leg (202 acknowledged by the stateless transport)', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(postRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }));
        expect(response.status).toBe(202);
        expect(state.contexts).toHaveLength(1);
        expect(state.contexts[0]?.era).toBe('legacy');
    });

    it('routes all-legacy batch arrays to the legacy leg unchanged', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(
            postRequest([
                { jsonrpc: '2.0', method: 'notifications/initialized' },
                { jsonrpc: '2.0', method: 'notifications/roots/list_changed' }
            ])
        );
        expect(response.status).toBe(202);
    });

    it('hands unparseable bodies to the legacy leg so the parse error stays the legacy transport answer', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(postRequest('{not json'));
        expect(response.status).toBe(400);
        const body = (await response.json()) as JSONRPCErrorBody;
        expect(body.error.code).toBe(-32_700);
    });

    it('answers 413 for a request body over the size limit before creating a server', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const streamed = postRequest('x'.repeat(4 * 1024 * 1024 + 1));
        const declared = postRequest('{}', { 'Content-Length': String(4 * 1024 * 1024 + 1) });
        for (const request of [streamed, declared]) {
            const response = await handler.fetch(request);
            expect(response.status).toBe(413);
            expect(((await response.json()) as JSONRPCErrorBody).error.code).toBe(-32_000);
        }
        expect(state.contexts).toHaveLength(0);
    });

    it('maxRequestBodySize moves the bound for the entry, its stateless legacy leg, and isLegacyRequest', async () => {
        const { factory, state } = testFactory();
        const paddedPing = { jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(5 * 1024 * 1024) } };

        const roomy = createMcpHandler(factory, { maxRequestBodySize: 8 * 1024 * 1024 });
        const served = await roomy.fetch(postRequest(paddedPing));
        expect(served.status).toBe(200);
        expect(await served.text()).toContain('"result":{}');
        expect(state.contexts).toHaveLength(1);

        const strict = createMcpHandler(factory, { maxRequestBodySize: 1024 });
        const refused = await strict.fetch(postRequest('x'.repeat(1025)));
        expect(refused.status).toBe(413);
        expect(((await refused.json()) as JSONRPCErrorBody).error.message).toMatch(/must not exceed 1024 bytes/);
        expect(state.contexts).toHaveLength(1);

        expect(await isLegacyRequest(postRequest(paddedPing))).toBe(false);
        expect(await isLegacyRequest(postRequest(paddedPing), undefined, { maxRequestBodySize: 8 * 1024 * 1024 })).toBe(true);

        for (const invalid of [0, -1, Number.NaN]) {
            expect(() => createMcpHandler(factory, { maxRequestBodySize: invalid })).toThrow(RangeError);
        }
    });

    it('still serves the modern path on the same endpoint (one factory, both legs)', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        const modern = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'modern hello' })));
        expect(modern.status).toBe(200);
        expect(await modern.text()).toContain('modern hello');
        expect(state.contexts[0]?.era).toBe('modern');
    });

    it("reports legacy-leg failures through the entry's onerror instead of swallowing them", async () => {
        const onerror = vi.fn();
        const handler = createMcpHandler(
            ctx => {
                if (ctx.era === 'legacy') {
                    throw new Error('legacy factory exploded');
                }
                return new McpServer({ name: 'modern-only-product', version: '1.0.0' });
            },
            { onerror }
        );

        const response = await handler.fetch(postRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
        expect(response.status).toBe(500);
        expect(((await response.json()) as JSONRPCErrorBody).error.code).toBe(-32_603);
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: 'legacy factory exploded' }));
    });

    it('keeps classifier rejections authoritative on the dual arm (pins the current -32600 cells with the fallback active)', async () => {
        const { factory, state } = testFactory();
        const handler = createMcpHandler(factory);

        // Parsed-but-not-JSON-RPC single object: the entry's -32600, not the
        // legacy transport's -32700.
        const notJsonRpc = await handler.fetch(postRequest({ hello: 'world' }));
        expect(notJsonRpc.status).toBe(400);
        expect(((await notJsonRpc.json()) as JSONRPCErrorBody).error.code).toBe(-32_600);

        // Empty batch: the entry's -32600/400, not the legacy leg's 202 ack.
        const emptyBatch = await handler.fetch(postRequest([]));
        expect(emptyBatch.status).toBe(400);
        expect(((await emptyBatch.json()) as JSONRPCErrorBody).error.code).toBe(-32_600);

        // A batch containing an invalid element is rejected on both arms (element-wise classification).
        const mixedBatch = await handler.fetch(postRequest([{ jsonrpc: '2.0', method: 'notifications/initialized' }, { nope: true }]));
        expect(mixedBatch.status).toBe(400);
        expect(((await mixedBatch.json()) as JSONRPCErrorBody).error.code).toBe(-32_600);

        // The legacy leg is never consulted for these cells.
        expect(state.contexts).toHaveLength(0);
    });

    it('answers a legacy-direction server/discover with a plain method-not-found and zero 2026 vocabulary', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(postRequest({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: {} }));
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain('-32601');
        expect(text).toContain('Method not found');
        expect(text).not.toContain('2026');
    });
});

describe('createMcpHandler — user-land routing with isLegacyRequest (replaces the handler-valued legacy option)', () => {
    it('routes legacy traffic to an existing handler with the original bytes untouched, alongside a strict modern entry', async () => {
        const { factory, state } = testFactory();
        const original = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
        let receivedBody: string | undefined;
        const existingLegacyHandler = vi.fn(async (request: Request) => {
            receivedBody = await request.text();
            return new Response('legacy-served', { status: 299 });
        });
        const modern = createMcpHandler(factory, { legacy: 'reject' });
        // The documented routing pattern: the predicate decides, the strict
        // entry serves everything that is not legacy.
        const route = async (request: Request): Promise<Response> => {
            if (await isLegacyRequest(request)) {
                return existingLegacyHandler(request);
            }
            return modern.fetch(request);
        };

        // A claim-less 2025 request reaches the existing handler with its body
        // still readable — the predicate classifies a clone, never the original.
        const response = await route(postRequest(original));
        expect(response.status).toBe(299);
        expect(await response.text()).toBe('legacy-served');
        expect(receivedBody).toBe(JSON.stringify(original));

        // GET/DELETE are method-routed to the existing handler too (sessionful wirings own them).
        const get = await route(new Request('http://localhost/mcp', { method: 'GET' }));
        expect(get.status).toBe(299);

        // Modern envelope traffic never reaches the legacy handler.
        const modernResponse = await route(postRequest(modernToolsCall('echo', { text: 'hi' })));
        expect(modernResponse.status).toBe(200);
        expect(existingLegacyHandler).toHaveBeenCalledTimes(2);
        expect(state.contexts.filter(ctx => ctx.era === 'modern')).toHaveLength(1);

        // A malformed modern claim is NOT legacy: it goes to the modern entry,
        // which answers the validation-ladder error (-32602), never the legacy handler.
        const malformed = await route(
            postRequest(modernToolsCall('echo', { text: 'x' }, { [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION }))
        );
        expect(malformed.status).toBe(400);
        expect(((await malformed.json()) as JSONRPCErrorBody).error.code).toBe(-32_602);
        expect(existingLegacyHandler).toHaveBeenCalledTimes(2);
    });

    it('isLegacyRequest agrees with the entry classification rung across the routing cells', async () => {
        const legacyShaped: Array<{ name: string; request: () => Request }> = [
            {
                name: 'claim-less request',
                request: () => postRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
            },
            {
                name: 'initialize handshake',
                request: () =>
                    postRequest({
                        jsonrpc: '2.0',
                        id: 'init-1',
                        method: 'initialize',
                        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'legacy', version: '1.0' }, capabilities: {} }
                    })
            },
            { name: 'claim-less notification', request: () => postRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }) },
            { name: 'GET session operation', request: () => new Request('http://localhost/mcp', { method: 'GET' }) },
            { name: 'DELETE session operation', request: () => new Request('http://localhost/mcp', { method: 'DELETE' }) },
            {
                name: 'all-legacy batch array',
                request: () => postRequest([{ jsonrpc: '2.0', method: 'notifications/initialized' }])
            },
            { name: 'posted JSON-RPC response', request: () => postRequest({ jsonrpc: '2.0', id: 9, result: { ok: true } }) },
            { name: 'unparseable body', request: () => postRequest('{not json') },
            {
                name: 'claim-less server/discover (no envelope, classified like any other claim-less request)',
                request: () => postRequest({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: {} })
            }
        ];
        const modernShaped: Array<{ name: string; request: () => Request }> = [
            { name: 'valid modern envelope', request: () => postRequest(modernToolsCall('echo', { text: 'x' })) },
            {
                name: 'enveloped server/discover probe',
                request: () => postRequest({ jsonrpc: '2.0', id: 5, method: 'server/discover', params: { _meta: ENVELOPE } })
            },
            {
                name: 'envelope claiming an unsupported revision (modern path answers -32022)',
                request: () =>
                    postRequest(modernToolsCall('echo', { text: 'x' }, { ...ENVELOPE, [PROTOCOL_VERSION_META_KEY]: '2030-01-01' }))
            },
            {
                name: 'malformed envelope behind a present claim (modern path answers -32602)',
                request: () => postRequest(modernToolsCall('echo', { text: 'x' }, { [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION }))
            },
            {
                name: 'modern header without a claim (modern path answers -32602)',
                request: () =>
                    postRequest(
                        { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
                        { 'mcp-protocol-version': MODERN_REVISION, 'mcp-method': 'tools/list' }
                    )
            },
            {
                name: 'header/body mismatch (modern path answers -32020)',
                request: () => postRequest(modernToolsCall('echo', { text: 'x' }), { 'mcp-protocol-version': '2025-11-25' })
            }
        ];

        for (const { name, request } of legacyShaped) {
            expect(await isLegacyRequest(request()), name).toBe(true);
        }
        for (const { name, request } of modernShaped) {
            expect(await isLegacyRequest(request()), name).toBe(false);
        }
    });

    it('leaves the request body readable and accepts a pre-parsed body without reading the stream', async () => {
        const original = { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} };

        // Body stays readable after the predicate ran (it classified a clone).
        const request = postRequest(original);
        expect(await isLegacyRequest(request)).toBe(true);
        expect(request.bodyUsed).toBe(false);
        expect(await request.text()).toBe(JSON.stringify(original));

        // With a pre-parsed body the request stream is never touched at all.
        const preParsed = postRequest(original);
        expect(await isLegacyRequest(preParsed, original)).toBe(true);
        expect(preParsed.bodyUsed).toBe(false);
        expect(await isLegacyRequest(postRequest(modernToolsCall('echo', { text: 'x' })), modernToolsCall('echo', { text: 'x' }))).toBe(
            false
        );
    });

    it("throws a TypeError at construction when a handler function is passed as the 'legacy' option", () => {
        const { factory } = testFactory();
        const myExistingLegacyHandler = async (): Promise<Response> => new Response(null, { status: 200 });
        const construct = () => createMcpHandler(factory, { legacy: myExistingLegacyHandler as unknown as 'stateless' });
        expect(construct).toThrow(TypeError);
        expect(construct).toThrow(/isLegacyRequest/);
    });
});

describe('createMcpHandler — responseMode', () => {
    it('defaults to the lazy upgrade: a handler emitting a related notification streams the exchange over SSE', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const response = await handler.fetch(postRequest(modernToolsCall('progress-then-echo', { text: 'streamed' })));
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const text = await response.text();
        expect(text).toContain('notifications/progress');
        expect(text).toContain('streamed');
    });

    it("responseMode: 'json' never streams and drops mid-call notifications", async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { responseMode: 'json' });

        const response = await handler.fetch(postRequest(modernToolsCall('progress-then-echo', { text: 'json only' })));
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/json');
        const text = await response.text();
        expect(text).not.toContain('notifications/progress');
        expect(text).toContain('json only');
    });

    it("routes the responseMode: 'json' warning to the configured logger", () => {
        const { factory } = testFactory();
        const warn = vi.fn();
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            createMcpHandler(factory, { responseMode: 'json', logger: { warn } });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("responseMode: 'json' drops mid-call notifications"));
            expect(consoleWarn).not.toHaveBeenCalled();
        } finally {
            consoleWarn.mockRestore();
        }
    });

    it('falls back to console for a null logger and ignores a logger that throws', () => {
        const { factory } = testFactory();
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            createMcpHandler(factory, { responseMode: 'json', logger: null as unknown as SdkLogger });
            expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining("responseMode: 'json' drops mid-call notifications"));

            const throwing: SdkLogger = {
                warn: () => {
                    throw new Error('log sink closed');
                }
            };
            expect(() => createMcpHandler(factory, { responseMode: 'json', logger: throwing })).not.toThrow();
        } finally {
            consoleWarn.mockRestore();
        }
    });

    it("responseMode: 'sse' streams even when the handler emits nothing before its result", async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory, { responseMode: 'sse' });

        const response = await handler.fetch(postRequest(modernToolsCall('echo', { text: 'eager stream' })));
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        expect(await response.text()).toContain('eager stream');
    });
});

describe('createMcpHandler — handler faces', () => {
    it('exposes a detach-safe fetch face', async () => {
        const { factory } = testFactory();
        const { fetch: detachedFetch } = createMcpHandler(factory);
        const response = await detachedFetch(postRequest(modernToolsCall('echo', { text: 'detached' })));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('detached');
    });

    // The Node `(req, res, parsedBody?)` adaptation moved to
    // `toNodeHandler(handler)` in `@modelcontextprotocol/node`; its conversion
    // semantics (stream read, pre-parsed body, req.auth pass-through, HTTP/2
    // pseudo-headers, write backpressure) are pinned at unit level there.
});

describe('createMcpHandler — close()', () => {
    it('aborts in-flight modern exchanges and refuses further requests', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);

        const pending = handler.fetch(postRequest(modernToolsCall('park', {})));
        // Give the exchange time to reach the parked handler before tearing down.
        await new Promise(resolve => setTimeout(resolve, 50));
        await handler.close();

        const response = await pending;
        expect(response.status).toBe(499);

        await expect(handler.fetch(postRequest(modernToolsCall('echo', { text: 'late' })))).rejects.toThrow(/closed/);
    });

    it('leaves the legacy fallback untouched by close() until the handler itself refuses requests', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);
        await handler.close();
        await expect(handler.fetch(postRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))).rejects.toThrow(/closed/);
    });

    it('closes the produced server and aborts with 499 when close() runs while factory() is pending', async () => {
        let releaseFactory!: () => void;
        let factoryStarted!: () => void;
        const factoryReady = new Promise<void>(resolve => {
            factoryStarted = resolve;
        });
        const toolCalls = vi.fn();
        const onClose = vi.fn();
        let closeCalls = 0;

        const handler = createMcpHandler(async () => {
            factoryStarted();
            await new Promise<void>(resolve => {
                releaseFactory = resolve;
            });
            const mcpServer = new McpServer({ name: 'close-race-factory', version: '1.0.0' });
            mcpServer.server.onclose = onClose;
            const realClose = mcpServer.close.bind(mcpServer);
            mcpServer.close = async () => {
                closeCalls += 1;
                return realClose();
            };
            mcpServer.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => {
                toolCalls();
                return { content: [{ type: 'text', text }] };
            });
            return mcpServer;
        });

        const pending = handler.fetch(postRequest(modernToolsCall('echo', { text: 'late' })));
        await factoryReady;

        const closing = handler.close();
        releaseFactory();
        await closing;

        const response = await pending;
        expect(response.status).toBe(499);
        expect(closeCalls).toBe(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(toolCalls).not.toHaveBeenCalled();
    });

    it('closes the produced server and aborts with 499 when close() runs while extensionsSettled() is pending', async () => {
        let releaseSetup!: () => void;
        let setupStarted!: () => void;
        const setupReady = new Promise<void>(resolve => {
            setupStarted = resolve;
        });
        const toolCalls = vi.fn();
        const onClose = vi.fn();
        let closeCalls = 0;

        const handler = createMcpHandler(() => {
            const mcpServer = new McpServer(
                { name: 'close-race-extensions', version: '1.0.0' },
                {
                    extensions: [
                        {
                            id: 'com.example/slow-setup',
                            setup: async () => {
                                setupStarted();
                                await new Promise<void>(resolve => {
                                    releaseSetup = resolve;
                                });
                            }
                        }
                    ]
                }
            );
            mcpServer.server.onclose = onClose;
            const realClose = mcpServer.close.bind(mcpServer);
            mcpServer.close = async () => {
                closeCalls += 1;
                return realClose();
            };
            mcpServer.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => {
                toolCalls();
                return { content: [{ type: 'text', text }] };
            });
            return mcpServer;
        });

        const pending = handler.fetch(postRequest(modernToolsCall('echo', { text: 'late' })));
        await setupReady;

        const closing = handler.close();
        releaseSetup();
        await closing;

        const response = await pending;
        expect(response.status).toBe(499);
        expect(closeCalls).toBe(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(toolCalls).not.toHaveBeenCalled();
    });

    it('closes the produced server and aborts with 499 when close() runs while findScopeChallenge() is pending', async () => {
        let releaseScopeCheck!: () => void;
        let scopeCheckStarted!: () => void;
        const scopeCheckReady = new Promise<void>(resolve => {
            scopeCheckStarted = resolve;
        });
        const toolCalls = vi.fn();
        const onClose = vi.fn();
        let closeCalls = 0;

        const handler = createMcpHandler(() => {
            const mcpServer = new McpServer({ name: 'close-race-scope', version: '1.0.0' });
            mcpServer.server.onclose = onClose;
            const realClose = mcpServer.close.bind(mcpServer);
            mcpServer.close = async () => {
                closeCalls += 1;
                return realClose();
            };
            mcpServer.registerTool(
                'echo',
                {
                    inputSchema: z.object({ text: z.string() }),
                    scopeChallenge: async () => {
                        scopeCheckStarted();
                        await new Promise<void>(resolve => {
                            releaseScopeCheck = resolve;
                        });
                        return undefined;
                    }
                },
                async ({ text }) => {
                    toolCalls();
                    return { content: [{ type: 'text', text }] };
                }
            );
            return mcpServer;
        });

        const pending = handler.fetch(postRequest(modernToolsCall('echo', { text: 'late' })));
        await scopeCheckReady;

        const closing = handler.close();
        releaseScopeCheck();
        await closing;

        const response = await pending;
        expect(response.status).toBe(499);
        expect(closeCalls).toBe(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(toolCalls).not.toHaveBeenCalled();
    });

    it('does not open a subscriptions/listen stream when close() runs while factory() is pending', async () => {
        let releaseFactory!: () => void;
        let factoryStarted!: () => void;
        const factoryReady = new Promise<void>(resolve => {
            factoryStarted = resolve;
        });
        const onClose = vi.fn();
        let closeCalls = 0;

        const handler = createMcpHandler(async () => {
            factoryStarted();
            await new Promise<void>(resolve => {
                releaseFactory = resolve;
            });
            const mcpServer = new McpServer({ name: 'close-race-listen', version: '1.0.0' });
            mcpServer.server.onclose = onClose;
            const realClose = mcpServer.close.bind(mcpServer);
            mcpServer.close = async () => {
                closeCalls += 1;
                return realClose();
            };
            return mcpServer;
        });

        const pending = handler.fetch(
            postRequest({
                jsonrpc: '2.0',
                id: 'sub-1',
                method: 'subscriptions/listen',
                params: { _meta: ENVELOPE, notifications: {} }
            })
        );
        await factoryReady;

        const closing = handler.close();
        releaseFactory();
        await closing;

        const response = await pending;
        expect(response.status).toBe(499);
        expect(closeCalls).toBe(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});

// Type-level pin: a zero-argument factory stays assignable to McpServerFactory unchanged.
const zeroArgFactory = () => new McpServer({ name: 'zero-arg', version: '1.0.0' });
void createMcpHandler(zeroArgFactory);

describe('createMcpHandler — keepAliveMs', () => {
    function gatedFactory(): { factory: () => McpServer; release: () => void } {
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const factory = (): McpServer => {
            const s = new McpServer({ name: 'ka', version: '1.0.0' });
            s.registerTool('gated', { inputSchema: z.object({}) }, async () => {
                await gate;
                return { content: [{ type: 'text', text: 'done' }] };
            });
            return s;
        };
        return { factory, release };
    }

    it('threads keepAliveMs into the modern per-request exchange stream', async () => {
        vi.useFakeTimers();
        try {
            const { factory, release } = gatedFactory();
            const handler = createMcpHandler(factory, { responseMode: 'sse', keepAliveMs: 1_000 });
            const responsePromise = handler.fetch(postRequest(modernToolsCall('gated', {})));
            await vi.advanceTimersByTimeAsync(1_000);
            release();
            const response = await responsePromise;
            expect(response.headers.get('content-type')).toContain('text/event-stream');
            const text = await response.text();
            expect(text).toContain(': keepalive');
        } finally {
            vi.useRealTimers();
        }
    });

    it('threads keepAliveMs into the legacy stateless fallback per-request transport', async () => {
        vi.useFakeTimers();
        try {
            const { factory, release } = gatedFactory();
            const handler = createMcpHandler(factory, { keepAliveMs: 1_000 });
            const responsePromise = handler.fetch(
                postRequest({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'gated', arguments: {} } })
            );
            await vi.advanceTimersByTimeAsync(1_000);
            release();
            const response = await responsePromise;
            expect(response.headers.get('content-type')).toContain('text/event-stream');
            const text = await response.text();
            expect(text).toContain(': keepalive');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('createMcpHandler — a factory that returns the same instance for every request', () => {
    /** One instance whose `report` tool holds the call named `first` until released, then notifies and answers with its own text. */
    function heldInstance(): { instance: McpServer; started: Promise<void>; release: () => void } {
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        const instance = new McpServer({ name: 'entry-test-server', version: '1.0.0' });
        instance.registerTool('report', { inputSchema: z.object({ text: z.string() }) }, async ({ text }, ctx) => {
            if (text === 'first') {
                markStarted();
                await gate;
            }
            await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: 'tok', progress: 1, message: text } });
            return { content: [{ type: 'text', text: `result for ${text}` }] };
        });
        return { instance, started, release };
    }

    const modernCall = (text: string, clientName = 'entry-test-client'): Request =>
        postRequest(
            modernToolsCall(
                'report',
                { text },
                { ...ENVELOPE, [CLIENT_INFO_META_KEY]: { name: clientName, version: '1.0.0' }, progressToken: 'tok' }
            )
        );
    const legacyCall = (text: string): Request =>
        postRequest({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'report', arguments: { text }, _meta: { progressToken: 'tok' } }
        });
    const legs = [
        { leg: 'modern', call: modernCall, reported: 'still serving another request' },
        { leg: 'legacy', call: legacyCall, reported: 'already connected to a transport' }
    ];

    it.each(legs)('answers 500 to an overlapping request and completes the one in progress ($leg)', async ({ call, reported }) => {
        const { instance, started, release } = heldInstance();
        const onerror = vi.fn();
        const handler = createMcpHandler(() => instance, { onerror });

        const inProgress = handler.fetch(call('first'));
        await started;

        const overlapping = await handler.fetch(call('second'));
        expect(overlapping.status).toBe(500);
        expect(((await overlapping.json()) as JSONRPCErrorBody).error).toEqual({ code: -32_603, message: 'Internal server error' });
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(reported) }));

        release();
        const response = await inProgress;
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain('"message":"first"');
        expect(text).toContain('result for first');
        expect(text).not.toContain('second');
    });

    it.each(legs)('serves one of two requests that reach an async factory together ($leg)', async ({ call }) => {
        const { instance } = heldInstance();
        let ready: Promise<void> | undefined;
        const handler = createMcpHandler(async () => {
            ready ??= new Promise(resolve => setTimeout(resolve, 10));
            await ready;
            return instance;
        });

        const responses = await Promise.all([handler.fetch(call('one')), handler.fetch(call('two'))]);
        expect(responses.filter(response => response.status === 200)).toHaveLength(1);
        expect(responses.filter(response => response.status === 500)).toHaveLength(1);

        const [own, other] = responses[0]!.status === 200 ? ['one', 'two'] : ['two', 'one'];
        const text = await responses.find(response => response.status === 200)!.text();
        expect(text).toContain(`result for ${own}`);
        expect(text).not.toContain(other);
    });

    it('keeps the client identity of the request in progress when an overlapping request is answered 500', async () => {
        const { instance, started, release } = heldInstance();
        const handler = createMcpHandler(() => instance);

        const inProgress = handler.fetch(modernCall('first', 'client-of-first'));
        await started;
        const overlapping = await handler.fetch(modernCall('second', 'client-of-second'));
        expect(overlapping.status).toBe(500);
        expect(instance.server.getClientVersion()?.name).toBe('client-of-first');

        release();
        expect((await inProgress).status).toBe(200);
    });

    it('answers 500 to an overlapping subscriptions/listen and completes the request in progress', async () => {
        const { instance, started, release } = heldInstance();
        const handler = createMcpHandler(() => instance);

        const inProgress = handler.fetch(modernCall('first'));
        await started;
        const listen = { jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params: { _meta: ENVELOPE, notifications: {} } };
        expect((await handler.fetch(postRequest(listen))).status).toBe(500);

        release();
        const response = await inProgress;
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('result for first');
    });

    it.each(legs)('serves requests that arrive one after the other ($leg)', async ({ call }) => {
        const { instance } = heldInstance();
        const onerror = vi.fn();
        const handler = createMcpHandler(() => instance, { onerror });

        for (const text of ['one', 'two', 'three']) {
            const response = await handler.fetch(call(text));
            expect(response.status).toBe(200);
            expect(await response.text()).toContain(`result for ${text}`);
        }
        expect(onerror).not.toHaveBeenCalled();
    });
});
