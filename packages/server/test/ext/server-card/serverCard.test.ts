import { expect, test } from 'vitest';

import type { ServerCardOptions } from '../../../src/ext/server-card/index';
import { createServerCardHandler } from '../../../src/ext/server-card/index';
import { McpServer, Server } from '../../../src/index';

const $schema = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const url = 'https://example.com/mcp';
const info = { name: 'com.example/weather', version: '1.0.0', description: 'Forecasts', title: 'Weather' };
const create = (options?: Partial<ServerCardOptions>) => createServerCardHandler(new McpServer(info), { url, ...options });
const request = (path = '/mcp/server-card', init?: RequestInit) => new Request(new URL(path, url), init);

test.each([
    [url, 'https://example.com/mcp/server-card', new McpServer(info)],
    ['https://example.com/', 'https://example.com/server-card', new Server(info)]
])('the catalog leads to the card for %s', async (url, cardUrl, server) => {
    const handler = createServerCardHandler(server, { url });
    const catalog = await handler(request('/.well-known/ai-catalog.json'))!;
    const entry = { identifier: 'urn:air:example.com:mcp:weather', type: 'application/mcp-server-card+json', url: cardUrl };
    expect(catalog.headers.get('content-type')).toBe('application/ai-catalog+json');
    expect(await catalog.json()).toEqual({ specVersion: '1.0', entries: [entry] });

    const card = await handler(request(cardUrl))!;
    expect(card.headers.get('content-type')).toBe(entry.type);
    expect(await card.json()).toEqual({ $schema, ...info, remotes: [{ type: 'streamable-http', url }] });
    expect(handler(request(url))).toBeUndefined();
});

test('options add and override card fields', async () => {
    const fields: Partial<ServerCardOptions> = {
        description: 'Hourly forecasts',
        repository: { source: 'github', url: 'https://github.com/example/weather' },
        remotes: [{ type: 'sse', url: '{base}/sse', variables: { base: {} }, extensionsInfo: { 'com.example/keys': {} } }]
    };
    const card = await create({ ...fields, title: undefined })(request())!;
    expect(await card.json()).toEqual({ $schema, ...info, ...fields });
});

test.each(Object.entries({ GET: 200, HEAD: 200, OPTIONS: 204, POST: 405 }))('%s gets %i with CORS headers', async (method, status) => {
    const response = await create()(request(undefined, { method }))!;
    expect([response.status, response.body !== null]).toEqual([status, method === 'GET']);
    expect(Object.fromEntries(response.headers)).toMatchObject({
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET',
        'access-control-allow-headers': 'Content-Type, If-None-Match',
        'access-control-expose-headers': 'ETag'
    });
});

test('is cacheable, and answers 304 until the card changes', async () => {
    const { headers } = await create()(request())!;
    expect(headers.get('cache-control')).toBe('public, max-age=3600');
    const again = request(undefined, { headers: { 'If-None-Match': `"other", W/${headers.get('etag')}` } });
    expect(await create()(again)).toHaveProperty('status', 304);
    expect(await create({ version: '1.0.1' })(again)).toHaveProperty('status', 200);
});

test.each<Partial<ServerCardOptions>>([
    { name: 'weather' },
    { version: '^1.2.3' },
    { description: '' },
    { icons: [{ src: '/icon.png' }] },
    { url: 'https://user:secret@example.com/mcp' }
])('throws on creation for %j', options => {
    expect(() => create(options)).toThrow(Object.keys(options)[0]);
});
