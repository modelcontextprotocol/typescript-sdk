import type { DeliveryStatus, EventOccurrence, WebhookControlBody } from '@modelcontextprotocol/core/ext/events';
import { generateWebhookId } from '@modelcontextprotocol/core-internal/ext/events';

import type { Batch } from './push';
import type { RegisteredEvent } from './registry';
import type { WebhookSendOutcome } from './types';
import { byteLength, isRetryable, isSuccess, MAX_BODY_BYTES, MAX_IN_FLIGHT_PER_SUBSCRIPTION, STRANDED_AFTER_MS } from './webhookEngine';

// Longer than a POST may take, so only the claim of an instance that died lapses.
export const CLAIM_MS = STRANDED_AFTER_MS + 5000;
// No page is read while this many messages are unsettled.
const MAX_MESSAGES = 100;
// Keeps a subscription's record under 1 MiB.
const MAX_OUTBOX_BYTES = 3 * MAX_BODY_BYTES;

export interface Message {
    readonly webhookId: string;
    readonly event?: EventOccurrence;
    readonly control?: WebhookControlBody;
    // The watermark while this is the oldest unsettled event.
    readonly before?: string | null;
    attempts: number;
    // When its next attempt may start; while `claimed`, when that claim lapses.
    dueAt: number;
    claimed?: boolean;
}

// One webhook subscription's delivery state; the functions here do no I/O, so a conflicting write can run them again.
export interface Outbox {
    // The position read up to, and how many pages have changed this outbox.
    position: string | null;
    pages: number;
    // The events already taken from a page too large to take whole.
    taken?: string[];
    // The events left on that page, when its truncation was already counted.
    rest?: string[];
    // Events may be waiting after `position`.
    more?: boolean;
    // The last page was skipped whole and told of, so the next continues the same gap.
    skipping?: boolean;
    messages: Message[];
    // Running totals of losses, and of those the subscriber was told of.
    lost: number;
    told: number;
    status: DeliveryStatus;
}

export interface Attempt {
    readonly webhookId: string;
    readonly body: string;
    readonly attempts: number;
    readonly lost: number;
}

export function emptyOutbox(): Outbox {
    return { position: null, pages: 0, messages: [], lost: 0, told: 0, status: { active: true, lastDeliveryAt: null, lastError: null } };
}

export function watermark(outbox: Outbox, without?: Message): string | null {
    const oldest = outbox.messages.find(message => message.event !== undefined && message !== without);
    return oldest === undefined ? outbox.position : (oldest.before ?? null);
}

export function hasRoom(outbox: Outbox): boolean {
    return outbox.messages.length < MAX_MESSAGES && byteLength(JSON.stringify(outbox.messages)) < 1.5 * MAX_BODY_BYTES;
}

export function addControl(outbox: Outbox, control: WebhookControlBody): void {
    outbox.messages.push({ webhookId: generateWebhookId(control.type), control, attempts: 0, dueAt: 0 });
}

function signalGap(outbox: Outbox): void {
    if (outbox.told === outbox.lost || outbox.messages.some(message => message.control)) return;
    addControl(outbox, { type: 'gap', cursor: outbox.position });
}

function markLost(outbox: Outbox): void {
    outbox.lost += 1;
    signalGap(outbox);
}

function remove(outbox: Outbox, message: Message): void {
    outbox.messages = outbox.messages.filter(other => other !== message);
}

function abandon(outbox: Outbox, message: Message, abandoned: string[]): void {
    remove(outbox, message);
    if (message.event === undefined) return;
    abandoned.push(`event ${message.event.eventId} after ${message.attempts} failed attempts`);
    markLost(outbox);
}

