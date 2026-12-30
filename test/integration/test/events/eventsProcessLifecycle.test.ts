/**
 * Webhook delivery from server instances that run as separate Node processes
 * under the lifecycle a serverless host imposes: each invocation ends with the
 * process frozen (`SIGSTOP`), the next one thaws it (`SIGCONT`), and the host
 * may recycle it (`SIGKILL`) and start a new one. The instances share one
 * webhook store with the MCP endpoint that takes the subscriptions: this
 * process holds it and serves it to them over IPC. A receiver built on
 * `verifyWebhookRequest` records what arrives.
 */
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { generateWebhookSecret, verifyWebhookRequest } from '@modelcontextprotocol/client/ext/events';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { WebhookRedelivery, WebhookSubscriptionRecord } from '@modelcontextprotocol/server/ext/events';
import { EventsExtension, InMemoryWebhookSubscriptionStore } from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';
import { listenOnRandomPort } from '@modelcontextprotocol/test-helpers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';

import type { Call, ChildMessage, EventName, Invoke, ParentMessage } from '../__fixtures__/eventsInstanceProcess';
import { registerEventTypes } from '../__fixtures__/eventsInstanceProcess';

const FIXTURES_DIR = path.resolve(__dirname, '../__fixtures__');
// Store calls are answered this late, so a store read cannot finish in the instant between `done` and the freeze.
const STORE_LATENCY_MS = 25;
const Subscribed = z.looseObject({ id: z.string() });

type DeliveryKind = 'event' | 'gap' | 'terminated';
// The status the receiver answers the `attempt`th POST of a `webhook-id` with.
type Respond = (webhookId: string, attempt: number, kind: DeliveryKind) => number;

// A POST the receiver answered, other than a verification challenge.
interface Received {
    kind: DeliveryKind | 'rejected';
    // An event's type, or the type of the subscription a control body is for.
    name?: string;
    // An event's `data.n`.
    n?: unknown;
    webhookId?: string;
    cursor?: string | null;
    status: number;
    // When the POST arrived.
    at: number;
}

interface Receiver {
    readonly origin: string;
    readonly received: Received[];
    // Secrets of subscribes still waiting for their id.
    readonly pending: Set<string>;
    // Stores a subscribe's secret and event type under the id it returned; a URL already verified gets no new challenge.
    subscribed(id: string, secret: string, name: string): void;
    respond: Respond;
    close(): Promise<void>;
}

interface Instance {
    // Thaws the instance (or starts one), runs the invocation, and freezes it once `done` arrives.
    invoke(invocation: Omit<Invoke, 'op' | 'id'>): Promise<void>;
    thaw(): void;
    // Kills the instance; the next invocation starts a new one.
    recycle(): void;
}

