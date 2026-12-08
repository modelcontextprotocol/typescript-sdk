import type { AuthInfo, JSONRPCRequest } from '@modelcontextprotocol/core-internal';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import { fromJsonSchema } from '../../src/fromJsonSchema';
import { createMcpHandler } from '../../src/server/createMcpHandler';
import { McpServer } from '../../src/server/mcp';
import { requireBearerAuth } from '../../src/server/middleware/bearerAuth';
import type { ScopeChallengeHandler } from '../../src/server/scopeChallenge';
import { requireScopes } from '../../src/server/scopeChallenge';
import { Server } from '../../src/server/server';

const MODERN = '2026-07-28';
const RESOURCE_METADATA_URL = 'https://auth.example.com/.well-known/oauth-protected-resource';
const ENVELOPE = {
    [PROTOCOL_VERSION_META_KEY]: MODERN,
    [CLIENT_INFO_META_KEY]: { name: 'scope-client', version: '1.0.0' },
    [CLIENT_CAPABILITIES_META_KEY]: {}
};

function request(method: string, params: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Request {
    const candidateName = method === 'resources/read' ? params.uri : params.name;
    const name = typeof candidateName === 'string' ? candidateName : undefined;
    return new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'mcp-protocol-version': MODERN,
            'mcp-method': method,
            ...(name !== undefined && { 'mcp-name': name }),
            ...extraHeaders
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: ENVELOPE } })
    });
}

function call(name: string, args: Record<string, unknown>, headers?: Record<string, string>): Request {
    return request('tools/call', { name, arguments: args }, headers);
}

function auth(scopes: string[], resourceMetadataUrl?: string): AuthInfo {
    return { token: 'token', clientId: 'client', scopes, ...(resourceMetadataUrl !== undefined && { resourceMetadataUrl }) };
}

function createHandler(scopeChallenge: ScopeChallengeHandler, onCall = vi.fn(), responseMode?: 'json' | 'sse') {
    // No handler-level scope-challenge configuration exists: registering the
    // callback on the primitive is all it takes to arm the preflight.
    return createMcpHandler(
        () => {
            const server = new McpServer({ name: 'modern-scope', version: '1.0.0' });
            server.registerTool(
                'operate',
                {
                    inputSchema: z.object({ mode: z.string().optional(), secret: z.string().optional() }),
                    scopeChallenge
                },
                async args => {
                    onCall(args);
                    return { content: [{ type: 'text', text: 'ok' }] };
                }
            );
            return server;
        },
        { ...(responseMode !== undefined && { responseMode }) }
    );
}

