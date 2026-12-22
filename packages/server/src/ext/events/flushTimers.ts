import { TIMERS_OUTLIVE_REQUESTS } from '@modelcontextprotocol/server/_shims';

import { CLAIM_MS } from './outbox';
import { sleep } from './storage';

// setTimeout fires at once for longer delays; an early run sets its timer again.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const SETTLED_POLL_MS = 10;
// The timer runs of one event type at once, and the most once slow ones are counted too.
const RUNS = 64;
const MAX_RUNS = 256;
const SLOW_MS = 1000;
// A second run of an id may pass a slow one, such as one with an unanswered POST.
const MAX_RUNS_PER_ID = 2;
const RECHECK_MS = 100;

// Never rejects. Given `queue`, the run of an event type hands it the subscriptions instead of serving them.
export type Run = (id: string, queue?: (key: string) => void) => Promise<void>;

interface Waiting {
    readonly at: number;
    // settled() waits for it: a delivery or retry, not a `check` interval or an expiry.
    awaited: boolean;
    readonly timer?: ReturnType<typeof setTimeout>;
}

// The id of an event type is the first two segments of its subscriptions' ids.
export function typeOf(id: string): string {
    return id.slice(0, id.indexOf('/', id.indexOf('/') + 1) + 1);
}

function unrefTimer(fire: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(fire, Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS));
    (timer as { unref?: () => void }).unref?.();
    return timer;
}

// Flushes stored webhook subscriptions on this process's timers.
export class FlushTimers {
    readonly #run: Run;
    // The due ids of #waiting in turn, each once however many emits woke it.
    readonly #queue = new Set<string>();
    #next: { delayMs: number; timer: ReturnType<typeof setTimeout> } | undefined;
    readonly #waiting = new Map<string, Waiting>();
    readonly #running = new Set<{ id?: string; startedAt: number; awaited: boolean; manual?: true }>();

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
        const timer = this.#queue.has(id) ? undefined : unrefTimer(() => this.#due(id), earliest - Date.now());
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
            this.#queue.delete(id);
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
            for (const [id, { at, awaited }] of this.#waiting) if (awaited && at <= now && !this.#queue.has(id)) this.#due(id);
            this.#dropStranded();
            if (![...this.#running, ...this.#waiting.values()].some(({ awaited }) => awaited)) return;
            await sleep(SETTLED_POLL_MS);
        }
    }

    clear(): void {
        for (const { timer } of this.#waiting.values()) clearTimeout(timer);
        this.#waiting.clear();
        this.#queue.clear();
    }

    #dropStranded(): void {
        for (const running of this.#running) if (Date.now() - running.startedAt > 2 * CLAIM_MS) this.#running.delete(running);
    }

    #due(id: string): void {
        // A run that may be cut off with its request must not hold up another's.
        if (!TIMERS_OUTLIVE_REQUESTS) return this.#start(id);
        this.#queue.add(id);
        this.#drainIn(0);
    }

    // One drain serves everything that fell due or finished in the same tick.
    #drainIn(delayMs: number): void {
        if (this.#queue.size === 0 || (this.#next?.delayMs ?? Infinity) <= delayMs) return;
        clearTimeout(this.#next?.timer);
        this.#next = { delayMs, timer: unrefTimer(() => this.#drain(), delayMs) };
    }

    #drain(): void {
        this.#next = undefined;
        this.#dropStranded();
        const slowBefore = Date.now() - SLOW_MS;
        const held = new Map<string, number>();
        const loads = new Map<string, { fresh: number; slow: number }>();
        const loadOf = (type: string) => loads.get(type) ?? loads.set(type, { fresh: 0, slow: 0 }).get(type)!;
        for (const { id, startedAt } of this.#running) {
            if (id === undefined) continue;
            const fresh = startedAt > slowBefore;
            loadOf(typeOf(id))[fresh ? 'fresh' : 'slow']++;
            held.set(id, fresh ? MAX_RUNS_PER_ID : (held.get(id) ?? 0) + 1);
        }
        for (const id of this.#queue) {
            const load = loadOf(typeOf(id));
            if (load.fresh >= RUNS || load.fresh + load.slow >= MAX_RUNS || (held.get(id) ?? 0) >= MAX_RUNS_PER_ID) continue;
            load.fresh++;
            this.#start(id);
        }
        this.#drainIn(RECHECK_MS);
    }

    #start(id: string): void {
        const queued = this.#queue.delete(id);
        const waiting = this.#waiting.get(id);
        if (waiting === undefined) return;
        this.#waiting.delete(id);
        clearTimeout(waiting.timer);
        const running = { id, startedAt: Date.now(), awaited: waiting.awaited };
        this.#running.add(running);
        void this.#run(id, queued ? key => this.add(key, Date.now(), running.awaited) : undefined).then(() => {
            this.#running.delete(running);
            this.#drainIn(0);
        });
    }
}
