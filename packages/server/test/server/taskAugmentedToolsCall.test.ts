/**
 * A `tools/call` whose params carry `task` is the 2025-11-25 core tasks path:
 * the handler answers with a `CreateTaskResult` (`{ task: { taskId, status, … } }`).
 * The server-side wire seam must validate that result against the era's
 * `CreateTaskResult` schema instead of the plain `CallToolResult` schema, or a
 * server that implements 2025-11-25 tasks itself is rejected with `-32602`.
 */
import type { JSONRPCMessage, JSONRPCNotification, JSONRPCRequest } from '@modelcontextprotocol/core-internal';
import { InMemoryTransport, isJSONRPCResultResponse } from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import { Server } from '../../src/server/server';

const LEGACY_TASKS_PROTOCOL_VERSION = '2025-11-25';

async function wire(server: Server) {
    const [peerTx, serverTx] = InMemoryTransport.createLinkedPair();
    const waiters = new Map<string | number, (message: JSONRPCMessage) => void>();
    peerTx.onmessage = message => {
        const id = (message as { id?: string | number }).id;
        const waiter = id === undefined ? undefined : waiters.get(id);
        if (id !== undefined && waiter) {
            waiters.delete(id);
            waiter(message);
        }
    };
    await server.connect(serverTx);
    await peerTx.start();
    const request = (message: JSONRPCRequest): Promise<JSONRPCMessage> =>
        new Promise(resolve => {
            waiters.set(message.id, resolve);
            void peerTx.send(message);
        });
    const notify = (message: JSONRPCNotification): Promise<void> => peerTx.send(message);
    return { request, notify };
}

describe('2025-11-25 core tasks: a task-augmented tools/call may answer with a CreateTaskResult', () => {
    it('returns the handler’s task result instead of failing CallToolResult validation', async () => {
        const server = new Server({ name: 'repro', version: '1.0.0' }, { capabilities: { tools: {} } });
        const now = new Date().toISOString();
        server.setRequestHandler('tools/call', () => ({
            task: { taskId: 't-1', status: 'working', ttl: 60_000, createdAt: now, lastUpdatedAt: now }
        }));

        const { request, notify } = await wire(server);
        await request({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
                protocolVersion: LEGACY_TASKS_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: 'legacy-tasks-client', version: '1.0.0' }
            }
        });
        await notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

        const reply = await request({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'slow', arguments: {}, task: { ttl: 60_000 } }
        });

        if (!isJSONRPCResultResponse(reply)) throw new Error(`expected result, got ${JSON.stringify(reply)}`);
        expect((reply.result as { task?: { taskId?: string } }).task?.taskId).toBe('t-1');
    });
});
