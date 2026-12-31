import { WEBHOOK_SUBSCRIPTION_ID_HEADER } from '@modelcontextprotocol/core/ext/events';
import { ProtocolError } from '@modelcontextprotocol/core-internal';
import { parseWebhookSecret, signWebhook } from '@modelcontextprotocol/core-internal/ext/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VerifiedWebhookRequest, WebhookSecrets } from '../../../src/ext/events/index';
import { EventsError, generateWebhookSecret, verifyWebhookRequest } from '../../../src/ext/events/index';
import { occurrence, WEBHOOK_URL, webhookPost } from './scripted';

/** Secrets by subscription id, and the pending ones. */
function secrets(bound: Record<string, readonly string[]>, pending: readonly string[] = []): WebhookSecrets {
    return { forSubscription: id => bound[id], pending: () => pending };
}

const now = () => Math.floor(Date.now() / 1000);

async function statusOf(request: Promise<Request>, stored: WebhookSecrets): Promise<number> {
    const result = await verifyWebhookRequest(await request, stored);
    return result.kind === 'rejected' || result.kind === 'verification' ? result.response.status : 200;
}

// A frozen clock, so a second does not tick over between signing and verifying.
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
});

describe('verifyWebhookRequest', () => {
    const secret = generateWebhookSecret();
    const stored = secrets({ sub_1: [secret] });

    it('verifies an event, naming its subscription and webhook-id', async () => {
        const event = { ...occurrence('e1'), cursor: 'c1' };
        const result = await verifyWebhookRequest(await webhookPost(event, secret, 'sub_1', { webhookId: 'msg_1' }), stored);
        expect(result).toEqual({ kind: 'event', subscriptionId: 'sub_1', webhookId: 'msg_1', event });
    });

    it('verifies gap bodies, with a cursor and with null', async () => {
        const gap = async (body: unknown) =>
            verifyWebhookRequest(await webhookPost(body, secret, 'sub_1', { webhookId: 'msg_gap_1' }), stored);
        expect(await gap({ type: 'gap', cursor: 'c9' })).toEqual({
            kind: 'gap',
            subscriptionId: 'sub_1',
            webhookId: 'msg_gap_1',
            cursor: 'c9'
        });
        expect(await gap({ type: 'gap', cursor: null })).toMatchObject({ kind: 'gap', cursor: null });
        expect(await gap({ type: 'gap' })).toMatchObject({ kind: 'gap', cursor: null });
    });

    it('verifies terminated bodies, an Events kind arriving as EventsError', async () => {
        const terminated = async (error: unknown) => {
            const result = await verifyWebhookRequest(await webhookPost({ type: 'terminated', error }, secret, 'sub_1'), stored);
            if (result.kind !== 'terminated') throw new Error(`expected terminated, got ${result.kind}`);
            return result.error;
        };
        const forbidden = await terminated({ code: -32_024, message: 'Forbidden', data: { reason: 'Access revoked' } });
        expect(forbidden).toBeInstanceOf(EventsError);
        expect(forbidden).toMatchObject({ kind: 'forbidden', data: { reason: 'Access revoked' } });
        const internal = await terminated({ code: -32_603, message: 'Internal error' });
        expect(internal).toBeInstanceOf(ProtocolError);
        expect(internal).not.toBeInstanceOf(EventsError);
    });

    describe('a verification challenge', () => {
        const challenge = { type: 'verification', challenge: 'nonce-1' };

        it('is answered by a pending secret, which it names', async () => {
            const pending = generateWebhookSecret();
            const result = await verifyWebhookRequest(
                await webhookPost(challenge, pending, 'sub_new'),
                secrets({}, [generateWebhookSecret(), pending])
            );
            expect(result).toMatchObject({ kind: 'verification', subscriptionId: 'sub_new', secret: pending });
            const { response } = result as Extract<VerifiedWebhookRequest, { kind: 'verification' }>;
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toBe('application/json');
            expect(await response.json()).toEqual({ challenge: 'nonce-1' });
        });

        it("is answered by the id's own secret before any pending one", async () => {
            const pending = vi.fn(() => [generateWebhookSecret()]);
            const result = await verifyWebhookRequest(await webhookPost(challenge, secret, 'sub_1'), {
                forSubscription: id => (id === 'sub_1' ? [secret] : undefined),
                pending
            });
            expect(result).toMatchObject({ kind: 'verification', subscriptionId: 'sub_1', secret });
            expect(pending).not.toHaveBeenCalled();
        });

        it('is refused with 401 when neither verifies, and 400 when malformed', async () => {
            const stranger = generateWebhookSecret();
            const pendingOnly = secrets({ sub_1: [secret] }, [generateWebhookSecret()]);
            expect(await statusOf(webhookPost(challenge, stranger, 'sub_1'), pendingOnly)).toBe(401);
            expect(await statusOf(webhookPost(challenge, stranger, 'sub_new'), pendingOnly)).toBe(401);
            expect(await statusOf(webhookPost({ type: 'verification' }, secret, 'sub_1'), pendingOnly)).toBe(400);
        });
    });

    it('rejects a request that is not a POST with 405 and Allow: POST', async () => {
        const result = await verifyWebhookRequest(new Request(WEBHOOK_URL, { method: 'GET' }), stored);
        expect(result.kind).toBe('rejected');
        const { response } = result as Extract<VerifiedWebhookRequest, { kind: 'rejected' }>;
        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('POST');
    });

    it('rejects missing headers, stale timestamps and bodies that are not a valid JSON object with 400', async () => {
        const event = occurrence('e1');
        for (const omit of ['webhook-id', 'webhook-timestamp', 'webhook-signature', WEBHOOK_SUBSCRIPTION_ID_HEADER]) {
            expect(await statusOf(webhookPost(event, secret, 'sub_1', { omit }), stored)).toBe(400);
        }
        expect(await statusOf(webhookPost(event, secret, 'sub_1', { timestamp: now() - 301 }), stored)).toBe(400);
        expect(await statusOf(webhookPost(event, secret, 'sub_1', { timestamp: now() + 301 }), stored)).toBe(400);
        expect(await statusOf(webhookPost(event, secret, 'sub_1', { timestamp: now() - 300 }), stored)).toBe(200);
        for (const body of ['not json', [], 42, null, { name: 'tick' }, { type: 'unknown' }, { type: 'terminated' }]) {
            expect(await statusOf(webhookPost(body, secret, 'sub_1'), stored)).toBe(400);
        }

        // Bytes that are not UTF-8.
        const signed = await webhookPost(event, secret, 'sub_1');
        const bytes = new Request(WEBHOOK_URL, { method: 'POST', headers: signed.headers, body: new Uint8Array([0x7b, 0xff, 0x7d]) });
        expect(await statusOf(Promise.resolve(bytes), stored)).toBe(400);
    });

    it('rejects a body over 256 KiB with 413', async () => {
        // A body of exactly the cap is accepted; one byte more is refused.
        const sized = (bytes: number) => {
            const base = JSON.stringify({ ...occurrence('e1'), data: { pad: '' } }).length;
            return { ...occurrence('e1'), data: { pad: 'x'.repeat(bytes - base) } };
        };
        expect(await statusOf(webhookPost(sized(262_145), secret, 'sub_1'), stored)).toBe(413);
        expect(await statusOf(webhookPost(sized(262_144), secret, 'sub_1'), stored)).toBe(200);
    });

    it('rejects an unknown subscription id with 503 and a bad signature with 401', async () => {
        const event = occurrence('e1');
        expect(await statusOf(webhookPost(event, secret, 'sub_unknown'), stored)).toBe(503);
        expect(await statusOf(webhookPost(event, generateWebhookSecret(), 'sub_1'), stored)).toBe(401);
        // A known id with no secrets verifies nothing.
        expect(await statusOf(webhookPost(event, secret, 'sub_1'), secrets({ sub_1: [] }))).toBe(401);
        // A pending secret does not verify a delivery.
        const pending = generateWebhookSecret();
        expect(await statusOf(webhookPost(event, pending, 'sub_1'), secrets({ sub_1: [secret] }, [pending]))).toBe(401);
    });

    it('verifies a signature by either secret during a rotation', async () => {
        const previous = generateWebhookSecret();
        const rotating = secrets({ sub_1: [secret, previous] });
        const event = occurrence('e1');
        expect(await statusOf(webhookPost(event, secret, 'sub_1'), rotating)).toBe(200);
        expect(await statusOf(webhookPost(event, previous, 'sub_1'), rotating)).toBe(200);
        expect(await statusOf(webhookPost(event, generateWebhookSecret(), 'sub_1'), rotating)).toBe(401);

        // The server signs with both while the rotation lasts.
        const raw = JSON.stringify(event);
        const signature = await signWebhook([parseWebhookSecret(previous)!, parseWebhookSecret(secret)!], 'msg_2', now(), raw);
        const headers = {
            'webhook-id': 'msg_2',
            'webhook-timestamp': String(now()),
            'webhook-signature': signature,
            [WEBHOOK_SUBSCRIPTION_ID_HEADER]: 'sub_1'
        };
        const dual = new Request(WEBHOOK_URL, { method: 'POST', headers, body: raw });
        expect(await verifyWebhookRequest(dual, secrets({ sub_1: [secret] }))).toMatchObject({ kind: 'event', webhookId: 'msg_2' });
    });

    it('reads secrets from async storage', async () => {
        const pending = generateWebhookSecret();
        const stored: WebhookSecrets = {
            forSubscription: async id => (id === 'sub_1' ? [secret] : undefined),
            pending: async () => new Set([pending])
        };
        const challenge = await verifyWebhookRequest(await webhookPost({ type: 'verification', challenge: 'n' }, pending, 'sub_2'), stored);
        expect(challenge).toMatchObject({ kind: 'verification', subscriptionId: 'sub_2', secret: pending });
        const event = await verifyWebhookRequest(await webhookPost(occurrence('e1'), secret, 'sub_1'), stored);
        expect(event).toMatchObject({ kind: 'event', subscriptionId: 'sub_1' });
        expect(await statusOf(webhookPost(occurrence('e1'), secret, 'sub_2'), stored)).toBe(503);
    });

    it('rejects with TypeError for a stored secret that is not a Standard Webhooks secret', async () => {
        const request = await webhookPost(occurrence('e1'), secret, 'sub_1');
        await expect(verifyWebhookRequest(request, secrets({ sub_1: ['not-a-secret'] }))).rejects.toThrow(TypeError);
    });
});
