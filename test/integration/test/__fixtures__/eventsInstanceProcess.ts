/**
 * One server instance of `test/events/eventsProcessLifecycle.test.ts`: an
 * `EventsExtension` delivering webhooks with `nodeWebhookSender`, whose
 * webhook store and retry queue live in the parent and are reached over IPC.
 * The parent sends it invocations, and freezes, thaws and kills the process
 * between them. That suite also imports {@linkcode registerEventTypes} to
 * register the same event types on its MCP endpoint.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type {
    EmitOnlyEventHandle,
    WebhookRedelivery,
    WebhookSubscriptionRecord,
    WebhookSubscriptionStore
} from '@modelcontextprotocol/server/ext/events';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';
import * as z from 'zod/v4';

export type EventName = 'note' | 'plain';

// Parent to child: run one invocation, or answer a call the child made.
export interface Invoke {
    op: 'invoke';
    id: number;
    emit?: Array<{ name: EventName; n: number }>;
    settle: boolean;
    redeliver?: WebhookRedelivery;
}
export type ParentMessage = Invoke | { op: 'result'; id: number; value: unknown };

// A call the child makes to the parent: a webhook store method, or the retry queue.
export type Call =
    | { op: 'store'; method: 'get' | 'delete' | 'listByName'; args: [string] }
    | { op: 'store'; method: 'put'; args: [WebhookSubscriptionRecord] }
    | { op: 'queue'; redelivery: WebhookRedelivery };
// Child to parent: an invocation ended, or a call.
export type ChildMessage = { op: 'done'; id: number; error?: string } | (Call & { id: number });

// `note` replays (a new instance reports a gap), `plain` does not.
export function registerEventTypes(events: EventsExtension): Record<EventName, EmitOnlyEventHandle<{ n: number }>> {
    const payloadSchema = z.object({ n: z.number() });
    return {
        note: events.registerEvent('note', { emitOnly: true, payloadSchema }),
        plain: events.registerEvent('plain', { emitOnly: true, payloadSchema, replay: false })
    };
}

// Run as a script (not imported): serve the parent's invocations over IPC.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const send = (message: ChildMessage) => process.send!(message);
    const answers = new Map<number, (value: unknown) => void>();
    let nextCall = 1;
    const call = <T>(message: Call): Promise<T> =>
        new Promise(resolve => {
            const id = nextCall++;
            answers.set(id, resolve as (value: unknown) => void);
            send({ ...message, id });
        });

    const webhookStore: WebhookSubscriptionStore = {
        get: id => call({ op: 'store', method: 'get', args: [id] }),
        put: record => call({ op: 'store', method: 'put', args: [record] }),
        delete: id => call({ op: 'store', method: 'delete', args: [id] }),
        async *listByName(name) {
            yield* await call<WebhookSubscriptionRecord[]>({ op: 'store', method: 'listByName', args: [name] });
        }
    };
    const receiverOrigin = process.env.RECEIVER_ORIGIN!;
    const events = new EventsExtension({
        webhookTtlMs: 60_000,
        webhookSender: nodeWebhookSender(),
        trustedOrigins: [receiverOrigin],
        getPrincipal: () => 'tenant',
        webhookRetryDelaysMs: JSON.parse(process.env.RETRY_DELAYS!) as number[],
        webhookStore,
        webhookRetryQueue: redelivery => call({ op: 'queue', redelivery })
    });
    const types = registerEventTypes(events);

    const invoke = async ({ id, emit = [], settle, redeliver }: Invoke) => {
        try {
            for (const { name, n } of emit) await types[name].emit({ data: { n } });
            if (redeliver !== undefined) await events.redeliver(redeliver);
            if (settle) await events.settled();
            send({ op: 'done', id });
        } catch (error) {
            send({ op: 'done', id, error: String(error) });
        }
    };

    process.on('message', (message: ParentMessage) => {
        if (message.op === 'invoke') {
            void invoke(message);
            return;
        }
        answers.get(message.id)?.(message.value);
        answers.delete(message.id);
    });
}
