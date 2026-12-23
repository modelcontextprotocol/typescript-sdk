import { describe, expect, test, vi } from 'vitest';

import { ServerCardExtension } from '../../../src/ext/server-card/index';
import type { McpServerFactory, ServerExtension } from '../../../src/index';
import { createMcpHandler, McpServer } from '../../../src/index';

const url = 'https://example.com/mcp';
const info = { name: 'com.example/weather', version: '1.0.0', description: 'Forecasts', title: 'Weather' };
const server = (fields = {}, at = url) => new McpServer({ ...info, ...fields }, { extensions: [new ServerCardExtension({ url: at })] });
const send = (path: string, init?: RequestInit, factory: McpServerFactory = () => server()) =>
    createMcpHandler(factory).fetch(new Request(new URL(path, url), init));

describe('ServerCardExtension', () => {
    test.each([
        [url, '/mcp/server-card'],
        ['https://example.com/', '/server-card']
    ])('the catalog leads to the card for %s', async (at, path) => {
        const catalog = await send('/.well-known/ai-catalog.json', {}, () => server({}, at));
        expect(catalog.headers.get('content-type')).toBe('application/ai-catalog+json');
        const entry = { identifier: 'urn:air:example.com:mcp:weather', type: 'application/mcp-server-card+json' };
        expect(await catalog.json()).toEqual({ specVersion: '1.0', entries: [{ ...entry, url: `https://example.com${path}` }] });

        const card = await send(path, {}, () => server({}, at));
        const $schema = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
        expect(await card.json()).toEqual({ $schema, ...info, remotes: [{ type: 'streamable-http', url: at }] });
    });

    test.each(['GET', 'HEAD', 'OPTIONS'])('%s carries the headers the spec asks for', async method => {
        const response = await send('/mcp/server-card', { method });
        expect([response.ok, response.body !== null]).toEqual([true, method === 'GET']);
        expect(Object.fromEntries(response.headers)).toMatchObject({
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET',
            'access-control-allow-headers': 'Content-Type, If-None-Match',
            'access-control-expose-headers': 'ETag',
            'cache-control': 'public, max-age=3600',
            'content-type': 'application/mcp-server-card+json'
        });
    });

    test('answers 304 until the card changes', async () => {
        const first = await send('/mcp/server-card');
        const headers = { 'If-None-Match': `"other", W/${first.headers.get('etag')}` };
        expect(await send('/mcp/server-card', { headers })).toHaveProperty('status', 304);
        expect(await send('/mcp/server-card', { headers }, () => server({ version: '1.0.1' }))).toHaveProperty('status', 200);
    });

    test('refuses what a card cannot hold', () => {
        expect(() => server({ name: 'weather' })).toThrow('server name');
        expect(() => server({ description: undefined })).toThrow('description');
        expect(() => server({ title: 'a'.repeat(101) })).toThrow('title');
        expect(() => server({}, 'https://user:secret@example.com/mcp')).toThrow('password');
        expect(() => server({ icons: [{ src: '/icon.png' }] })).toThrow('absolute');
    });
});

describe('createMcpHandler', () => {
    test('builds an anonymous server for the card, waits for its setups and releases it', async () => {
        const slow: ServerExtension = { id: 'com.example/slow', setup: () => new Promise(resolve => setTimeout(resolve)) };
        const onclose = vi.fn();
        const handler = createMcpHandler(({ authInfo }) => {
            const mcp = new McpServer(
                { ...info, title: authInfo?.clientId ?? 'anonymous' },
                { extensions: [slow, new ServerCardExtension({ url })] }
            );
            mcp.server.onclose = onclose;
            return mcp;
        });
        const response = await handler.fetch(new Request(`${url}/server-card`), {
            authInfo: { token: 't', clientId: 'alice', scopes: [] }
        });
        expect(await response.json()).toHaveProperty('title', 'anonymous');
        expect(onclose).toHaveBeenCalledOnce();
    });

    test('a server without the extension has no card', async () => {
        expect(await send('/mcp/server-card', {}, () => new McpServer(info))).toHaveProperty('status', 405);
    });

    test.each([
        ['GET', '/favicon.ico'],
        ['OPTIONS', '/mcp'],
        ['DELETE', '/mcp/server-card']
    ])('%s %s builds no server', async (method, path) => {
        const factory = vi.fn(() => server());
        expect(await send(path, { method }, factory)).toHaveProperty('status', 405);
        expect(factory).not.toHaveBeenCalled();
    });
});
