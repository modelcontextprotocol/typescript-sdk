// Names that are Object.prototype members are ordinary names: unknown ones are "not found", and they can be registered.
import type { JSONRPCRequest, MessageClassification } from '@modelcontextprotocol/core-internal';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    setNegotiatedProtocolVersion
} from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import { invoke } from '../../src/server/invoke';
import { McpServer, ResourceTemplate } from '../../src/server/mcp';

const MODERN_REVISION = '2026-07-28';
const MODERN: MessageClassification = { era: 'modern', revision: MODERN_REVISION };
const ENVELOPE = {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_INFO_META_KEY]: { name: 'prototype-names-client', version: '1.0.0' },
    [CLIENT_CAPABILITIES_META_KEY]: {}
};

const PROTOTYPE_NAMES = ['toString', '__proto__', 'constructor', 'hasOwnProperty'];

const request = (method: string, params: Record<string, unknown>): JSONRPCRequest =>
    ({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: ENVELOPE } }) as JSONRPCRequest;

function modern(server: McpServer): McpServer {
    setNegotiatedProtocolVersion(server.server, MODERN_REVISION);
    return server;
}

function serverWithOneOfEach(): McpServer {
    const server = new McpServer({ name: 'prototype-names', version: '1.0.0' });
    server.registerTool('echo', {}, async () => ({ content: [{ type: 'text', text: 'echo' }] }));
    server.registerPrompt('greeting', {}, async () => ({
        messages: [{ role: 'assistant', content: { type: 'text', text: 'hi' } }]
    }));
    return modern(server);
}

async function send(server: McpServer, message: JSONRPCRequest): Promise<{ result?: any; error?: { message: string } }> {
    const response = await invoke(server, message, { classification: MODERN });
    return (await response.json()) as { result?: any; error?: { message: string } };
}

describe('Object.prototype member names', () => {
    it.each(PROTOTYPE_NAMES)('tools/call %s answers "not found"', async name => {
        const body = await send(serverWithOneOfEach(), request('tools/call', { name, arguments: {} }));
        expect(body.error?.message).toContain(`Tool ${name} not found`);
    });

    it.each(PROTOTYPE_NAMES)('prompts/get %s answers "not found"', async name => {
        const body = await send(serverWithOneOfEach(), request('prompts/get', { name }));
        expect(body.error?.message).toContain(`Prompt ${name} not found`);
    });

    it.each(PROTOTYPE_NAMES)('a tool named %s can be registered, listed and called', async name => {
        const server = new McpServer({ name: 'prototype-names', version: '1.0.0' });
        server.registerTool(name, {}, async () => ({ content: [{ type: 'text', text: `called ${name}` }] }));
        modern(server);

        const list = await send(server, request('tools/list', {}));
        expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([name]);

        const call = await send(server, request('tools/call', { name, arguments: {} }));
        expect(call.result.content[0].text).toBe(`called ${name}`);
    });

    it.each(PROTOTYPE_NAMES)('a prompt and a resource template named %s can be registered', name => {
        const server = new McpServer({ name: 'prototype-names', version: '1.0.0' });
        expect(() =>
            server.registerPrompt(name, {}, async () => ({ messages: [{ role: 'assistant', content: { type: 'text', text: name } }] }))
        ).not.toThrow();
        expect(() =>
            server.registerResource(name, new ResourceTemplate('test://{id}', { list: undefined }), {}, async uri => ({
                contents: [{ uri: uri.href, text: name }]
            }))
        ).not.toThrow();
    });
});
