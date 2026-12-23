import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    createMcpHandler,
    McpServer,
    PROTOCOL_VERSION_META_KEY
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it, vi } from 'vitest';

const MODERN = '2026-07-28';
const NOTE = 'com.example/note';
const info = { name: 'test', version: '1.0.0' };
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

function listen(id: number) {
    const _meta = { [PROTOCOL_VERSION_META_KEY]: MODERN, [CLIENT_INFO_META_KEY]: info, [CLIENT_CAPABILITIES_META_KEY]: {} };
    return { jsonrpc: '2.0' as const, id, method: 'subscriptions/listen', params: { _meta, notifications: { toolsListChanged: true } } };
}

// A transport, and its other end with everything that end received.
async function rawPeer() {
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    const received: JSONRPCMessage[] = [];
    peer.onmessage = message => void received.push(message);
    await peer.start();
    return { transport, peer, received };
}

async function connectedServer() {
    const { server } = new McpServer(info);
    const onerror = (server.onerror = vi.fn());
    const wire = await rawPeer();
    await server.connect(wire.transport);
    return { server, onerror, ...wire };
}

describe('notification middleware', () => {
    it('fails the send when a next() it never awaited fails', async () => {
        const { server, transport } = await connectedServer();
        server.useOutgoing(NOTE, async (message, _ctx, next) => void next(message));
        vi.spyOn(transport, 'send').mockImplementation(() =>
            tick().then(() => {
                throw new Error('write failed');
            })
        );
        await expect(server.notification({ method: NOTE })).rejects.toThrow('write failed');
    });

    it('forwards once when it calls next() twice', async () => {
        const { server, onerror, received } = await connectedServer();
        server.useOutgoing(NOTE, (message, _ctx, next) => Promise.race([next(message), next(message)]));
        await server.notification({ method: NOTE });
        expect(received).toHaveLength(1);
        expect(onerror).toHaveBeenCalledOnce();
    });

    it('does not see a notification the negotiated version lacks', async () => {
        const { server, peer } = await connectedServer();
        const middleware = vi.fn();
        server.useIncoming('notifications/subscriptions/acknowledged', middleware);
        await peer.send({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: {} } });
        expect(middleware).not.toHaveBeenCalled();
    });
});

describe('a wrapped subscriptions/listen', () => {
    const makeServer = () => new McpServer(info, { capabilities: { tools: { listChanged: true } } });

    it.each(['forwards', 'drops'])('ends on stdio when middleware %s the cancellation', async action => {
        const { transport, peer, received } = await rawPeer();
        const mcp = makeServer();
        const ended = vi.fn();
        mcp.server.useIncoming('subscriptions/listen', (request, _ctx, next) => next(request).finally(ended));
        mcp.server.useIncoming('notifications/cancelled', async (message, _ctx, next) => {
            if (action === 'forwards') await next(message);
        });
        const handle = serveStdio(() => mcp, { transport, maxSubscriptions: 1 });
        await peer.send(listen(0));
        await vi.waitFor(() => expect(received).toHaveLength(1));
        await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } });
        await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());

        await mcp.server.sendToolListChanged();
        await peer.send(listen(1));
        const acknowledged = { method: 'notifications/subscriptions/acknowledged' };
        await vi.waitFor(() => expect(received).toMatchObject([acknowledged, acknowledged]));
        await handle.close();
    });

    it("is refused over SSE under responseMode 'sse'", async () => {
        const mcp = makeServer();
        mcp.server.useIncoming('subscriptions/listen', () => Promise.reject(new Error('refused')));
        const handler = createMcpHandler(() => mcp, { responseMode: 'sse' });
        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': MODERN,
            'Mcp-Method': 'subscriptions/listen'
        };
        const response = await handler.fetch(
            new Request('http://localhost/mcp', { method: 'POST', headers, body: JSON.stringify(listen(1)) })
        );
        expect(await response.text()).toContain('refused');
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        await handler.close();
    });
});

it('gives each of two overlapping probes its own reply', async () => {
    const client = new Client(info, { versionNegotiation: { mode: { pin: MODERN }, probe: { timeoutMs: 500 } } });
    client.useOutgoing('server/discover', async (request, _ctx, next) => {
        const { instructions } = await next(request);
        throw new Error(instructions);
    });
    const wires = [await rawPeer(), await rawPeer()];
    const connects = wires.map(({ transport }) => client.connect(transport).catch((error: Error) => error.message));
    await vi.waitFor(() => expect(wires.map(({ received }) => received.length)).toEqual([1, 1]));
    for (const [index, { peer, received }] of wires.entries()) {
        await peer.send({ jsonrpc: '2.0', id: (received[0] as { id: string }).id, result: { instructions: `reply ${index}` } });
    }
    expect(await Promise.all(connects)).toEqual(['reply 0', 'reply 1']);
});
