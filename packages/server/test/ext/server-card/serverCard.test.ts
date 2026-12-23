import { describe, expect, test } from 'vitest';

import type { AICatalogEntry, ServerCardOptions } from '../../../src/ext/server-card/index';
import { aiCatalogResponse, serverCardResponse } from '../../../src/ext/server-card/index';
import { McpServer, Server } from '../../../src/index';

const $schema = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const url = 'https://example.com/mcp';
const secret = 'https://user:secret@example.com/mcp';
const request = new Request(url);
const info = { name: 'com.example/weather', version: '1.0.0', description: 'Forecasts', title: 'Weather' };
const entry = { identifier: 'urn:air:example.com:mcp:weather', url: `${url}/server-card` };
const card = (options: Partial<ServerCardOptions>) => serverCardResponse(new McpServer(info), { request, url, ...options });

test.each([new McpServer(info), new Server(info), info])('the card copies the server info (%#)', async server => {
    const response = await serverCardResponse(server, { url });
    expect(await response.json()).toEqual({ $schema, ...info, remotes: [{ type: 'streamable-http', url }] });
});

test('options add and override card fields', async () => {
    const fields: Partial<ServerCardOptions> = {
        description: 'Hourly forecasts',
        repository: { source: 'github', url: 'https://github.com/example/weather' },
        remotes: [{ type: 'sse', url: '{base}/sse', variables: { base: {} }, extensionsInfo: { 'com.example/keys': {} } }]
    };
    const response = await card({ ...fields, title: undefined });
    expect(await response.json()).toEqual({ $schema, ...info, ...fields });
});

test.each<Partial<ServerCardOptions>>([
    { name: 'weather' },
    { version: '^1.2.3' },
    { description: '' },
    { icons: [{ src: '/icon.png' }] },
    { url: secret },
    { remotes: [{ type: 'sse', url: secret }] }
])('the card rejects %j', async options => {
    await expect(card(options)).rejects.toThrow(Object.keys(options)[0]);
});

test('the catalog lists linked and inline entries', async () => {
    const inline = { identifier: 'urn:air:example.com:data:cities', type: 'application/json', data: {}, tags: ['geo'] };
    const fields = { host: { displayName: 'Example' }, extensions: { 'com.example.region': 'eu' } };
    const response = await aiCatalogResponse([entry, inline], fields);
    expect(await response.json()).toEqual({
        specVersion: '1.0',
        ...fields,
        entries: [{ ...entry, type: 'application/mcp-server-card+json' }, inline]
    });
});

test.each<Partial<AICatalogEntry>>([{ url: undefined }, { data: {} }, { url: secret }])('the catalog rejects %o', async fields => {
    await expect(aiCatalogResponse([{ ...entry, ...fields }], { request })).rejects.toThrow('url');
});

test('rejects a Request as options, and a Response as inline data', async () => {
    await expect(serverCardResponse(info, request)).rejects.toThrow('as an option');
    await expect(aiCatalogResponse([{ identifier: entry.identifier, data: await card({}) }])).rejects.toThrow('JSON');
});

describe.each([
    ['application/mcp-server-card+json', (request: Request, version?: string) => card({ request, version })],
    ['application/ai-catalog+json', (request: Request, version?: string) => aiCatalogResponse([{ ...entry, version }], { request })]
])('%s', (type, respond) => {
    test.each(Object.entries({ GET: 200, HEAD: 200, OPTIONS: 204, POST: 405 }))('%s gets %i with CORS headers', async (method, status) => {
        const response = await respond(new Request(url, { method }));
        expect([response.status, response.body !== null]).toEqual([status, method === 'GET']);
        expect(Object.fromEntries(response.headers)).toMatchObject({
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET',
            'access-control-allow-headers': 'Content-Type, If-None-Match',
            'access-control-expose-headers': 'ETag'
        });
    });

    test('is cacheable, and answers 304 until it changes', async () => {
        const { headers } = await respond(request);
        expect([headers.get('content-type'), headers.get('cache-control')]).toEqual([type, 'public, max-age=3600']);
        const again = new Request(url, { headers: { 'If-None-Match': `"other", W/${headers.get('etag')}` } });
        expect(await respond(again)).toHaveProperty('status', 304);
        expect(await respond(again, '1.0.1')).toHaveProperty('status', 200);
    });
});
