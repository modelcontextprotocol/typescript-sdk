import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import { EventsExtension } from '../../../src/ext/events/index';
import type { McpServerFactory } from '../../../src/server/createMcpHandler';
import { createMcpHandler } from '../../../src/server/createMcpHandler';
import { McpServer } from '../../../src/server/mcp';
import { MODERN } from './harness';

const INFO = { name: 'events-test', version: '1.0.0' };
const NAME = 'incident.created';
const WRONG_NAME_HEADERS: [string, Record<string, string>][] = [
    ['mismatched', { 'mcp-name': 'other' }],
    ['badly encoded', { 'mcp-name': '=?base64?!?=' }]
];
const BAD_NAME_HEADERS: typeof WRONG_NAME_HEADERS = [['missing', {}], ...WRONG_NAME_HEADERS];
const REJECTED = { status: 400, body: { id: 1, error: { code: -32_020 } } };

async function post(factory: McpServerFactory, method: string, headers: Record<string, string>) {
    const _meta = { [PROTOCOL_VERSION_META_KEY]: MODERN, [CLIENT_CAPABILITIES_META_KEY]: {} };
    const response = await createMcpHandler(factory).fetch(
        new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name: NAME, _meta } })
        })
    );
    return { status: response.status, body: await response.json() };
}

describe.each(['events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe'])('Mcp-Name on %s', method => {
    const standard = { 'mcp-protocol-version': MODERN, 'mcp-method': method };
    const withExtension = () => new McpServer(INFO, { extensions: [new EventsExtension()] });
    const withOwnHandler = () => {
        const mcp = new McpServer(INFO, { capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } } });
        mcp.server.setRequestHandler(method, { params: z.object({ name: z.string() }) }, ({ name }) => ({ handled: name }));
        return mcp;
    };

    it("reaches a server's own handler when it is missing or matches", async () => {
        const handled = { status: 200, body: { result: { handled: NAME } } };
        expect(await post(withOwnHandler, method, standard)).toMatchObject(handled);
        expect(await post(withOwnHandler, method, { ...standard, 'mcp-name': NAME })).toMatchObject(handled);
    });

    it.each(WRONG_NAME_HEADERS)("is rejected for a server's own handler when it is %s", async (_label, name) => {
        expect(await post(withOwnHandler, method, { ...standard, ...name })).toMatchObject(REJECTED);
    });

    it.each(BAD_NAME_HEADERS)('is rejected with EventsExtension when it is %s', async (_label, name) => {
        expect(await post(withExtension, method, { ...standard, ...name })).toMatchObject(REJECTED);
        expect(await post(() => withExtension().server, method, { ...standard, ...name })).toMatchObject(REJECTED);
    });

    it('is required with an EventsExtension from another copy of the package', async () => {
        vi.resetModules();
        const copy = await import('../../../src/ext/events/index');
        expect(await post(() => new McpServer(INFO, { extensions: [new copy.EventsExtension()] }), method, standard)).toMatchObject(
            REJECTED
        );
    });

    it("still requires the other standard headers for a server's own handler", async () => {
        expect(await post(withOwnHandler, method, { 'mcp-protocol-version': MODERN })).toMatchObject(REJECTED);
        expect(await post(withOwnHandler, method, { 'mcp-method': method })).toMatchObject(REJECTED);
    });
});