// Adds the page read after `outbox.position`, or as much of it as fits.
export function admit(outbox: Outbox, kind: RegisteredEvent['kind'], batch: Batch, more: boolean, abandoned: string[]): void {
    if (batch.events.length > 0 || batch.position !== outbox.position) outbox.pages += 1;
    const earlier = new Set(outbox.taken);
    const taken = [...earlier];
    const ids = batch.events.map(event => event.eventId);
    let bytes = byteLength(JSON.stringify(outbox.messages));
    // A page read again that still has every event left on it has lost nothing new.
    const resumed = outbox.rest?.every(id => ids.includes(id)) === true;
    let lost = batch.truncated && outbox.skipping !== true && !resumed;
    // The log skips a whole gap in one page, so its next truncated page is a new loss.
    outbox.skipping = kind === 'check' && batch.truncated && more && batch.events.length === 0;
    let partial = false;
    let before = batch.cursor;
    for (const event of batch.events) {
        if (!earlier.has(event.eventId)) {
            const message: Message = { webhookId: generateWebhookId(), event, before, attempts: 0, dueAt: 0 };
            const size = byteLength(JSON.stringify(message));
            const fits = bytes + size <= MAX_OUTBOX_BYTES;
            if (byteLength(JSON.stringify(event)) > MAX_BODY_BYTES) {
                abandoned.push(`event ${event.eventId} for its size`);
                lost = true;
            } else if (fits) {
                bytes += size;
                outbox.messages.push(message);
            } else {
                partial = true;
                break;
            }
            taken.push(event.eventId);
        }
        before = event.cursor ?? null;
    }
    outbox.position = partial ? before : batch.position;
    outbox.taken = partial && before === batch.cursor ? taken : undefined;
    outbox.rest = outbox.taken !== undefined && batch.truncated ? ids.filter(id => !taken.includes(id)) : undefined;
    outbox.more = partial || more;
    if (lost) markLost(outbox);
}

// The messages that can go once due: a gap waits for the events before it, so its cursor is past the loss.
function sendable(outbox: Outbox): Message[] {
    const claimed = outbox.messages.filter(message => message.claimed);
    if (claimed.length >= MAX_IN_FLIGHT_PER_SUBSCRIPTION) return claimed;
    return outbox.messages.filter((message, index) => message.event !== undefined || index === 0);
}

// Claims the due messages, so no other instance sends them meanwhile.
export function claim(outbox: Outbox, retryDelaysMs: readonly number[], abandoned: string[]): Attempt[] {
    const now = Date.now();
    for (const message of outbox.messages) {
        if (message.claimed !== true || message.dueAt > now) continue;
        message.claimed = false;
        if (message.attempts > retryDelaysMs.length) abandon(outbox, message, abandoned);
    }
    const free = MAX_IN_FLIGHT_PER_SUBSCRIPTION - outbox.messages.filter(message => message.claimed).length;
    const due = sendable(outbox).filter(message => message.dueAt <= now);
    return due.slice(0, free).map(message => {
        message.claimed = true;
        message.attempts += 1;
        message.dueAt = now + CLAIM_MS;
        const { webhookId, event, control, attempts } = message;
        const body = control?.type === 'terminated' ? control : { ...(event ?? control), cursor: watermark(outbox, message) };
        return { webhookId, body: JSON.stringify(body), attempts, lost: outbox.lost };
    });
}

export function settle(
    outbox: Outbox,
    attempt: Attempt,
    outcome: WebhookSendOutcome,
    retryDelaysMs: readonly number[],
    abandoned: string[]
): void {
    // The attempt count fences off the answer to a claim that lapsed and was taken over.
    const message = outbox.messages.find(({ webhookId, attempts }) => webhookId === attempt.webhookId && attempts === attempt.attempts);
    if (message === undefined) return;
    const now = new Date();
    const status = 'status' in outcome ? outcome.status : 0;
    if (isSuccess(status)) {
        remove(outbox, message);
        if (message.event === undefined) outbox.told = Math.max(outbox.told, attempt.lost);
        else outbox.status = { active: true, lastDeliveryAt: now.toISOString(), lastError: null };
        signalGap(outbox);
        return;
    }
    if (message.event !== undefined) {
        outbox.status.lastError = 'error' in outcome ? outcome.error : status >= 500 ? 'http_5xx' : 'http_4xx';
        if (isRetryable(outcome)) outbox.status.failedSince ??= now.toISOString();
    }
    const delay = isRetryable(outcome) ? retryDelaysMs[message.attempts - 1] : undefined;
    if (delay !== undefined) {
        message.claimed = false;
        message.dueAt = now.getTime() + delay;
    } else if (status === 410) {
        remove(outbox, message);
    } else {
        abandon(outbox, message, abandoned);
    }
}

// When a message is next due; `Infinity` without one.
export function nextDue(outbox: Outbox): number {
    return Math.min(...sendable(outbox).map(message => message.dueAt));
}
