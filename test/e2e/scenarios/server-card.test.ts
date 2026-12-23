import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import { aiCatalogResponse, serverCardResponse } from '@modelcontextprotocol/server/ext/server-card';
import { expect } from 'vitest';

import { verifies } from '../helpers/verifies';

verifies('server-card:hosting', async () => {
    await using http = createServer().listen(0, '127.0.0.1');
    await once(http, 'listening');
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
    const info = { name: 'com.example/weather', version: '1.0.0', description: 'Forecasts' };
    const listed = [{ identifier: 'urn:air:example.com:mcp:weather', url: `${url}/server-card` }];
    const route = (request: Request) =>
        request.url === `${url}/server-card`
            ? serverCardResponse(new McpServer(info), { request, url })
            : aiCatalogResponse(listed, { request });
    http.on('request', toNodeHandler({ fetch: route }));

    const catalog = await fetch(new URL('/.well-known/ai-catalog.json', url));
    const { entries } = (await catalog.json()) as { entries: [{ url: string }] };
    const response = await fetch(entries[0].url);
    expect(await response.json()).toMatchObject({ ...info, remotes: [{ url }] });
    expect(await fetch(entries[0].url, { headers: { 'If-None-Match': response.headers.get('etag')! } })).toHaveProperty('status', 304);
});