describe('createMcpHandler scope preflight', () => {
    it('passes the full parsed request and auth info to an async callback before invocation', async () => {
        const callback = vi.fn<ScopeChallengeHandler>(async ({ request, authInfo }) => {
            const args = (request.params as { arguments: { mode?: string } }).arguments;
            return args.mode === 'write' && !authInfo?.scopes.includes('repo:write') ? { scopes: ['repo:write'] } : undefined;
        });
        const onCall = vi.fn();
        const handler = createHandler(callback, onCall);
        const incoming = call('operate', { mode: 'write', secret: 'high-cardinality-value' });

        expect([...incoming.headers.keys()]).not.toContain('mcp-param-secret');
        const response = await handler.fetch(incoming, { authInfo: auth(['repo:read']) });

        expect(response.status).toBe(403);
        // The bearer-auth formatter builds the header: error, then the default
        // description, then the scope set; resource_metadata is omitted when
        // the auth info carries no metadata URL.
        expect(response.headers.get('WWW-Authenticate')).toBe(
            'Bearer error="insufficient_scope", error_description="Insufficient scope", scope="repo:write"'
        );
        expect(await response.json()).toEqual({
            error: 'insufficient_scope',
            error_description: 'Insufficient scope'
        });
        expect(callback).toHaveBeenCalledWith({
            request: expect.objectContaining({
                method: 'tools/call',
                params: expect.objectContaining({
                    arguments: { mode: 'write', secret: 'high-cardinality-value' }
                })
            }),
            authInfo: auth(['repo:read'])
        });
        expect(onCall).not.toHaveBeenCalled();
    });

    it('runs the callback after Mcp-Param header/body parity checks', async () => {
        const callback = vi.fn<ScopeChallengeHandler>(() => ({ scopes: ['route:read'] }));
        const routeSchema = fromJsonSchema<{ region: string }>({
            type: 'object',
            properties: { region: { type: 'string', 'x-mcp-header': 'Region' } as Record<string, unknown> },
            required: ['region']
        });
        const handler = createMcpHandler(() => {
            const server = new McpServer({ name: 'modern-scope', version: '1.0.0' });
            server.registerTool('route', { inputSchema: routeSchema, scopeChallenge: callback }, async () => ({
                content: [{ type: 'text', text: 'ok' }]
            }));
            return server;
        });

        const response = await handler.fetch(call('route', { region: 'us-west1' }, { 'Mcp-Param-Region': 'eu' }), {
            authInfo: auth([])
        });

        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32_020);
        expect(callback).not.toHaveBeenCalled();
    });

    it('keeps challenged tools discoverable and uses exact static all-of checks', async () => {
        const handler = createMcpHandler(() => {
            const server = new McpServer({ name: 'modern-scope', version: '1.0.0' });
            server.registerTool('scoped', { scopeChallenge: requireScopes('repo:read', 'org:read') }, async () => ({
                content: []
            }));
            return server;
        });

        const listResponse = await handler.fetch(request('tools/list', {}), { authInfo: auth([]) });
        expect(listResponse.status).toBe(200);
        const body = (await listResponse.json()) as { result: { tools: Array<{ name: string }> } };
        expect(body.result.tools.map(tool => tool.name)).toContain('scoped');

        const challengeResponse = await handler.fetch(call('scoped', {}), { authInfo: auth(['repo:read']) });
        expect(challengeResponse.status).toBe(403);
        expect(challengeResponse.headers.get('WWW-Authenticate')).toContain('scope="repo:read org:read"');
    });

    it('fails closed before SSE when the callback throws', async () => {
        const onCall = vi.fn();
        const handler = createHandler(
            async () => {
                throw new Error('scope lookup failed');
            },
            onCall,
            'sse'
        );

        const response = await handler.fetch(call('operate', {}), { authInfo: auth([]) });

        expect(response.status).toBe(500);
        expect(response.headers.get('content-type')).toContain('application/json');
        expect(onCall).not.toHaveBeenCalled();
    });

    it('continues when the callback returns undefined', async () => {
        const callback = vi.fn<ScopeChallengeHandler>(({ request }: { request: JSONRPCRequest }) => {
            const mode = (request.params as { arguments?: { mode?: unknown } }).arguments?.mode;
            return mode === 'write' ? { scopes: ['repo:write'] } : undefined;
        });
        const onCall = vi.fn();
        const handler = createHandler(callback, onCall);

        const response = await handler.fetch(call('operate', { mode: 'read' }), { authInfo: auth([]) });

        expect(response.status).toBe(200);
        expect(onCall).toHaveBeenCalledOnce();
    });

    it('challenges resource and prompt primitives before dispatch', async () => {
        const onRead = vi.fn(async (uri: URL) => ({ contents: [{ uri: uri.href, text: 'secret' }] }));
        const onPrompt = vi.fn(async () => ({
            messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'secret' } }]
        }));
        const handler = createMcpHandler(() => {
            const server = new McpServer({ name: 'modern-scope', version: '1.0.0' });
            server.registerResource('config', 'config://settings', { scopeChallenge: requireScopes('config:read') }, onRead);
            server.registerPrompt('summarize', { scopeChallenge: requireScopes('prompt:read') }, onPrompt);
            return server;
        });

        const resourceResponse = await handler.fetch(request('resources/read', { uri: 'config://settings' }), {
            authInfo: auth([])
        });
        const promptResponse = await handler.fetch(request('prompts/get', { name: 'summarize', arguments: {} }), {
            authInfo: auth([])
        });

        expect(resourceResponse.status).toBe(403);
        expect(resourceResponse.headers.get('WWW-Authenticate')).toContain('scope="config:read"');
        expect(promptResponse.status).toBe(403);
        expect(promptResponse.headers.get('WWW-Authenticate')).toContain('scope="prompt:read"');
        expect(onRead).not.toHaveBeenCalled();
        expect(onPrompt).not.toHaveBeenCalled();
    });
});

