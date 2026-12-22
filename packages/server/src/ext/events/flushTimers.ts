import { TIMERS_OUTLIVE_REQUESTS } from '@modelcontextprotocol/server/_shims';

import { CLAIM_MS } from './outbox';
import { sleep } from './storage';

// setTimeout fires at once for longer delays; an early run sets its timer again.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const SETTLED_POLL_MS = 10;
// How long a run holds up the next run of its id without beginning another subscription, and after beginning its last.
const STALL_MS = 1000;
const TAIL_MS = 100;

// Never rejects, and calls `progress` as it begins each subscription.
export type Run = (id: string, progress: (left: number) => void) => Promise<void>;

interface Waiting {
    readonly at: number;
    // settled() waits for it: a delivery or retry, not a `check` interval or an expiry.
    awaited: boolean;
    timer?: ReturnType<typeof setTimeout>;
}

// Flushes stored webhook subscriptions on this process's timers.
export class FlushTimers {
    readonly #run: Run;
    // The run that the next one of each id waits for, so that emits arriving meanwhile share a pass.
    readonly #turns = new Map<string, { until: number }>();
    readonly #waiting = new Map<string, Waiting>();
    readonly #running = new Set<{ startedAt: number; awaited: boolean; manual?: true }>();

    constructor(run: Run) {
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
        const timer = this.#timer(id, earliest - Date.now());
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

    #timer(id: string, delayMs: number): ReturnType<typeof setTimeout> {
        const timer = setTimeout(() => this.#start(id), Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS));
        (timer as { unref?: () => void }).unref?.();
        return timer;
    }

    #start(id: string): void {
        const waiting = this.#waiting.get(id);
        if (waiting === undefined) return;
        clearTimeout(waiting.timer);
        if ((this.#turns.get(id)?.until ?? 0) > Date.now()) {
            waiting.timer = this.#timer(id, SETTLED_POLL_MS);
            return;
        }
        this.#waiting.delete(id);
        const turn = { until: Date.now() + STALL_MS };
        // A run that may be cut off with its request must not hold up another's.
        if (TIMERS_OUTLIVE_REQUESTS) this.#turns.set(id, turn);
        const running = { startedAt: Date.now(), awaited: waiting.awaited };
        this.#running.add(running);
        void this.#run(id, left => (turn.until = Date.now() + (left > 0 ? STALL_MS : TAIL_MS))).then(() => {
            this.#running.delete(running);
            if (this.#turns.get(id) === turn) this.#turns.delete(id);
        });
    }
}
