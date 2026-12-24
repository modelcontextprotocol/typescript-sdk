import type { EventOccurrence } from '@modelcontextprotocol/core/ext/events';
import {
    EventOccurrenceSchema,
    WEBHOOK_SUBSCRIPTION_ID_HEADER,
    WebhookControlBodySchema,
    WebhookVerificationBodySchema
} from '@modelcontextprotocol/core/ext/events';
import { ProtocolError } from '@modelcontextprotocol/core-internal';
import { EventsError, parseWebhookSecret, verifyWebhookSignature } from '@modelcontextprotocol/core-internal/ext/events';

/**
 * Where {@linkcode verifyWebhookRequest} finds the secrets that sign webhook
 * requests: the ones the subscribing client sent in `events/subscribe`, kept
 * where the receiver can read them.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface WebhookSecrets {
    /**
     * A subscription's secrets by `X-MCP-Subscription-Id`: its current one
     * and, during a rotation, its previous one; `undefined` for an id not
     * known yet.
     */
    forSubscription(id: string): readonly string[] | undefined | Promise<readonly string[] | undefined>;
    /** Secrets of subscribes still waiting for their id; a verification challenge is checked against these. */
    pending(): Iterable<string> | Promise<Iterable<string>>;
}

/**
 * What {@linkcode verifyWebhookRequest} made of a webhook request: a verified
 * event, `gap` or `terminated` body; a verification challenge it answered,
 * with the secret that signed it; or a rejection, with the response to send.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export type VerifiedWebhookRequest =
    | { readonly kind: 'event'; readonly subscriptionId: string; readonly webhookId: string; readonly event: EventOccurrence }
    | { readonly kind: 'gap'; readonly subscriptionId: string; readonly webhookId: string; readonly cursor: string | null }
    | { readonly kind: 'terminated'; readonly subscriptionId: string; readonly webhookId: string; readonly error: ProtocolError }
    | { readonly kind: 'verification'; readonly subscriptionId: string; readonly secret: string; readonly response: Response }
    | { readonly kind: 'rejected'; readonly response: Response };

const MAX_BODY_BYTES = 262_144;
const TIMESTAMP_TOLERANCE_SECONDS = 300;

// Keeps every byte (a BOM too) and refuses invalid UTF-8, so the text signs as the raw body does.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The bytes of a Standard Webhooks secret; TypeError for anything else.
export function keyOf(secret: string): Uint8Array {
    const key = parseWebhookSecret(secret);
    if (key === undefined) throw new TypeError('Not a Standard Webhooks secret (whsec_ and base64 of 24 to 64 bytes)');
    return key;
}

function rejected(status: number, headers?: Record<string, string>): VerifiedWebhookRequest {
    return { kind: 'rejected', response: new Response(null, { status, headers }) };
}

// The body as text; `undefined` once it is over the size cap. Throws on bytes that are not UTF-8.
async function readBody(request: Request): Promise<string | undefined> {
    if (request.body === null) return '';
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        size += chunk.value.byteLength;
        if (size > MAX_BODY_BYTES) {
            await reader.cancel();
            return undefined;
        }
        chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return decoder.decode(bytes);
}

// The JSON object `text` holds; `undefined` for anything else.
function jsonObject(text: string): object | undefined {
    try {
        const value: unknown = JSON.parse(text);
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
    } catch {
        return undefined;
    }
}

// A verified event, `gap` or `terminated` body; 400 for any other body.
function delivery(body: object, subscriptionId: string, webhookId: string): VerifiedWebhookRequest {
    if (!('type' in body)) {
        const occurrence = EventOccurrenceSchema.safeParse(body);
        return occurrence.success ? { kind: 'event', subscriptionId, webhookId, event: occurrence.data } : rejected(400);
    }
    const control = WebhookControlBodySchema.safeParse(body);
    if (!control.success) return rejected(400);
    const message = control.data;
    if (message.type === 'gap') return { kind: 'gap', subscriptionId, webhookId, cursor: message.cursor ?? null };
    if (message.type !== 'terminated') return rejected(400);
    const { code, message: text, data } = message.error;
    const error = ProtocolError.fromError(code, text, data);
    return { kind: 'terminated', subscriptionId, webhookId, error: EventsError.fromProtocolError(error) ?? error };
}

/**
 * Verifies one webhook request for a receiver that runs apart from the
 * subscribing client, such as a forward proxy or a serverless function,
 * with the checks the client's own webhook handler makes.
 *
 * The subscribing process makes each subscription's secret with
 * `generateWebhookSecret()`, stores it as pending where the receiver
 * can read it, sends it in `events/subscribe`, then stores it under the `id`
 * the subscribe returns (with the previous one while a refresh rotates it).
 * A verification body is checked against the id's own secrets, then each
 * pending one, and is answered with the challenge when one verifies; any
 * other body needs a signature by one of the id's own secrets.
 *
 * Send `response` for a `'verification'` or `'rejected'` result: `405` to
 * anything but POST, `413` to a body over 256 KiB, `400` to a missing header,
 * a timestamp more than 5 minutes off or a malformed body, `401` to a bad
 * signature, and `503` to a body other than a verification for an id
 * `forSubscription` does not know, which the server retries. For an
 * `'event'`, `'gap'` or `'terminated'` result, skip a `webhookId` already
 * handled, and answer `2xx` only once the delivery is persisted or forwarded;
 * a `terminated` error of an Events kind is an `EventsError`. Rejects with a
 * TypeError when a secret it tries is not a Standard Webhooks secret.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export async function verifyWebhookRequest(request: Request, secrets: WebhookSecrets): Promise<VerifiedWebhookRequest> {
    if (request.method !== 'POST') return rejected(405, { Allow: 'POST' });
    const webhookId = request.headers.get('webhook-id');
    const timestamp = request.headers.get('webhook-timestamp');
    const signature = request.headers.get('webhook-signature');
    const subscriptionId = request.headers.get(WEBHOOK_SUBSCRIPTION_ID_HEADER);
    if (webhookId === null || timestamp === null || signature === null || subscriptionId === null) return rejected(400);
    const seconds = /^\d+$/.test(timestamp) ? Number(timestamp) : Number.NaN;
    // Written so a timestamp that is not a number fails too.
    if (!(Math.abs(Math.floor(Date.now() / 1000) - seconds) <= TIMESTAMP_TOLERANCE_SECONDS)) return rejected(400);
    const raw = await readBody(request).catch(() => null);
    if (raw === undefined) return rejected(413);
    const body = raw === null ? undefined : jsonObject(raw);
    if (raw === null || body === undefined) return rejected(400);
    const verifies = (candidates: readonly string[]): Promise<boolean> =>
        verifyWebhookSignature(
            candidates.map(candidate => keyOf(candidate)),
            webhookId,
            seconds,
            raw,
            signature
        );

    if ('type' in body && body.type === 'verification') {
        const parsed = WebhookVerificationBodySchema.safeParse(body);
        if (!parsed.success) return rejected(400);
        // The id's own secrets first (a server that lost its verification asks again), then every pending one.
        const signer = async (candidates: Iterable<string>): Promise<string | undefined> => {
            for (const secret of candidates) if (await verifies([secret])) return secret;
            return undefined;
        };
        const secret = (await signer((await secrets.forSubscription(subscriptionId)) ?? [])) ?? (await signer(await secrets.pending()));
        if (secret === undefined) return rejected(401);
        return { kind: 'verification', subscriptionId, secret, response: Response.json({ challenge: parsed.data.challenge }) };
    }

    const own = await secrets.forSubscription(subscriptionId);
    if (own === undefined) return rejected(503);
    if (!(await verifies(own))) return rejected(401);
    return delivery(body, subscriptionId, webhookId);
}
