import type { DeliveryErrorCategory } from '@modelcontextprotocol/core/ext/events';
import { generateWebhookId } from '@modelcontextprotocol/core-internal/ext/events';

import { CLAIM_MS } from './outbox';
import { sha256, sleep, update } from './storage';
import type { EventsStorage, WebhookSendOutcome, WebhookSubscriptionRecord } from './types';
import {
    challengeNonce,
    echoes,
    PRINCIPAL_FAILURES_ANYWHERE,
    PRINCIPAL_FAILURES_PER_WINDOW,
    QUEUE_FULL_RETRY_MS,
    VERIFICATION_WINDOW_MS,
    verificationError,
    verificationLimit,
    VERIFICATIONS_PER_WINDOW
} from './webhookEngine';

// A subscribe waits this often, this long each time, for another request's work on the same subscription or URL.
export const WAITS = 40;
export const WAIT_MS = 200;
// A record keeps this many marks, dropping the least recently used.
const MAX_MARKS = 1000;

export type Post = (webhookId: string, body: string) => Promise<WebhookSendOutcome>;
type Bucket = Array<[subject: string, until: number]>;

// Changes the unexpired marks of `subject`; subjects of one kind share 256 records that each write prunes, so none needs cleaning up.
async function marks<R>(storage: EventsStorage, subject: string[], change: (held: number[]) => [number[], R]): Promise<R> {
    const hash = await sha256(JSON.stringify(subject));
    return update<Bucket, R>(storage, `verification/${subject[0]}/${hash.slice(0, 2)}`, (bucket = []) => {
        const live = bucket.filter(([, until]) => until > Date.now());
        const [held, result] = change(live.filter(([key]) => key === hash).map(([, until]) => until));
        const next: Bucket = [...live.filter(([key]) => key !== hash), ...held.map((until): Bucket[number] => [hash, until])];
        return [next.length === 0 ? undefined : next.slice(-MAX_MARKS), result];
    });
}

// The endpoint handshake, with its cache and rate limits counted across every instance that shares `storage`.
export async function verifyStored(
    storage: EventsStorage,
    { principal, url }: WebhookSubscriptionRecord,
    ttlMs: number,
    post: Post
): Promise<void> {
    const verified = ['verified', principal, url];
    const verifying = ['verifying', principal, url];
    const isVerified = (): Promise<boolean> => marks(storage, verified, held => [held, held.length > 0]);
    for (let waits = 0; waits < WAITS; waits++) {
        if (await isVerified()) return;
        const until = Date.now() + CLAIM_MS;
        if (await marks(storage, verifying, held => (held.length === 0 ? [[until], true] : [held, false]))) {
            try {
                if (await isVerified()) return;
                await handshake(storage, principal, url, post);
                await marks(storage, verified, () => [[Date.now() + ttlMs], undefined]);
                return;
            } finally {
                await marks(storage, verifying, held => [held.filter(other => other !== until), undefined]);
            }
        }
        await sleep(WAIT_MS);
    }
    throw verificationLimit(QUEUE_FULL_RETRY_MS);
}

async function handshake(storage: EventsStorage, principal: string, url: string, post: Post): Promise<void> {
    const host = new URL(url).hostname.toLowerCase();
    const until = Date.now() + VERIFICATION_WINDOW_MS;
    const take = async (subject: string[], max: number): Promise<string[]> => {
        const freeAt = await marks(storage, subject, held =>
            held.length < max ? [[...held, until], undefined] : [held, Math.min(...held)]
        );
        if (freeAt === undefined) return subject;
        // A principal's marks may be attempts in flight, which free up sooner.
        throw verificationLimit(subject[0] === 'host' ? Math.max(1, freeAt - Date.now()) : QUEUE_FULL_RETRY_MS);
    };
    // A principal's attempt counts as failed from before the POST, so concurrent ones cannot all pass the limit.
    const charged: string[][] = [];
    let reason: DeliveryErrorCategory | undefined;
    try {
        for (const [subject, max] of [
            [['failed', principal], PRINCIPAL_FAILURES_ANYWHERE],
            [['failed', principal, host], PRINCIPAL_FAILURES_PER_WINDOW]
        ] as Array<[string[], number]>) {
            charged.push(await take(subject, max));
        }
        await take(['host', host], VERIFICATIONS_PER_WINDOW);
        const challenge = challengeNonce();
        const outcome = await post(generateWebhookId('verification'), JSON.stringify({ type: 'verification', challenge }));
        if ('error' in outcome) reason = outcome.error;
        else if (!echoes(outcome, challenge)) reason = 'challenge_failed';
        if (reason !== undefined) throw verificationError(reason);
    } finally {
        for (const subject of reason === undefined ? charged : []) {
            await marks(storage, subject, held => [held.filter((_, index) => index !== held.indexOf(until)), undefined]);
        }
    }
}
