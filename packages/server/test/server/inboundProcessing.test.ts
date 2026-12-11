import { Readable, Writable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';

import type { JSONRPCMessage, MessageExtraInfo, Transport } from '@modelcontextprotocol/core-internal';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import { vi } from 'vitest';
import * as z from 'zod/v4';

import { McpServer } from '../../src/server/mcp';
import { serveStdio } from '../../src/server/serveStdio';
import { StdioServerTransport } from '../../src/server/stdio';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
        resolve = r;
    });
    return { promise, resolve };
}
function fixture(factory: () => McpServer | Promise<McpServer>, maxSubscriptions?: number) {
    const sent: JSONRPCMessage[] = [];
    const wire: Transport = {
        start: async () => {},
        close: async () => {},
        send: vi.fn(async message => {
            sent.push(message);
        })
    };
    const handle = serveStdio(factory, { transport: wire, maxSubscriptions, onerror: () => {} });
    return { wire, handle, sent, receive: (message: JSONRPCMessage, extra?: MessageExtraInfo) => wire.onmessage!(message, extra) };
}
const init = {
    jsonrpc: '2.0' as const,
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
};
const envelope = {
    [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
    [CLIENT_INFO_META_KEY]: { name: 'test', version: '1' },
    [CLIENT_CAPABILITIES_META_KEY]: {}
};

test.each(['legacy', 'modern'] as const)('closed %s channels drop sends suspended at outbound interception', async era => {
    const server = new McpServer({ name: 'test', version: '1' });
    const f = fixture(() => server);
    const opened = vi.fn();
    f.receive(era === 'legacy' ? init : { jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: envelope } }, {
        onMessageProcessed: opened
    });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const channel = server.server.transport!;
    const writesBefore = f.sent.length;
    try {
        const sending = channel.send({ jsonrpc: '2.0', id: 7, result: {} });
        // Close synchronously while send is suspended at the interceptor's await boundary.
        const closing = channel.close();
        await Promise.all([sending, closing]);
        expect(f.sent).toHaveLength(writesBefore);
    } finally {
        await f.handle.close();
    }
});

test('queued opening completion waits for the real asynchronous factory', async () => {
    const gate = deferred();
    const complete = vi.fn();
    const f = fixture(async () => {
        await gate.promise;
        return new McpServer({ name: 'test', version: '1' });
    });
    f.receive(init, { onMessageProcessed: complete });
    await Promise.resolve();
    expect(complete).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    await f.handle.close();
});

test('entry rejection waits for its error response send', async () => {
    const complete = vi.fn();
    const write = deferred();
    const f = fixture(() => new McpServer({ name: 'test', version: '1' }));
    f.wire.send = vi.fn(() => write.promise);
    f.receive(
        { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: { [PROTOCOL_VERSION_META_KEY]: '2099-01-01' } } },
        { onMessageProcessed: complete }
    );
    await vi.waitFor(() => expect(f.wire.send).toHaveBeenCalledOnce());
    expect(f.wire.send).toHaveBeenCalledWith(expect.objectContaining({ error: expect.anything() }), { waitForWriteCallback: true });
    expect(complete).not.toHaveBeenCalled();
    write.resolve();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    await f.handle.close();
});

test('factory failure completion follows the error response', async () => {
    const complete = vi.fn();
    const write = deferred();
    const f = fixture(() => {
        throw new Error('factory');
    });
    f.wire.send = vi.fn(() => write.promise);
    f.receive(init, { onMessageProcessed: complete });
    await vi.waitFor(() => expect(f.wire.send).toHaveBeenCalledOnce());
    expect(complete).not.toHaveBeenCalled();
    write.resolve();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    await f.handle.close();
});

test('cancelled tool remains charged through actual handler completion', async () => {
    const entered = deferred();
    const held = deferred();
    const complete = vi.fn();
    const f = fixture(() => {
        const s = new McpServer({ name: 'test', version: '1' });
        s.registerTool('work', { inputSchema: z.object({}) }, async () => {
            entered.resolve();
            await held.promise;
            return { content: [] };
        });
        return s;
    });
    const opened = vi.fn();
    f.receive(init, { onMessageProcessed: opened });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    f.receive({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'work', arguments: {} } }, { onMessageProcessed: complete });
    await entered.promise;
    f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
    await f.handle.close();
    expect(complete).not.toHaveBeenCalled();
    held.resolve();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(f.sent.filter(m => 'id' in m && m.id === 2)).toEqual([]);
});