// One process of an instance, and its invocations waiting for `done`.
interface Running {
    readonly child: ChildProcess;
    frozen: boolean;
    readonly invocations: Map<number, { resolve: () => void; reject: (error: Error) => void }>;
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// The subscriber's webhook receiver on loopback.
async function startReceiver(): Promise<Receiver> {
    const secrets = new Map<string, string>();
    const attempts = new Map<string, number>();
    const received: Received[] = [];
    const pending = new Set<string>();
    const names = new Map<string, string>();

    const handle = async (request: Request, at: number): Promise<Response> => {
        const verified = await verifyWebhookRequest(request, {
            forSubscription: id => (secrets.has(id) ? [secrets.get(id)!] : undefined),
            pending: () => pending
        });
        if (verified.kind === 'verification') {
            bind(verified.subscriptionId, verified.secret);
            return verified.response;
        }
        if (verified.kind === 'rejected') {
            received.push({ kind: 'rejected', status: verified.response.status, at });
            return verified.response;
        }
        const { kind, webhookId, subscriptionId } = verified;
        const attempt = (attempts.get(webhookId) ?? 0) + 1;
        attempts.set(webhookId, attempt);
        const status = receiver.respond(webhookId, attempt, kind);
        const detail =
            kind === 'event'
                ? { name: verified.event.name, n: verified.event.data.n, cursor: verified.event.cursor }
                : { name: names.get(subscriptionId), ...(kind === 'gap' && { cursor: verified.cursor }) };
        received.push({ kind, ...detail, webhookId, status, at });
        return new Response(null, { status });
    };
    const bind = (id: string, secret: string) => {
        secrets.set(id, secret);
        pending.delete(secret);
    };

    const server = createServer(async (req, res) => {
        const at = Date.now();
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const headers = Object.entries(req.headers).flatMap(([key, value]) =>
            typeof value === 'string' ? [[key, value] as [string, string]] : []
        );
        const response = await handle(
            new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body: Buffer.concat(chunks) }),
            at
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
    });
    const url = await listenOnRandomPort(server);
    const receiver: Receiver = {
        origin: url.origin,
        received,
        pending,
        subscribed: (id, secret, name) => {
            bind(id, secret);
            names.set(id, name);
        },
        respond: () => 200,
        close: async () => {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    };
    return receiver;
}

// Windows has no SIGSTOP.
describe.skipIf(process.platform === 'win32')('webhook delivery across frozen, thawed and recycled processes', { timeout: 20_000 }, () => {
    let store: InMemoryWebhookSubscriptionStore;
    // What the instances handed to webhookRetryQueue.
    let queue: WebhookRedelivery[];
    let receiver: Receiver;
    let client: Client;
    let closeEndpoint: () => Promise<void>;
    const children = new Set<ChildProcess>();

    beforeEach(async () => {
        store = new InMemoryWebhookSubscriptionStore();
        queue = [];
        receiver = await startReceiver();
        const events = new EventsExtension({
            webhookTtlMs: 60_000,
            webhookSender: nodeWebhookSender(),
            trustedOrigins: [receiver.origin],
            getPrincipal: () => 'tenant',
            webhookStore: store
        });
        registerEventTypes(events);
        const handler = createMcpHandler(() => new McpServer({ name: 'events-endpoint', version: '1.0.0' }, { extensions: [events] }));
        const server = createServer(toNodeHandler(handler));
        const url = await listenOnRandomPort(server);
        client = new Client({ name: 'events-subscriber', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
        await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
        closeEndpoint = async () => {
            await client.close();
            await handler.close();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        };
    });

    afterEach(async () => {
        // SIGKILL ends a frozen process too.
        await Promise.all(
            [...children].map(child => {
                const exited = child.exitCode !== null || child.signalCode !== null;
                child.kill('SIGKILL');
                return exited ? undefined : new Promise(resolve => child.once('exit', resolve));
            })
        );
        children.clear();
        await closeEndpoint();
        await receiver.close();
    });

    // A webhook subscription to `name` through the endpoint, its secret registered as pending with the receiver first.
    async function subscribe(name: EventName): Promise<string> {
        const secret = generateWebhookSecret();
        receiver.pending.add(secret);
        const { id } = await client.request(
            { method: 'events/subscribe', params: { name, delivery: { mode: 'webhook', url: `${receiver.origin}/hooks`, secret } } },
            Subscribed
        );
        receiver.subscribed(id, secret, name);
        return id;
    }

    // A child's call to the webhook store or the retry queue.
    async function answer(call: Call): Promise<unknown> {
        if (call.op === 'queue') {
            queue.push(call.redelivery);
            return undefined;
        }
        await delay(STORE_LATENCY_MS);
        switch (call.method) {
            case 'get': {
                return store.get(call.args[0]);
            }
            case 'put': {
                return store.put(call.args[0]);
            }
            case 'delete': {
                return store.delete(call.args[0]);
            }
            case 'listByName': {
                const records: WebhookSubscriptionRecord[] = [];
                for await (const record of store.listByName(call.args[0])) records.push(record);
                return records;
            }
        }
    }

    // A server instance whose processes get `retryDelays` as webhookRetryDelaysMs; one attempt per POST by default.
    function instance(retryDelays: readonly number[] = []): Instance {
        let current: Running | undefined;
        let nextId = 1;

        const start = () => {
            const child = spawn(process.execPath, ['--import', 'tsx', 'eventsInstanceProcess.ts'], {
                cwd: FIXTURES_DIR,
                stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
                env: { ...process.env, RECEIVER_ORIGIN: receiver.origin, RETRY_DELAYS: JSON.stringify(retryDelays) }
            });
            children.add(child);
            const running: Running = { child, frozen: false, invocations: new Map() };
            const { invocations } = running;
            child.on('message', (message: ChildMessage) => {
                if (message.op === 'done') {
                    // Frozen at once, as a host freezes a function when it returns.
                    child.kill('SIGSTOP');
                    running.frozen = true;
                    const invocation = invocations.get(message.id);
                    invocations.delete(message.id);
                    if (message.error === undefined) invocation?.resolve();
                    else invocation?.reject(new Error(message.error));
                    return;
                }
                void answer(message).then(value =>
                    // An instance killed meanwhile gets no answer.
                    child.send({ op: 'result', id: message.id, value } satisfies ParentMessage, () => {})
                );
            });
            child.once('exit', (code, signal) => {
                for (const { reject } of invocations.values()) reject(new Error(`the instance exited (${signal ?? code})`));
                invocations.clear();
            });
            return running;
        };

        const thaw = () => {
            if (current === undefined) return;
            current.child.kill('SIGCONT');
            current.frozen = false;
        };

        return {
            invoke: async invocation => {
                if (current === undefined) current = start();
                else if (current.frozen) thaw();
                const { child, invocations } = current;
                const id = nextId++;
                await new Promise<void>((resolve, reject) => {
                    invocations.set(id, { resolve, reject });
                    child.send({ op: 'invoke', id, ...invocation } satisfies ParentMessage);
                });
            },
            thaw,
            recycle: () => {
                current?.child.kill('SIGKILL');
                current = undefined;
            }
        };
    }

    const note = (n: number) => ({ name: 'note', n }) as const;
    const plain = (n: number) => ({ name: 'plain', n }) as const;
    const of = (name: EventName, from = 0) => receiver.received.slice(from).filter(entry => entry.name === name);

    it('without settled(), an emit is not sent while the instance is frozen, and goes out when a later invocation thaws it', async () => {
        await subscribe('note');
        const host = instance();
        await host.invoke({ emit: [note(1)], settle: false });
        await delay(300);
        expect(receiver.received).toEqual([]);

        const thawedAt = Date.now();
        await host.invoke({ settle: true });
        // The instance started after the subscription, so a gap follows its first delivery.
        expect(receiver.received).toMatchObject([
            { kind: 'event', name: 'note', n: 1, cursor: expect.any(String), status: 200 },
            { kind: 'gap', name: 'note', status: 200 }
        ]);
        expect(receiver.received[0]!.at).toBeGreaterThanOrEqual(thawedAt);
    });

    it('without settled(), an emit is lost when the instance is recycled', async () => {
        await subscribe('note');
        const host = instance();
        await host.invoke({ emit: [note(1)], settle: false });
        host.recycle();
        await delay(300);
        expect(receiver.received).toEqual([]);

        await host.invoke({ emit: [note(2)], settle: true });
        expect(receiver.received).toMatchObject([
            { kind: 'event', name: 'note', n: 2, status: 200 },
            { kind: 'gap', name: 'note', status: 200 }
        ]);
    });

    it('with settled(), an emit and its retry are done before the invocation ends', async () => {
        await subscribe('note');
        receiver.respond = (_webhookId, attempt, kind) => (kind === 'event' && attempt === 1 ? 503 : 200);
        await instance([100]).invoke({ emit: [note(1)], settle: true });
        const [first] = receiver.received;
        // The gap of a new instance follows the event's acknowledgement.
        expect(receiver.received).toMatchObject([
            { kind: 'event', name: 'note', n: 1, status: 503 },
            { kind: 'event', name: 'note', n: 1, webhookId: first!.webhookId, status: 200 },
            { kind: 'gap', name: 'note', status: 200 }
        ]);
    });

    it('settled() keeps a process with nothing else to run alive until its failed POST is retried', async () => {
        const id = await subscribe('plain');
        receiver.respond = (_webhookId, attempt) => (attempt === 1 ? 503 : 200);
        // No IPC channel: the script exits once nothing keeps its event loop running.
        const child = spawn(process.execPath, ['--import', 'tsx', 'eventsSettledProcess.ts'], {
            cwd: FIXTURES_DIR,
            stdio: ['ignore', 'pipe', 'inherit'],
            env: { ...process.env, RECORD: JSON.stringify(await store.get(id)) }
        });
        children.add(child);
        let stdout = '';
        child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
        const code = await new Promise(resolve => child.once('close', resolve));
        const [first] = receiver.received;
        expect(receiver.received).toMatchObject([
            { kind: 'event', name: 'plain', n: 1, status: 503 },
            { kind: 'event', name: 'plain', n: 1, webhookId: first!.webhookId, status: 200 }
        ]);
        expect([stdout, code]).toEqual(['settled\n', 0]);
    });

    it('a type with replay sends one gap per new instance; a type without replay sends none', async () => {
        await subscribe('note');
        await subscribe('plain');
        const host = instance();

        await host.invoke({ emit: [note(1), plain(1)], settle: true });
        expect(of('note')).toMatchObject([
            { kind: 'event', n: 1, cursor: expect.any(String), status: 200 },
            { kind: 'gap', status: 200 }
        ]);
        expect(of('plain')).toMatchObject([{ kind: 'event', n: 1, cursor: null, status: 200 }]);

        let mark = receiver.received.length;
        await host.invoke({ emit: [note(2), plain(2)], settle: true });
        expect(of('note', mark)).toMatchObject([{ kind: 'event', n: 2, cursor: expect.any(String), status: 200 }]);
        expect(of('plain', mark)).toMatchObject([{ kind: 'event', n: 2, cursor: null, status: 200 }]);

        mark = receiver.received.length;
        host.recycle();
        await host.invoke({ emit: [note(3), plain(3)], settle: true });
        expect(of('note', mark)).toMatchObject([
            { kind: 'event', n: 3, cursor: expect.any(String), status: 200 },
            { kind: 'gap', status: 200 }
        ]);
        expect(of('plain', mark)).toMatchObject([{ kind: 'event', n: 3, cursor: null, status: 200 }]);
        expect(receiver.received.filter(entry => entry.kind === 'rejected')).toEqual([]);
    });

    it('a POST that fails goes to the retry queue, and a new instance redelivers it under the same webhook-id', async () => {
        const subscriptionId = await subscribe('plain');
        receiver.respond = (_webhookId, attempt) => (attempt === 1 ? 503 : 200);
        const host = instance([100]);
        await host.invoke({ emit: [plain(1)], settle: true });
        expect(receiver.received).toMatchObject([{ kind: 'event', name: 'plain', n: 1, status: 503 }]);
        const [first] = receiver.received;
        expect(queue).toMatchObject([{ subscriptionId, webhookId: first!.webhookId, attempts: 1, delayMs: 100 }]);

        host.recycle();
        await host.invoke({ redeliver: queue[0], settle: false });
        expect(receiver.received).toMatchObject([
            { kind: 'event', name: 'plain', n: 1, status: 503 },
            { kind: 'event', name: 'plain', n: 1, webhookId: first!.webhookId, status: 200 }
        ]);
    });
});
