/**
 * Regression test for https://github.com/modelcontextprotocol/typescript-sdk/issues/3266
 *
 * The 2025-11-25 spec lists -32002 for resource not found. A low-level
 * `resources/read` handler that throws -32002 on a 2025-11-25 session must
 * keep that code on the wire, as the v1.x SDK did.
 */

import { Client } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/core-internal';
import { InMemoryTransport, ProtocolError, ResourceNotFoundError, Server } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';

describe('Issue #3266: handler-thrown -32002 on a 2025-11-25 session', () => {
    it('keeps -32002 on the wire', async () => {
        const server = new Server({ name: 'repro', version: '1.0.0' }, { capabilities: { resources: {} } });
        server.setRequestHandler('resources/read', async request => {
            throw new ProtocolError(-32_002, `Resource not found: ${request.params.uri}`, { uri: request.params.uri });
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const client = new Client({ name: 'c', version: '1.0.0' });
        await client.connect(clientTransport);
        expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');

        const wireCodes: number[] = [];
        const deliver = clientTransport.onmessage!;
        clientTransport.onmessage = (message: JSONRPCMessage, extra) => {
            if ('error' in message) wireCodes.push(message.error.code);
            deliver(message, extra);
        };

        const error = await client.readResource({ uri: 'file:///missing.txt' }).catch((error_: unknown) => error_);

        expect(wireCodes).toEqual([-32_002]);
        expect(error).toBeInstanceOf(ResourceNotFoundError);
        expect((error as ResourceNotFoundError).uri).toBe('file:///missing.txt');
    });
});
