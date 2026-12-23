import { describe, expect, test } from 'vitest';

import type { AiCatalogEntry, ServerCardOptions } from '../../../src/ext/server-card/index';
import { createAiCatalogHandler, createServerCardHandler } from '../../../src/ext/server-card/index';
import { McpServer, Server } from '../../../src/index';

const $schema = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const url = 'https://example.com/mcp';
const secret = 'https://user:secret@example.com/mcp';
const request = new Request(url);
const info = { name: 'com.example/weather', version: '1.0.0', description: 'Forecasts', title: 'Weather' };
const entry = { identifier: 'urn:air:example.com:mcp:weather', url: `${url}/server-card` };
const card = (options: Partial<ServerCardOptions>) => createServerCardHandler(new McpServer(info), { url, ...options });

test.each([new McpServer(info), new Server(info), info])('the card copies the server info (%#)', async server => {
    const response = await createServerCardHandler(server, { url }).fetch(request);
    expect(await response.json()).toEqual({ $schema, ...info, remotes: [{ type: 'streamable-http', url }] });
});

test.each([
    [undefined, 'http://example.com', url],
    [undefined, 'http://localhost:3000', 'http://localhost:3000/mcp'],
    ['/weather', 'https://example.com', 'https://example.com/weather'],
    [url, 'http://10.0.0.5:3000', url]
])('url %s requested at %s is published as %s', async (url, origin, expected) => {
    const request = new Request(origin, { headers: { 'X-Forwarded-Host': 'other.example' } });
    const response = await card({ url }).fetch(request);
    const catalog = await createAiCatalogHandler([card({ url })]).fetch(request);
    expect(await response.json()).toMatchObject({ remotes: [{ url: expected }] });
    expect(await catalog.json()).toMatchObject({ entries: [{ identifier: entry.identifier, url: `${expected}/server-card` }] });
});

test.each([{ name: 'com.example/docs' }, { url: '/docs' }])('the catalog rejects two cards that differ only by %j', options => {
    expect(() => createAiCatalogHandler([card({}), card(options)])).toThrow('its own');
});

test('the default URL follows the Host header', async () => {
    const response = await createServerCardHandler(info).fetch(new Request('http://localhost:3000', { headers: { Host: 'example.com' } }));
    expect(await response.json()).toMatchObject({ remotes: [{ url }] });
});

test('without url, the catalog link follows remotes', () => {
    expect(createServerCardHandler(info, { remotes: [{ type: 'streamable-http', url }] }).entry).toEqual(entry);
});

test('options add and override card fields', async () => {
    const fields: Partial<ServerCardOptions> = {
        description: 'Hourly forecasts',
        repository: { source: 'github', url: 'https://github.com/example/weather' },
        remotes: [{ type: 'sse', url: '{base}/sse', variables: { base: {} }, extensionsInfo: { 'com.example/keys': {} } }]
    };
    const response = await card({ ...fields, title: undefined }).fetch(request);
    expect(await response.json()).toEqual({ $schema, ...info, ...fields });
});

test.each<Partial<ServerCardOptions>>([
    { name: 'weather' },
    { version: '^1.2.3' },
    { description: '' },
    { icons: [{ src: '/icon.png' }] },
    { url: secret },
    { remotes: [{ type: 'sse', url: secret }] }
])('the card rejects %j', options => {
    expect(() => card(options)).toThrow(Object.keys(options)[0]);
});

test('the catalog lists linked and inline entries', async () => {
    const inline = { identifier: 'urn:air:example.com:data:cities', type: 'application/json', data: {}, tags: ['geo'] };
    const fields = { host: { displayName: 'Example' }, extensions: { 'com.example.region': 'eu' } };
    const response = await createAiCatalogHandler([entry, inline], fields).fetch(request);
    expect(await response.json()).toEqual({
        specVersion: '1.0',
        ...fields,
        entries: [{ ...entry, type: 'application/mcp-server-card+json' }, inline]
    });
});

test.each<Partial<AiCatalogEntry>>([{ url: undefined }, { data: {} }, { url: secret }])('the catalog rejects %o', fields => {
    expect(() => createAiCatalogHandler([{ ...entry, ...fields }])).toThrow('url');
});

test.each([
    'https://u:p@example.com',
    'https:///u:p@example.com',
    'https:u:p@example.com',
    String.raw`https://CORP\me:p@example.com`,
    'https://u:p/q@example.com',
    '{scheme}:///u:p@example.com'
])('rejects the credentials in %s', url => {
    expect(() => card({ url })).toThrow('password');
    expect(() => card({ websiteUrl: url })).toThrow('password');
    expect(() => createAiCatalogHandler([{ ...entry, url }])).toThrow('password');
    for (const key of ['documentationUrl', 'logoUrl']) {
        expect(() => createAiCatalogHandler([], { host: { displayName: 'Example', [key]: url } })).toThrow('password');
    }
});

test.each(['https://example.com/@acme/mcp', '/@acme/mcp', '{base}/weather@1', 'https://example.com:{port}/@acme'])(
    'allows the @ in %s',
    async url => {
        expect(await card({ url }).fetch(request)).toHaveProperty('status', 200);
    }
);

test('the catalog rejects inline data that is not JSON', () => {
    expect(() => createAiCatalogHandler([{ identifier: entry.identifier, data: card({}) }])).toThrow('JSON');
});

describe.each([
    ['application/mcp-server-card+json', (request: Request, version?: string) => card({ version }).fetch(request)],
    ['application/ai-catalog+json', (request: Request, version?: string) => createAiCatalogHandler([{ ...entry, version }]).fetch(request)]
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
