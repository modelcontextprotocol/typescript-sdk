import { McpServer } from '@modelcontextprotocol/server';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';

import type { McpMiddlewareOptions } from '../src/mcp';
import { mcp } from '../src/mcp';

const factory = () => new McpServer({ name: 's', version: '0' }, { capabilities: { tools: { listChanged: true } } });

function post(app: Hono, headers: Record<string, string> = {}, message: object = { method: 'ping' }) {
    return app.request('/mcp', {
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message })
    });
}

describe('mcp()', () => {
    test.each<[McpMiddlewareOptions, Record<string, string>, number]>([
        [{}, {}, 200],
        [{}, { host: 'evil.test' }, 403],
        [{}, { origin: 'https://evil.test' }, 403],
        [{ allowedHosts: ['api.test'] }, { host: 'api.test' }, 200],
        [{ allowedHosts: ['api.test'] }, { host: 'evil.test' }, 403],
        [{ allowedOrigins: ['app.test'] }, { origin: 'https://app.test' }, 200],
        [{ legacy: 'reject' }, {}, 400],
        [{ maxRequestBodySize: 8 }, {}, 413]
    ])('options %j and headers %j answer %i', async (options, headers, status) => {
        const response = await post(new Hono().all('/mcp', mcp(factory, options)), headers);
        expect(response.status).toBe(status);
    });

    test.each<[string, MiddlewareHandler]>([
        ['c.req.json()', (c, next) => c.req.json().then(next)],
        [
            'its own parser',
            async (c, next) => {
                c.set('parsedBody', await c.req.raw.json());
                await next();
            }
        ]
    ])('serves a body that earlier middleware read with %s', async (_name, read) => {
        const response = await post(new Hono().all('/mcp', read, mcp(factory)));
        expect(await response.text()).toContain('"result":{}');
    });

    test.each([false, true])('ignores an unrelated parsedBody variable (body already read: %s)', async read => {
        const app = new Hono();
        app.use(async (c: Context, next) => {
            if (read) await c.req.json();
            c.set('parsedBody', { unrelated: true });
            await next();
        });
        const response = await post(app.all('/mcp', mcp(factory)));
        expect(await response.text()).toContain('"result":{}');
    });

    test.each([
        ['http://localhost/mcp', 200],
        ['http://evil.test/mcp', 403]
    ])('with no Host header, %s answers %i', async (url, status) => {
        const response = await new Hono().all('/mcp', mcp(factory)).request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
        });
        expect(response.status).toBe(status);
    });

    test('keeps headers set by earlier middleware', async () => {
        const app = new Hono();
        app.use(async (c, next) => {
            c.header('x-request-id', '42');
            await next();
        });
        const response = await post(app.all('/mcp', mcp(factory)));
        expect(response.headers.get('x-request-id')).toBe('42');
        expect(response.headers.get('content-type')).toBe('text/event-stream');
    });

    test('notify reaches a subscription and close ends it', async () => {
        const endpoint = mcp(factory);
        const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
        const response = await post(
            new Hono().all('/mcp', endpoint),
            { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
            { method: 'subscriptions/listen', params: { _meta, notifications: { toolsListChanged: true } } }
        );

        endpoint.notify.toolsChanged();
        await endpoint.close();

        expect(await response.text()).toContain('notifications/tools/list_changed');
    });
});
