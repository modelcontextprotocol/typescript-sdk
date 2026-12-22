import { TIMERS_OUTLIVE_REQUESTS } from '@modelcontextprotocol/server/_shims';

import { CLAIM_MS } from './outbox';
import { sleep } from './storage';

// setTimeout fires at once for longer delays; an early run sets its timer again.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const SETTLED_POLL_MS = 10;

interface Waiting {
    readonly at: number;
    // settled() waits for it: a delivery or retry, not a `check` interval or an expiry.
    awaited: boolean;
    readonly timer?: ReturnType<typeof setTimeout>;
}

// Flushes stored webhook subscriptions on this process's timers.
export class FlushTimers {
    readonly #run: (id: string) => Promise<void>;
    readonly #waiting = new Map<string, Waiting>();
    readonly #running = new Set<{ startedAt: number; awaited: boolean; manual?: true }>();

    // `run` never rejects.
    constructor(run: (id: string) => Promise<void>) {
        this.#run = run;
    }

    // One timer per event type or subscription, at the earliest time asked for.
    add(id: string, at: number, awaited: boolean): void {
        const held = this.#waiting.get(id);
        const earliest = Math.min(at, held?.at ?? at);
        // A timer's POST would be cut off with its request, so only flush() and settled() send there.
        if (!TIMERS_OUTLIVE_REQUESTS) {
            if (awaited) this.#waiting.set(id, { at: earliest, awaited });
            return;
        }
        clearTimeout(held?.timer);
        const timer = setTimeout(() => this.#start(id), Math.min(Math.max(0, earliest - Date.now()), MAX_TIMER_DELAY_MS));
        (timer as { unref?: () => void }).unref?.();
        this.#waiting.set(id, { at: earliest, awaited: awaited || held?.awaited === true, timer });
    }

    // The subscription has nothing left to send, so settled() stops waiting for its later retry.
    idle(key: string): void {
        const held = this.#waiting.get(key);
        if (held !== undefined && held.at > Date.now()) held.awaited = false;
    }

    // Runs `flush` in place of the due timers, then waits for runs a timer began, which a serverless host would freeze.
    async takeOver(flush: () => Promise<void>): Promise<void> {
        for (const [id, { at, timer }] of this.#waiting) {
            if (at > Date.now()) continue;
            clearTimeout(timer);
            this.#waiting.delete(id);
        }
        const running = { startedAt: Date.now(), awaited: true, manual: true } as const;
        this.#dropStranded();
        this.#running.add(running);
        try {
            await flush();
        } finally {
            this.#running.delete(running);
            const begun = TIMERS_OUTLIVE_REQUESTS ? [...this.#running].filter(run => !run.manual) : [];
            while (begun.some(run => this.#running.has(run) && Date.now() - run.startedAt < CLAIM_MS)) await sleep(SETTLED_POLL_MS);
        }
    }

    async settled(signal?: AbortSignal): Promise<void> {
        while (signal?.aborted !== true) {
            const now = Date.now();
            for (const [id, { at, awaited }] of this.#waiting) if (awaited && at <= now) this.#start(id);
            this.#dropStranded();
            if (![...this.#running, ...this.#waiting.values()].some(({ awaited }) => awaited)) return;
            await sleep(SETTLED_POLL_MS);
        }
    }

    clear(): void {
        for (const { timer } of this.#waiting.values()) clearTimeout(timer);
        this.#waiting.clear();
    }

    #dropStranded(): void {
        for (const running of this.#running) if (Date.now() - running.startedAt > 2 * CLAIM_MS) this.#running.delete(running);
    }

    #start(id: string): void {
        const waiting = this.#waiting.get(id);
        if (waiting === undefined) return;
        this.#waiting.delete(id);
        clearTimeout(waiting.timer);
        const running = { startedAt: Date.now(), awaited: waiting.awaited };
        this.#running.add(running);
        void this.#run(id).then(() => this.#running.delete(running));
    }
}