test('stdin closure aborts handlers while graceful teardown waits for an observed terminal write', async () => {
    const entered = deferred();
    const held = deferred();
    const acknowledged = deferred();
    const writing = deferred();
    const closed = deferred();
    const complete = vi.fn();
    let signal!: AbortSignal;
    let finishWrite: (() => void) | undefined;
    const input = new Readable({ read() {} });
    const output = new Writable({
        write(chunk, _encoding, callback) {
            const message = JSON.parse(chunk.toString()) as JSONRPCMessage;
            if ('id' in message && message.id === 1) {
                finishWrite = () => {
                    finishWrite = undefined;
                    callback();
                };
                writing.resolve();
            } else {
                callback();
                acknowledged.resolve();
            }
        }
    });
    const official = new StdioServerTransport(input, output);
    const wire: Transport = {
        start: () => official.start(),
        close: () => official.close(),
        send: (message, options) => official.send(message, options)
    };
    official.onmessage = message =>
        wire.onmessage!(message, 'id' in message && message.id === 1 ? { onMessageProcessed: complete } : undefined);
    official.onclose = () => {
        wire.onclose?.();
        closed.resolve();
    };
    const handle = serveStdio(
        () => {
            const server = new McpServer({ name: 'test', version: '1' });
            server.registerTool('work', { inputSchema: z.object({}) }, async (_args, ctx) => {
                signal = ctx.mcpReq.signal;
                entered.resolve();
                await held.promise;
                return { content: [] };
            });
            return server;
        },
        { transport: wire }
    );
    const receive = (message: JSONRPCMessage) => input.push(JSON.stringify(message) + '\n');
    let closing: Promise<void> | undefined;
    try {
        receive({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params: { _meta: envelope, notifications: {} } });
        await acknowledged.promise;
        receive({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'work', arguments: {}, _meta: envelope } });
        await entered.promise;
        closing = handle.close();
        await writing.promise;
        input.push(null);
        await closed.promise;
        await nextTurn();
        expect(signal.aborted).toBe(true);
        expect(complete).not.toHaveBeenCalled();
        finishWrite!();
        await closing;
        expect(complete).toHaveBeenCalledOnce();
    } finally {
        finishWrite?.();
        held.resolve();
        await closing;
        await handle.close();
        input.destroy();
        output.end();
    }
});

test('listen acknowledgement does not release the subscription request', async () => {
    const complete = vi.fn();
    const f = fixture(() => new McpServer({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } }));
    const probe = vi.fn();
    f.receive({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: envelope } }, { onMessageProcessed: probe });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    f.receive(
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'subscriptions/listen',
            params: { _meta: envelope, notifications: { tools: { listChanged: true } } }
        },
        { onMessageProcessed: complete }
    );
    await vi.waitFor(() => expect(f.sent.some(m => 'method' in m && m.method === 'notifications/subscriptions/acknowledged')).toBe(true));
    expect(complete).not.toHaveBeenCalled();
    f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    await f.handle.close();
});

