import { InMemoryTransport } from '@modelcontextprotocol/core-internal';
import { describe, expect, it, vi } from 'vitest';

import { Client } from '../../src/client/client';

async function connected(client: Client) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.onmessage = message => {
        if ('method' in message && message.method === 'initialize' && 'id' in message) {
            void serverTransport.send({
                jsonrpc: '2.0',
                id: message.id,
                result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 's', version: '1' } }
            });
        }
    };
    await serverTransport.start();
    await client.connect(clientTransport);
}

// Wraps the objects it returns, as Vue's `reactive` does.
const deepProxy = <T extends object>(target: T): T =>
    new Proxy(target, {
        get(inner, key, receiver) {
            const value: unknown = Reflect.get(inner, key, receiver);
            return typeof value === 'object' && value !== null ? deepProxy(value) : value;
        }
    });

describe('Client diagnostics on wrapped and subclassed clients', () => {
    it.each([
        ['a Proxy', (client: Client) => new Proxy(client, { get: (target, key, receiver) => Reflect.get(target, key, receiver) })],
        ['a Proxy that wraps the objects it returns', (client: Client) => deepProxy(client)],
        ['Object.create', (client: Client) => Object.create(client) as Client]
    ])('keep the logger when wrapped with %s', async (_name, wrap) => {
        const debug = vi.fn();
        const client = new Client({ name: 'c', version: '1' }, { logger: { debug } });
        await connected(client);

        expect(await wrap(client).listTools()).toEqual({ tools: [] });
        expect(debug).toHaveBeenCalled();
    });

    it('ignore a `_logger` field of a subclass', async () => {
        class Custom extends Client {
            private _logger = null;
            hasLogger = () => this._logger !== null;
        }
        const debug = vi.fn();
        const client = new Custom({ name: 'c', version: '1' }, { logger: { debug } });
        await connected(client);

        expect(await client.listTools()).toEqual({ tools: [] });
        expect(client.hasLogger()).toBe(false);
        expect(debug).toHaveBeenCalled();
    });
});
