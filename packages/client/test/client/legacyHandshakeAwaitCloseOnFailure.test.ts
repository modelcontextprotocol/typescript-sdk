/**
 * Regression test for #3194: when the legacy `initialize` handshake fails
 * (e.g. unsupported protocol version), `Client.connect()` must await
 * `this.close()` before rejecting so the transport has finished closing and
 * `client.transport` is cleared. A retried `connect()` on a new transport
 * immediately afterward must succeed without being torn down by the previous
 * transport's close event.
 */
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/core-internal';
import { isJSONRPCRequest } from '@modelcontextprotocol/core-internal';
import { describe, expect, test } from 'vitest';

import { Client } from '../../src/client/client';

class AsyncCloseInitializeTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    closed = false;
    closeStarted = false;

    constructor(
        private readonly protocolVersion: string,
        private readonly closeDelayMs: number,
        private readonly closeError?: Error
    ) {}

    async start(): Promise<void> {}

    async send(message: JSONRPCMessage): Promise<void> {
        if (!isJSONRPCRequest(message)) return;
        if (message.method === 'initialize') {
            queueMicrotask(() => {
                this.onmessage?.({
                    jsonrpc: '2.0',
                    id: message.id,
                    result: {
                        protocolVersion: this.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name: 'test', version: '0' }
                    }
                });
            });
        } else if (message.method === 'tools/list') {
            queueMicrotask(() => {
                this.onmessage?.({
                    jsonrpc: '2.0',
                    id: message.id,
                    result: { tools: [] }
                });
            });
        }
    }

    async close(): Promise<void> {
        this.closeStarted = true;
        if (this.closeDelayMs > 0) {
            await new Promise<void>(resolve => setTimeout(resolve, this.closeDelayMs));
        }
        this.closed = true;
        this.onclose?.();
        if (this.closeError) {
            throw this.closeError;
        }
    }
}

describe('legacy handshake: await close on failed initialize (#3194)', () => {
    test('connect() awaits transport.close() before rejecting and allows an immediate retry', async () => {
        const badTransport = new AsyncCloseInitializeTransport('1999-01-01', 30);
        const goodTransport = new AsyncCloseInitializeTransport('2025-03-26', 0);
        const client = new Client({ name: 'repro', version: '0' }, { versionNegotiation: { mode: 'legacy' } });

        await expect(client.connect(badTransport)).rejects.toThrow("Server's protocol version is not supported: 1999-01-01");

        expect(badTransport.closeStarted).toBe(true);
        expect(badTransport.closed).toBe(true);
        expect(client.transport).toBeUndefined();

        await client.connect(goodTransport);
        await expect(client.listTools()).resolves.toEqual({ tools: [] });
        await client.close();
    });

    test('connect() preserves the initialize error even if close() rejects', async () => {
        const badTransport = new AsyncCloseInitializeTransport('1999-01-01', 10, new Error('close failed'));
        const client = new Client({ name: 'repro', version: '0' }, { versionNegotiation: { mode: 'legacy' } });

        await expect(client.connect(badTransport)).rejects.toThrow("Server's protocol version is not supported: 1999-01-01");
        expect(badTransport.closed).toBe(true);
        expect(client.transport).toBeUndefined();
    });

    test('a stale transport firing a late onclose does not tear down a newer connected transport', async () => {
        const firstTransport = new AsyncCloseInitializeTransport('2025-03-26', 0);
        const secondTransport = new AsyncCloseInitializeTransport('2025-03-26', 0);
        const client = new Client({ name: 'repro', version: '0' }, { versionNegotiation: { mode: 'legacy' } });

        await client.connect(firstTransport);
        await client.connect(secondTransport);

        // Simulate a late close event from the superseded first transport.
        firstTransport.onclose?.();

        expect(client.transport).toBe(secondTransport);
        await expect(client.listTools()).resolves.toEqual({ tools: [] });
        await client.close();
    });
});