test.skipIf(!process.env.MCP_LIFECYCLE_LONG_RUN)(
    'both protocol generations reuse eight actual completed request IDs for more than ten minutes',
    async () => {
        const duration = 601_000;
        await Promise.all(
            ['legacy', 'modern'].map(async era => {
                let active = 0;
                let peak = 0;
                let completed = 0;
                let replies = 0;
                const ids = new Set<number>();
                const input = new Readable({ read() {} });
                const output = new Writable({
                    write(chunk, _encoding, callback) {
                        const message: JSONRPCMessage = JSON.parse(chunk.toString());
                        expect('error' in message).toBe(false);
                        if ('result' in message && message.id !== 0) expect(JSON.stringify(message.result)).toContain('completed');
                        replies++;
                        setImmediate(callback);
                    }
                });
                const official = new StdioServerTransport(input, output, { maxBufferSize: 1_048_576 });
                const completions = new Map<number, () => void>();
                const wire: Transport = {
                    start: () => official.start(),
                    close: () => official.close(),
                    send: (message, options) => official.send(message, options)
                };
                official.onmessage = message => {
                    if (!('id' in message) || typeof message.id !== 'number') throw new Error('unexpected inbound frame');
                    const complete = completions.get(message.id);
                    if (!complete) throw new Error('unowned inbound frame');
                    wire.onmessage!(message, { onMessageProcessed: complete });
                };
                let handled = 0;
                const handle = serveStdio(
                    () => {
                        const server = new McpServer({ name: 'long-test', version: '1' });
                        server.registerTool('work', { inputSchema: z.object({}) }, async () => {
                            await new Promise<void>(resolve => setImmediate(resolve));
                            handled++;
                            return { content: [{ type: 'text', text: 'completed' }] };
                        });
                        return server;
                    },
                    { transport: wire }
                );
                const request = (id: number, method: string, params: Record<string, unknown>) =>
                    new Promise<void>(resolve => {
                        expect(ids.has(id)).toBe(false);
                        ids.add(id);
                        active++;
                        peak = Math.max(peak, active);
                        completions.set(id, () => {
                            expect(ids.delete(id)).toBe(true);
                            completions.delete(id);
                            active--;
                            completed++;
                            resolve();
                        });
                        input.push(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'));
                    });
                await (era === 'legacy' ? request(0, 'initialize', init.params) : request(0, 'server/discover', { _meta: envelope }));
                const started = performance.now();
                while (performance.now() - started < duration) {
                    await Promise.all(
                        Array.from({ length: 8 }, (_, i) =>
                            request(i + 1, 'tools/call', { name: 'work', arguments: {}, ...(era === 'modern' ? { _meta: envelope } : {}) })
                        )
                    );
                    expect(active).toBe(0);
                    expect(ids.size).toBe(0);
                    await new Promise<void>(resolve => setTimeout(resolve, 1000));
                }
                await request(1, 'tools/call', { name: 'work', arguments: {}, ...(era === 'modern' ? { _meta: envelope } : {}) });
                expect(performance.now() - started).toBeGreaterThan(600_000);
                expect(peak).toBe(8);
                expect(completed).toBeGreaterThan(4000);
                expect(replies).toBe(completed);
                expect(handled).toBe(completed - 1);
                expect(completions.size).toBe(0);
                await handle.close();
                input.destroy();
                output.end();
            })
        );
    },
    630_000
);

test('rejected duplicate listen messages complete without replacing the original subscription', async () => {
    const f = fixture(() => new McpServer({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } }));
    const opened = vi.fn();
    f.receive({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: envelope } }, { onMessageProcessed: opened });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const original = vi.fn();
    const params = { _meta: envelope, notifications: { tools: { listChanged: true } } };
    f.receive({ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params }, { onMessageProcessed: original });
    await vi.waitFor(() => expect(f.sent.some(m => 'method' in m && m.method === 'notifications/subscriptions/acknowledged')).toBe(true));
    const rejected = vi.fn();
    f.receive(
        { jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params: { _meta: { [PROTOCOL_VERSION_META_KEY]: '2099-01-01' } } },
        { onMessageProcessed: rejected }
    );
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce());
    expect(original).not.toHaveBeenCalled();
    const duplicate = vi.fn();
    f.receive({ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params }, { onMessageProcessed: duplicate });
    await vi.waitFor(() => expect(duplicate).toHaveBeenCalledOnce());
    expect(original).not.toHaveBeenCalled();
    f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
    await vi.waitFor(() => expect(original).toHaveBeenCalledOnce());
    await f.handle.close();
});

test.each([false, true])('listen teardown joins held acknowledgement and terminal transmission (ack fails: %s)', async failAck => {
    const f = fixture(() => new McpServer({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } }));
    const opened = vi.fn();
    f.receive({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: envelope } }, { onMessageProcessed: opened });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const ack = deferred();
    const terminal = deferred();
    const complete = vi.fn();
    const written: JSONRPCMessage[] = [];
    f.wire.send = vi.fn(message => {
        written.push(message);
        if ('method' in message && message.method === 'notifications/subscriptions/acknowledged') {
            return ack.promise.then(() => {
                if (failAck) throw new Error('ack failed during close');
            });
        }
        return terminal.promise;
    });
    f.receive(
        {
            jsonrpc: '2.0',
            id: 2,
            method: 'subscriptions/listen',
            params: { _meta: envelope, notifications: { tools: { listChanged: true } } }
        },
        { onMessageProcessed: complete }
    );
    await vi.waitFor(() => expect(written.length).toBe(1));
    const close = f.handle.close();
    await vi.waitFor(() => expect(written.length).toBe(2));
    expect(vi.mocked(f.wire.send).mock.calls.map(([, options]) => options)).toEqual([
        { waitForWriteCallback: true },
        { waitForWriteCallback: true }
    ]);
    expect(complete).not.toHaveBeenCalled();
    ack.resolve();
    await nextTurn();
    expect(complete).not.toHaveBeenCalled();
    terminal.resolve();
    await close;
    expect(complete).toHaveBeenCalledOnce();
});

