import type { JSONRPCRequest, MessageClassification } from '@modelcontextprotocol/core-internal';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    setNegotiatedProtocolVersion
} from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import { invoke } from '../../src/server/invoke';
import { McpServer } from '../../src/server/mcp';
import type { Server } from '../../src/server/server';

const MODERN_REVISION = '2026-07-28';
const MODERN: MessageClassification = { era: 'modern', revision: MODERN_REVISION };
const info = { name: 's', version: '1' };

class ToolError extends Error {
    constructor(
        message: string,
        readonly hint: string
    ) {
        super(message);
    }
}

const modernRequest = (method: string, params: Record<string, unknown> = {}): JSONRPCRequest =>
    ({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
            ...params,
            _meta: {
                [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
                [CLIENT_INFO_META_KEY]: { name: 'test', version: '1.0.0' },
                [CLIENT_CAPABILITIES_META_KEY]: {}
            }
        }
    }) as JSONRPCRequest;

async function exchange(server: Server, request: JSONRPCRequest): Promise<Record<string, unknown>> {
    setNegotiatedProtocolVersion(server, MODERN_REVISION);
    const response = await invoke(server, request, { classification: MODERN });
    return (await response.json()) as Record<string, unknown>;
}

describe('McpServer onToolError', () => {
    it('shapes the result before tools/call middleware sees it', async () => {
        const seen: unknown[] = [];
        const mcp = new McpServer(info, {
            onToolError: ({ error, toolName, args }) => {
                expect(toolName).toBe('fails');
                expect(args).toEqual({});
                expect(error).toBeInstanceOf(ToolError);
                return {
                    content: [{ type: 'text', text: `${(error as ToolError).message} ${(error as ToolError).hint}` }],
                    isError: true
                };
            }
        });
        mcp.server.use('tools/call', async (request, ctx, next) => {
            const result = await next(request, ctx);
            seen.push(result);
            return result;
        });
        mcp.registerTool('fails', { description: 'Always throws.' }, async () => {
            throw new ToolError('Item not found.', 'Call list_items for valid ids.');
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'fails', arguments: {} }));
        const expected = {
            content: [{ type: 'text', text: 'Item not found. Call list_items for valid ids.' }],
            isError: true
        };
        expect(body['result']).toMatchObject(expected);
        expect(seen).toEqual([expect.objectContaining(expected)]);
    });

    it('keeps the current message-only result when onToolError is absent', async () => {
        const mcp = new McpServer(info);
        mcp.registerTool('fails', {}, async () => {
            throw new ToolError('Item not found.', 'hint');
        });

        const body = await exchange(mcp.server, modernRequest('tools/call', { name: 'fails', arguments: {} }));
        expect(body['result']).toMatchObject({ content: [{ type: 'text', text: 'Item not found.' }], isError: true });
    });
});
