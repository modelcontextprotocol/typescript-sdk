import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import { describe, expect, test } from 'vitest';

import { createMcpHandler } from '../../src/server/createMcpHandler';
import { McpServer } from '../../src/server/mcp';

async function errorText(version: string, method: string, params: object): Promise<string> {
    const handler = createMcpHandler(() => {
        const server = new McpServer({ name: 's', version: '1' });
        server.registerPrompt('p', {}, () => ({ messages: [] }));
        return server;
    });
    const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        'mcp-method': method,
        'mcp-name': 'p'
    };
    const envelope = version === '2026-07-28' && { _meta: { [PROTOCOL_VERSION_META_KEY]: version, [CLIENT_CAPABILITIES_META_KEY]: {} } };
    const response = await handler.fetch(new Request('http://localhost/mcp', { method: 'POST', headers }), {
        parsedBody: { jsonrpc: '2.0', id: 1, method, params: { ...params, ...envelope } }
    });
    const body = await response.text();
    await handler.close();
    return JSON.parse(body.slice(body.indexOf('{'))).error.message;
}

describe.each(['2025-11-25', '2026-07-28'])('validation text on %s', version => {
    test('is whole when short', async () => {
        const text = await errorText(version, 'prompts/get', { name: 'p', arguments: { a: 1 } });
        expect(JSON.parse(text.slice(text.indexOf('[')))).toMatchObject([{ path: ['params', 'arguments', 'a'] }]);
    });

    test('is cut when long', async () => {
        const args = { a0: 0, ['b'.repeat(9000)]: 1 };
        const text = await errorText(version, 'prompts/get', { name: 'p', arguments: args });
        expect(text).toContain('"a0"');
        expect(text.slice(text.indexOf('[') + 8192)).toBe('... (truncated)');
    });

    test.each(['', 'a'])('is not cut inside a surrogate pair (prefix %j)', async prefix => {
        const text = await errorText(version, 'prompts/get', { name: 'p', arguments: { [prefix + '😀'.repeat(5000)]: 1 } });
        expect(text.endsWith('😀... (truncated)')).toBe(true);
    });
});