test('cancelled listeners retain already-started routed notification writes', async () => {
    let server!: McpServer;
    const f = fixture(() => {
        server = new McpServer({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } });
        return server;
    });
    const opened = vi.fn();
    f.receive({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: envelope } }, { onMessageProcessed: opened });
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const a = vi.fn(),
        b = vi.fn();
    const params = { _meta: envelope, notifications: { toolsListChanged: true } };
    f.receive({ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params }, { onMessageProcessed: a });
    f.receive({ jsonrpc: '2.0', id: 3, method: 'subscriptions/listen', params }, { onMessageProcessed: b });
    await vi.waitFor(() =>
        expect(f.sent.filter(m => 'method' in m && m.method === 'notifications/subscriptions/acknowledged')).toHaveLength(2)
    );
    const heldA = deferred(),
        heldB = deferred();
    const written: number[] = [];
    f.wire.send = vi.fn(async message => {
        if ('method' in message && message.method === 'notifications/tools/list_changed') {
            const id = message.params!._meta!['io.modelcontextprotocol/subscriptionId'] as number;
            written.push(id);
            await (id === 2 ? heldA : heldB).promise;
        }
    });
    server.sendToolListChanged();
    await vi.waitFor(() => expect(written).toEqual([2, 3]));
    f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
    await Promise.resolve();
    expect(a).not.toHaveBeenCalled();
    heldA.resolve();
    await vi.waitFor(() => expect(a).toHaveBeenCalledOnce());
    f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
    await Promise.resolve();
    expect(b).not.toHaveBeenCalled();
    heldB.resolve();
    await vi.waitFor(() => expect(b).toHaveBeenCalledOnce());
    server.sendToolListChanged();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(written).toEqual([2, 3]);
    await f.handle.close();
});

test('listen acknowledgement precedes changes from an already-running handler', async () => {
    const entered = deferred();
    const held = deferred();
    const complete = vi.fn();
    const f = fixture(() => {
        const server = new McpServer({ name: 'test', version: '1' });
        server.registerTool('notify', { inputSchema: z.object({}) }, async () => {
            entered.resolve();
            await held.promise;
            await server.server.sendToolListChanged();
            return { content: [] };
        });
        return server;
    });
    try {
        const opened = vi.fn();
        f.receive({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope } }, { onMessageProcessed: opened });
        await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
        f.receive(
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'notify', arguments: {}, _meta: envelope } },
            { onMessageProcessed: complete }
        );
        await entered.promise;
        await nextTurn();
        held.resolve();
        f.receive({
            jsonrpc: '2.0',
            id: 3,
            method: 'subscriptions/listen',
            params: { _meta: envelope, notifications: { toolsListChanged: true } }
        });
        await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
        expect(f.sent.filter(m => 'method' in m).map(m => m.method)).toEqual([
            'notifications/subscriptions/acknowledged',
            'notifications/tools/list_changed'
        ]);
    } finally {
        held.resolve();
        await f.handle.close();
    }
});

test('listen completion waits for an acknowledgement whose send closes the wire synchronously', async () => {
    const write = deferred();
    const complete = vi.fn();
    const f = fixture(() => new McpServer({ name: 'test', version: '1' }));
    try {
        f.wire.send = vi.fn(() => {
            f.wire.onclose!();
            return write.promise;
        });
        f.receive(
            {
                jsonrpc: '2.0',
                id: 1,
                method: 'subscriptions/listen',
                params: { _meta: envelope, notifications: {} }
            },
            { onMessageProcessed: complete }
        );
        await nextTurn();
        expect(f.wire.send).toHaveBeenCalledOnce();
        expect(complete).not.toHaveBeenCalled();
        write.resolve();
        await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    } finally {
        write.resolve();
        await f.handle.close();
    }
});