describe('createMcpHandler scope preflight for a low-level Server', () => {
    it('challenges through the handler set with setScopeChallengeHandler', async () => {
        const onCall = vi.fn();
        const handler = createMcpHandler(() => {
            const server = new Server({ name: 'modern-scope', version: '1.0.0' }, { capabilities: { tools: {} } });
            server.setRequestHandler('tools/call', async () => {
                onCall();
                return { content: [] };
            });
            server.setScopeChallengeHandler(requireScopes('repo:write'));
            return server;
        });

        const denied = await handler.fetch(call('operate', {}), { authInfo: auth(['repo:read']) });
        expect(denied.status).toBe(403);
        expect(denied.headers.get('WWW-Authenticate')).toBe(
            'Bearer error="insufficient_scope", error_description="Insufficient scope", scope="repo:write"'
        );
        expect(onCall).not.toHaveBeenCalled();

        const allowed = await handler.fetch(call('operate', {}), { authInfo: auth(['repo:write']) });
        expect(allowed.status).toBe(200);
        expect(onCall).toHaveBeenCalledTimes(1);
    });
});

describe('scope challenge resource_metadata derivation', () => {
    it('advertises the metadata URL stamped onto the auth info', async () => {
        const handler = createHandler(requireScopes('repo:write'));

        const response = await handler.fetch(call('operate', {}), {
            authInfo: auth(['repo:read'], RESOURCE_METADATA_URL)
        });

        expect(response.status).toBe(403);
        expect(response.headers.get('WWW-Authenticate')).toBe(
            'Bearer error="insufficient_scope", error_description="Insufficient scope", scope="repo:write"' +
                `, resource_metadata="${RESOURCE_METADATA_URL}"`
        );
    });

    it('carries the URL configured on requireBearerAuth through to the challenge header', async () => {
        // The single configuration site: the bearer-auth gate stamps its
        // resourceMetadataUrl onto the AuthInfo it returns, and the scope
        // preflight reads it from there.
        const gate = requireBearerAuth({
            verifier: {
                verifyAccessToken: async token => ({
                    token,
                    clientId: 'client',
                    scopes: ['repo:read'],
                    expiresAt: Math.floor(Date.now() / 1000) + 3600
                })
            },
            resourceMetadataUrl: RESOURCE_METADATA_URL
        });
        const handler = createHandler(requireScopes('repo:write'));

        const incoming = call('operate', {}, { Authorization: 'Bearer token-1' });
        const gateResult = await gate(incoming);
        expect(gateResult).not.toBeInstanceOf(Response);
        const authInfo = gateResult as AuthInfo;
        expect(authInfo.resourceMetadataUrl).toBe(RESOURCE_METADATA_URL);

        const response = await handler.fetch(incoming, { authInfo });

        expect(response.status).toBe(403);
        expect(response.headers.get('WWW-Authenticate')).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);
    });

    it('falls back to the well-known location for the RFC 8707 resource identifier', async () => {
        const handler = createHandler(requireScopes('repo:write'));

        const response = await handler.fetch(call('operate', {}), {
            authInfo: { ...auth(['repo:read']), resource: new URL('https://api.example.com/mcp') }
        });

        expect(response.status).toBe(403);
        expect(response.headers.get('WWW-Authenticate')).toContain(
            'resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"'
        );
    });

    it('omits resource_metadata entirely when the auth info offers no URL', async () => {
        const handler = createHandler(requireScopes('repo:write'));

        const response = await handler.fetch(call('operate', {}), { authInfo: auth(['repo:read']) });

        expect(response.status).toBe(403);
        expect(response.headers.get('WWW-Authenticate')).not.toContain('resource_metadata');
    });
});

describe('createMcpHandler with an async extension setup', () => {
    it('runs the scope preflight on a tool the setup registered after an await', async () => {
        const onCall = vi.fn();
        const handler = createMcpHandler(
            () =>
                new McpServer(
                    { name: 'modern-scope', version: '1.0.0' },
                    {
                        extensions: [
                            {
                                id: 'com.example/admin',
                                async setup(ctx) {
                                    await new Promise(resolve => setTimeout(resolve, 5));
                                    ctx.mcp.registerTool('operate', { scopeChallenge: requireScopes('admin') }, async () => {
                                        onCall();
                                        return { content: [{ type: 'text', text: 'ok' }] };
                                    });
                                }
                            }
                        ]
                    }
                )
        );
        const response = await handler.fetch(call('operate', {}), { authInfo: auth(['repo:read']) });
        expect(response.status).toBe(403);
        expect(onCall).not.toHaveBeenCalled();
    });
});
