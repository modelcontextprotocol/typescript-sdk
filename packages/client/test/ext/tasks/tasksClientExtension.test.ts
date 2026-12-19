/**
 * `TasksClientExtension` against a scripted 2026-07-28 server: the
 * capability rides every request, `callTool` splits task handles from plain
 * results, and `waitFor` polls at the task's interval until terminal,
 * reporting `input_required` on the way.
 */
import type { JSONRPCMessage } from '@modelcontextprotocol/core-internal';
import { CLIENT_CAPABILITIES_META_KEY, InMemoryTransport } from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import type { ClientOptions } from '../../../src/client/client';
import { Client } from '../../../src/client/client';
import { TASKS_EXTENSION_ID, TasksClientExtension } from '../../../src/ext/tasks/index';

const MODERN = '2026-07-28';
const NOW = '2026-09-17T10:00:00.000Z';

type Snapshot = Record<string, unknown>;

/** A scripted server: a task whose `tasks/get` answers walk through `script`, one per poll. */
async function scriptedServer(script: Snapshot[], options?: ClientOptions) {
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const written: JSONRPCMessage[] = [];
    let polls = 0;
    serverTx.onmessage = message => {
        written.push(message);
        const request = message as { id?: number | string; method?: string; params?: { name?: string; taskId?: string } };
        if (request.id === undefined) return;
        const reply = (result: Snapshot) => void serverTx.send({ jsonrpc: '2.0', id: request.id as number, result });
        switch (request.method) {
            case 'server/discover': {
                reply({ resultType: 'complete', supportedVersions: [MODERN], capabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
                break;
            }
            case 'tools/call': {
                reply(
                    request.params?.name === 'slow'
                        ? {
                              resultType: 'task',
                              taskId: 't-1',
                              status: 'working',
                              createdAt: NOW,
                              lastUpdatedAt: NOW,
                              ttlMs: null,
                              pollIntervalMs: 5
                          }
                        : { resultType: 'complete', content: [{ type: 'text', text: 'fast' }] }
                );
                break;
            }
            case 'tasks/get': {
                const snapshot = script[Math.min(polls, script.length - 1)] ?? {};
                polls += 1;
                reply({
                    resultType: 'complete',
                    taskId: 't-1',
                    createdAt: NOW,
                    lastUpdatedAt: NOW,
                    ttlMs: null,
                    pollIntervalMs: 5,
                    ...snapshot
                });
                break;
            }
            case 'tasks/update':
            case 'tasks/cancel': {
                reply({ resultType: 'complete' });
                break;
            }
            default: {
                reply({ resultType: 'complete' });
            }
        }
    };
    await serverTx.start();
    const tasks = new TasksClientExtension();
    const client = new Client({ name: 'c', version: '1' }, { versionNegotiation: { mode: 'auto' }, extensions: [tasks], ...options });
    await client.connect(clientTx);
    return { client, tasks, written, pollCount: () => polls };
}

const methodsWritten = (written: JSONRPCMessage[]) => written.map(message => (message as { method?: string }).method).filter(Boolean);

describe('TasksClientExtension', () => {
    it('is bound to one client and refuses use before setup', async () => {
        const tasks = new TasksClientExtension();
        await expect(tasks.get('t-1')).rejects.toThrow(/not set up/);
        new Client({ name: 'a', version: '1' }, { extensions: [tasks] });
        expect(() => new Client({ name: 'b', version: '1' }, { extensions: [tasks] })).toThrow(/already set up/);
    });

    it('declares the extension on every request and splits task handles from plain results', async () => {
        const { client, tasks, written } = await scriptedServer([]);
        const plain = await tasks.callTool({ name: 'fast', arguments: {} });
        expect(plain).toEqual({ kind: 'result', result: { content: [{ type: 'text', text: 'fast' }] } });
        const slow = await tasks.callTool({ name: 'slow', arguments: {} });
        expect(slow.kind === 'task' && slow.task).toMatchObject({
            resultType: 'task',
            taskId: 't-1',
            status: 'working',
            pollIntervalMs: 5
        });
        const call = written.find(message => (message as { method?: string }).method === 'tools/call') as {
            params: { _meta: Record<string, unknown> };
        };
        expect(call.params._meta[CLIENT_CAPABILITIES_META_KEY]).toEqual({ extensions: { [TASKS_EXTENSION_ID]: {} } });
        await client.close();
    });

    it('rejects a malformed tool result from a 2025-11-25 server, as client.callTool does', async () => {
        const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
        serverTx.onmessage = message => {
            const { id, method } = message as { id?: number; method?: string };
            if (id === undefined) return;
            const initialized = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } };
            void serverTx.send({ jsonrpc: '2.0', id, result: method === 'initialize' ? initialized : { content: 'hi' } });
        };
        const tasks = new TasksClientExtension();
        const client = new Client({ name: 'c', version: '1' }, { extensions: [tasks] });
        await client.connect(clientTx);
        await expect(tasks.callTool({ name: 'fast' })).rejects.toThrow(/Invalid result/);
        await client.close();
    });

    it('waitFor polls at the task interval, reports input_required, and resolves on the terminal snapshot', async () => {
        const { client, tasks, pollCount } = await scriptedServer([
            { status: 'working', statusMessage: 'starting' },
            {
                status: 'input_required',
                inputRequests: {
                    q: {
                        method: 'elicitation/create',
                        params: { message: '?', mode: 'form', requestedSchema: { type: 'object', properties: {} } }
                    }
                }
            },
            { status: 'completed', result: { content: [{ type: 'text', text: 'done' }] } }
        ]);
        const seen: string[] = [];
        const done = await tasks.waitFor('t-1', {
            onUpdate: task => {
                seen.push(task.status);
                if (task.status === 'input_required') void tasks.update('t-1', { q: { action: 'accept' } });
            }
        });
        expect(seen).toEqual(['working', 'input_required', 'completed']);
        expect(done).toMatchObject({ status: 'completed', result: { content: [{ type: 'text', text: 'done' }] } });
        expect(pollCount()).toBe(3);
        await client.close();
    });

    it('waitFor awaits onUpdate before polling again, so an input request is answered once', async () => {
        const ask = {
            q: { method: 'elicitation/create', params: { message: '?', mode: 'form', requestedSchema: { type: 'object', properties: {} } } }
        };
        const { client, tasks, written } = await scriptedServer([
            { status: 'input_required', inputRequests: ask },
            { status: 'completed', result: { content: [] } }
        ]);
        let prompts = 0;
        await tasks.waitFor('t-1', {
            onUpdate: async task => {
                if (task.status !== 'input_required') return;
                prompts += 1;
                await new Promise(resolve => setTimeout(resolve, 30));
                await tasks.update('t-1', { q: { action: 'accept' } });
            }
        });
        expect(prompts).toBe(1);
        expect(methodsWritten(written).filter(method => method === 'tasks/get')).toHaveLength(2);

        const failing = await scriptedServer([{ status: 'working' }]);
        await expect(
            failing.tasks.waitFor('t-1', {
                onUpdate: async () => {
                    throw new Error('ui closed');
                }
            })
        ).rejects.toThrow('ui closed');
        await failing.client.close();
        await client.close();
    });

    it('waitFor stops on abort without touching the task; cancel is an explicit call', async () => {
        const { client, tasks, written } = await scriptedServer([{ status: 'working' }]);
        const controller = new AbortController();
        const waiting = tasks.waitFor('t-1', { signal: controller.signal, pollIntervalMs: 1000 });
        await new Promise(resolve => setTimeout(resolve, 10));
        controller.abort(new Error('stop polling'));
        await expect(waiting).rejects.toThrow('stop polling');
        expect(methodsWritten(written)).not.toContain('tasks/cancel');
        await tasks.cancel('t-1');
        expect(methodsWritten(written)).toContain('tasks/cancel');
        await client.close();
    });

    it('waitFor waits out a pollIntervalMs longer than setTimeout takes', async () => {
        const { client, tasks, pollCount } = await scriptedServer([{ status: 'working', pollIntervalMs: 2_147_483_648 }]);
        const controller = new AbortController();
        const waiting = tasks.waitFor('t-1', { signal: controller.signal });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(pollCount()).toBe(1);
        controller.abort(new Error('stop polling'));
        await expect(waiting).rejects.toThrow('stop polling');
        await client.close();
    });

    const counted = (name: string) => ({
        name,
        inputSchema: { type: 'object' as const },
        outputSchema: { type: 'object' as const, properties: { n: { type: 'number' as const } }, required: ['n'] }
    });

    it('checks an immediate result against the tool outputSchema, as client.callTool does', async () => {
        const { client, tasks } = await scriptedServer([]);
        // The scripted `fast` result carries no structuredContent.
        await expect(tasks.callTool({ name: 'fast', arguments: {} }, { toolDefinition: counted('fast') })).rejects.toThrow(
            /has an output schema but did not return structured content/
        );
        await client.close();
    });

    it('checks the final result of a task even when it carries resultType input_required', async () => {
        const { client, tasks } = await scriptedServer([
            { status: 'completed', result: { resultType: 'input_required', content: [], structuredContent: { n: 'one' } } }
        ]);
        await tasks.callTool({ name: 'slow', arguments: {} }, { toolDefinition: counted('slow') });
        await expect(tasks.waitFor('t-1')).rejects.toThrow(/output schema/);
        await client.close();
    });

    it('checks the final result of a task it started against the tool outputSchema', async () => {
        const bad = await scriptedServer([{ status: 'completed', result: { content: [], structuredContent: { n: 'one' } } }]);
        const started = await bad.tasks.callTool({ name: 'slow', arguments: {} }, { toolDefinition: counted('slow') });
        expect(started.kind).toBe('task');
        await expect(bad.tasks.waitFor('t-1')).rejects.toThrow(/does not match the tool's output schema/);
        // The same task read by an instance that did not start it is not checked: the tool is unknown there.
        await bad.client.close();

        const good = await scriptedServer([{ status: 'completed', result: { content: [], structuredContent: { n: 1 } } }]);
        await good.tasks.callTool({ name: 'slow', arguments: {} }, { toolDefinition: counted('slow') });
        const done = await good.tasks.waitFor('t-1');
        expect(done.status === 'completed' && done.result).toMatchObject({ structuredContent: { n: 1 } });
        await good.client.close();
    });

    it('still checks the final result of a task that completes after tasks/cancel', async () => {
        const { client, tasks } = await scriptedServer([{ status: 'completed', result: { content: [], structuredContent: { n: 'one' } } }]);
        await tasks.callTool({ name: 'slow', arguments: {} }, { toolDefinition: counted('slow') });
        await tasks.cancel('t-1');
        await expect(tasks.get('t-1')).rejects.toThrow(/does not match the tool's output schema/);
        await client.close();
    });

    it('refuses a failed task whose error is not a JSON-RPC error object', async () => {
        const { client, tasks } = await scriptedServer([{ status: 'failed', error: { reason: 'nope' } }]);
        await expect(tasks.get('t-1')).rejects.toThrow();
        await client.close();
    });
});

describe('client.callTool on a task', () => {
    const slow = { name: 'slow' };
    const asking = { status: 'input_required', inputRequests: { q: { method: 'roots/list' } } };

    it('answers a repeated input request once', async () => {
        const { client, written } = await scriptedServer([asking, asking, { status: 'completed', result: { content: [] } }], {
            capabilities: { roots: {} }
        });
        client.setRequestHandler('roots/list', () => ({ roots: [] }));
        expect(await client.callTool(slow)).toEqual({ content: [] });
        expect(methodsWritten(written).filter(method => method === 'tasks/update')).toHaveLength(1);
    });

    it.each([
        ['boom', { status: 'failed', error: { code: -32_000, message: 'boom' } }],
        ['was cancelled', { status: 'cancelled' }],
        ['Invalid result', { status: 'completed', result: { content: 'nope' } }],
        ['autoFulfill', asking]
    ])('rejects with %s', async (message, snapshot) => {
        const { client } = await scriptedServer([snapshot], { inputRequired: { autoFulfill: false } });
        await expect(client.callTool(slow)).rejects.toThrow(message);
    });

    it.each([() => ({ signal: AbortSignal.timeout(20) }), () => ({ maxTotalTimeout: 20 })])(
        'cancels the task when the caller gives up (%#)',
        async options => {
            const { client, written } = await scriptedServer([{ status: 'working' }]);
            await expect(client.callTool(slow, options())).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
            expect(methodsWritten(written)).toContain('tasks/cancel');
        }
    );

    it('does not run the tool again when its task fails with a header mismatch', async () => {
        const { client, written } = await scriptedServer([{ status: 'failed', error: { code: -32_020, message: 'upstream' } }]);
        await expect(client.callTool(slow, { timeout: 500 })).rejects.toMatchObject({ code: -32_603, message: 'upstream' });
        expect(methodsWritten(written).filter(method => method === 'tools/call')).toHaveLength(1);
    });

    it('stops answering after inputRequired.maxRounds', async () => {
        const script = ['a', 'a', 'b', 'c'].map(key => ({ ...asking, inputRequests: { [key]: { method: 'roots/list' } } }));
        const { client, written } = await scriptedServer(script, { capabilities: { roots: {} }, inputRequired: { maxRounds: 2 } });
        client.setRequestHandler('roots/list', () => ({ roots: [] }));
        await expect(client.callTool(slow)).rejects.toMatchObject({ code: 'INPUT_REQUIRED_ROUNDS_EXCEEDED' });
        expect(methodsWritten(written).filter(method => method === 'tasks/update')).toHaveLength(2);
    });

    it('stops waiting when the client closes', async () => {
        const { client } = await scriptedServer([{ status: 'working', pollIntervalMs: 60_000 }]);
        setTimeout(() => void client.close(), 20);
        await expect(client.callTool(slow)).rejects.toThrow('Connection closed');
    });
});
