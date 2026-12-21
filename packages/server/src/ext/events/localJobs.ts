import { CLAIM_MS } from './outbox';
import { sleep } from './storage';
import type { EventsJob } from './types';

// setTimeout fires at once for longer delays; a job run early schedules itself again.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const SETTLED_POLL_MS = 10;

interface Waiting {
    readonly job: EventsJob;
    readonly at: number;
    // settled() waits for it: a delivery or retry, not a `check` interval or an expiry.
    awaited: boolean;
    readonly timer: ReturnType<typeof setTimeout>;
}

// Runs delivery jobs on this process's timers, for `storage` without `schedule`.
export class LocalJobs {
    readonly #run: (job: EventsJob) => Promise<void>;
    readonly #waiting = new Map<string, Waiting>();
    readonly #running = new Set<{ startedAt: number }>();

    // `run` never rejects.
    constructor(run: (job: EventsJob) => Promise<void>) {
        this.#run = run;
    }

    // One timer per event type or subscription, at the earliest time asked for.
    add(job: EventsJob, at: number, awaited: boolean): void {
        const id = job.key ?? job.name;
        const held = this.#waiting.get(id);
        // Always a new timer, as Cloudflare Workers drop those of a finished request.
        clearTimeout(held?.timer);
        const earliest = Math.min(at, held?.at ?? at);
        const timer = setTimeout(() => this.#start(id), Math.min(Math.max(0, earliest - Date.now()), MAX_TIMER_DELAY_MS));
        (timer as { unref?: () => void }).unref?.();
        this.#waiting.set(id, { job, at: earliest, awaited: awaited || held?.awaited === true, timer });
    }

    // The subscription has nothing left to send, so settled() stops waiting for its later retry.
    idle(key: string): void {
        const held = this.#waiting.get(key);
        if (held !== undefined && held.at > Date.now()) held.awaited = false;
    }

    async settled(signal?: AbortSignal): Promise<void> {
        while (signal?.aborted !== true) {
            const now = Date.now();
            for (const [id, { at, awaited }] of this.#waiting) if (awaited && at <= now) this.#start(id);
            for (const running of this.#running) if (now - running.startedAt > 2 * CLAIM_MS) this.#running.delete(running);
            if (this.#running.size === 0 && ![...this.#waiting.values()].some(({ awaited }) => awaited)) return;
            await sleep(SETTLED_POLL_MS);
        }
    }

    clear(): void {
        for (const { timer } of this.#waiting.values()) clearTimeout(timer);
        this.#waiting.clear();
    }

    #start(id: string): void {
        const waiting = this.#waiting.get(id);
        if (waiting === undefined) return;
        this.#waiting.delete(id);
        clearTimeout(waiting.timer);
        const running = { startedAt: Date.now() };
        if (waiting.awaited) this.#running.add(running);
        void this.#run(waiting.job).then(() => this.#running.delete(running));
    }
}
