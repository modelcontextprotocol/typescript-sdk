import type { EventOccurrence } from '@modelcontextprotocol/core/ext/events';
import type { ProtocolError } from '@modelcontextprotocol/core-internal';

import type { VerifiedWebhookRequest, WebhookSecrets } from './webhookRequest';
import { keyOf, verifyWebhookRequest } from './webhookRequest';

// Where the receiver routes one subscription's deliveries.
export interface WebhookSink {
    // Whether to refuse an event now, every loop it goes to having fallen behind; asked once per event POST it would route, so it may report what refusing can lose.
    refuses(): boolean;
    event(occurrence: EventOccurrence): void;
    gap(cursor: string | null): void;
    // An Events kind arrives as `EventsError`.
    terminated(error: ProtocolError): void;
}

const DEDUPE_WINDOW = 1000;

function status(code: number): Response {
    return new Response(null, { status: code });
}

// One client's webhook endpoint (SEP-3415 #webhook-security): verifies Standard Webhooks signatures, answers the verification challenge, and routes deliveries by `X-MCP-Subscription-Id`.
export class WebhookReceiver {
    // Secrets of subscriptions whose id is not known yet.
    readonly #pending = new Set<{ secret: string; key: Uint8Array; onBind(id: string): void }>();
    // By subscription id: its secret, and where its deliveries go once bound.
    readonly #bound = new Map<string, { secret: string; key: Uint8Array; sink?: WebhookSink }>();
    // The last 1 000 `webhook-id`s delivered, oldest first.
    readonly #seen = new Set<string>();
    // The secrets above, as `verifyWebhookRequest` reads them.
    readonly #secrets: WebhookSecrets = {
        forSubscription: id => {
            const bound = this.#bound.get(id);
            return bound === undefined ? undefined : [bound.secret];
        },
        pending: () => [...this.#pending].map(entry => entry.secret)
    };

    // Answers a verification signed with `secret` for an id not bound yet, then calls `onBind` with that id; the returned function withdraws the secret.
    registerPending(secret: string, onBind: (id: string) => void): () => void {
        const entry = { secret, key: keyOf(secret), onBind };
        this.#pending.add(entry);
        return () => void this.#pending.delete(entry);
    }

    // Whether a subscription, pending or bound, already signs with `secret`.
    holds(secret: string): boolean {
        const key = keyOf(secret);
        const same = (other: Uint8Array): boolean => other.length === key.length && other.every((byte, index) => byte === key[index]);
        return [...this.#pending].some(entry => same(entry.key)) || [...this.#bound.values()].some(entry => same(entry.key));
    }

    // Routes deliveries for `id`, signed with `secret`, to `sink`.
    bind(id: string, secret: string, sink: WebhookSink): void {
        this.#bound.set(id, { secret, key: keyOf(secret), sink });
    }

    // Stops routing `id` to `sink`, answering its deliveries 503 from now on; a binding another sink has taken over stays.
    forget(id: string, sink: WebhookSink): void {
        if (this.#bound.get(id)?.sink === sink) this.#bound.delete(id);
    }

    async handle(request: Request): Promise<Response> {
        const verified = await verifyWebhookRequest(request, this.#secrets);
        if (verified.kind === 'rejected') return verified.response;
        if (verified.kind === 'verification') return this.#verification(verified);

        const target = this.#bound.get(verified.subscriptionId);
        if (target?.sink === undefined) return status(503);
        if (this.#seen.has(verified.webhookId)) return status(200);
        // An event the subscription refuses is not remembered, so the server retries it; control bodies always go through.
        if (verified.kind === 'event' && target.sink.refuses()) return status(503);
        this.#remember(verified.webhookId);
        if (verified.kind === 'event') target.sink.event(verified.event);
        else if (verified.kind === 'gap') target.sink.gap(verified.cursor);
        else target.sink.terminated(verified.error);
        return status(200);
    }

    // Answers a challenge the id's own secret signed (a server that lost its verification asks again); one a pending secret signed first binds the id to it.
    #verification({ subscriptionId: id, secret, response }: Extract<VerifiedWebhookRequest, { kind: 'verification' }>): Response {
        if (this.#bound.get(id)?.secret === secret) return response;
        const entry = [...this.#pending].find(candidate => candidate.secret === secret);
        // Withdrawn while the signature was checked.
        if (entry === undefined) return status(401);
        // Claimed in the same turn it was found, so no other challenge can claim it too.
        this.#pending.delete(entry);
        this.#bound.set(id, { ...this.#bound.get(id), secret, key: entry.key });
        entry.onBind(id);
        return response;
    }

    #remember(webhookId: string): void {
        this.#seen.add(webhookId);
        if (this.#seen.size > DEDUPE_WINDOW) this.#seen.delete(this.#seen.values().next().value!);
    }
}