test.each([false, true])('listen teardown does not block unrelated cancellation (completion observer: %s)', async observe => {
    const entered = deferred();
    const held = deferred();
    const write = deferred();
    const writing = deferred();
    const complete = vi.fn();
    let signal!: AbortSignal;
    let server!: McpServer;
    const f = fixture(() => {
        server = new McpServer({ name: 'test', version: '1' });
        server.registerTool('work', { inputSchema: z.object({}) }, async (_args, ctx) => {
            signal = ctx.mcpReq.signal;
            entered.resolve();
            await held.promise;
            return { content: [] };
        });
        return server;
    });
    try {
        f.receive(
            {
                jsonrpc: '2.0',
                id: 1,
                method: 'subscriptions/listen',
                params: { _meta: envelope, notifications: { toolsListChanged: true } }
            },
            observe ? { onMessageProcessed: complete } : undefined
        );
        await vi.waitFor(() =>
            expect(f.sent.some(m => 'method' in m && m.method === 'notifications/subscriptions/acknowledged')).toBe(true)
        );
        f.receive({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'work', arguments: {}, _meta: envelope } });
        await entered.promise;
        await nextTurn();
        const send = f.wire.send;
        f.wire.send = vi.fn(message => {
            if ('method' in message && message.method === 'notifications/tools/list_changed') {
                writing.resolve();
                return write.promise;
            }
            return send(message);
        });
        const notification = server.server.sendToolListChanged();
        await writing.promise;
        f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
        f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        expect(complete).not.toHaveBeenCalled();
        write.resolve();
        await notification;
        if (observe) await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    } finally {
        write.resolve();
        held.resolve();
        await f.handle.close();
    }
});

test('failed listen acknowledgement frees the only subscription slot', async () => {
    const f = fixture(() => new McpServer({ name: 'test', version: '1' }), 1);
    const complete = vi.fn();
    const params = { _meta: envelope, notifications: {} };
    vi.mocked(f.wire.send).mockRejectedValueOnce(new Error('ack failed'));
    try {
        f.receive({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params }, { onMessageProcessed: complete });
        await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
        f.receive({ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params });
        await vi.waitFor(() => expect(f.sent[0]).toMatchObject({ method: 'notifications/subscriptions/acknowledged' }));
    } finally {
        await f.handle.close();
    }
});

test('held listen acknowledgement allows unrelated cancellation through the inbound pump', async () => {
    const ack = deferred();
    const entered = deferred();
    const held = deferred();
    let signal!: AbortSignal;
    const f = fixture(() => {
        const server = new McpServer({ name: 'test', version: '1' });
        server.registerTool('work', { inputSchema: z.object({}) }, async (_args, ctx) => {
            signal = ctx.mcpReq.signal;
            entered.resolve();
            await held.promise;
            return { content: [] };
        });
        return server;
    });
    try {
        f.receive({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'work', arguments: {}, _meta: envelope } });
        await entered.promise;
        vi.mocked(f.wire.send).mockImplementationOnce(() => ack.promise);
        const complete = vi.fn();
        f.receive(
            { jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params: { _meta: envelope, notifications: {} } },
            { onMessageProcessed: complete }
        );
        f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        expect(complete).not.toHaveBeenCalled();
    } finally {
        ack.resolve();
        held.resolve();
        await f.handle.close();
    }
});

test.each([false, true])('routed writes follow listener and source completion ownership (observed source: %s)', async observedSource => {
    const server = new McpServer({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } });
    const f = fixture(() => server);
    const held = deferred();
    const listener = vi.fn();
    try {
        const params = { _meta: envelope, notifications: { toolsListChanged: true } };
        f.receive({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params });
        f.receive({ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params }, { onMessageProcessed: listener });
        await vi.waitFor(() => expect(f.sent).toHaveLength(2));
        expect(vi.mocked(f.wire.send).mock.calls.map(([, options]) => options)).toEqual([undefined, { waitForWriteCallback: true }]);
        const write = vi.fn<Transport['send']>(() => held.promise);
        f.wire.send = write;
        const returned = vi.fn();
        const sent = server.server
            .transport!.send(
                { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
                observedSource ? { waitForWriteCallback: true } : undefined
            )
            .then(returned);
        await nextTurn();
        expect(write.mock.calls.map(([, options]) => options)).toEqual([
            observedSource ? { waitForWriteCallback: true } : undefined,
            { waitForWriteCallback: true }
        ]);
        expect(returned).toHaveBeenCalledTimes(observedSource ? 0 : 1);
        f.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
        await nextTurn();
        expect(listener).not.toHaveBeenCalled();
        held.resolve();
        await sent;
        await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    } finally {
        held.resolve();
        await f.handle.close();
    }
});
