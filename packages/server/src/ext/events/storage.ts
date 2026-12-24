import type { EventsLogPage, EventsRecord, EventsStorage } from './types';

const MAX_SWAP_ATTEMPTS = 50;
const IN_MEMORY_LOG_ENTRIES = 10_000;

export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export async function sha256(text: string): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest, 0, 16)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// A driver's error may quote a record, secret included, so its message must not reach a client.
export function masked(storage: EventsStorage, report: (error: unknown) => void): EventsStorage {
    const call = async <T>(run: () => T): Promise<Awaited<T>> => {
        try {
            return await run();
        } catch (error) {
            report(error);
            throw new Error('Events storage failed', { cause: error });
        }
    };
    return {
        get: key => call(() => storage.get(key)),
        swap: (key, expectedVersion, next) => call(() => storage.swap(key, expectedVersion, next)),
        keys: prefix => call(() => storage.keys(prefix)),
        append: (log, id, value) => call(() => storage.append(log, id, value)),
        read: (log, after, limit) => call(() => storage.read(log, after, limit))
    };
}

export function parse<T>(record: EventsRecord | undefined): T | undefined {
    return record === undefined ? undefined : (JSON.parse(record.value) as T);
}

// Runs `change` on a fresh copy until its `next` (`undefined` deletes) is stored, so it must have no side effects; `seen` saves the first read.
export async function update<T, R>(
    storage: EventsStorage,
    key: string,
    change: (current: T | undefined) => [next: T | undefined, result: R],
    seen?: EventsRecord
): Promise<R> {
    for (let attempt = 0; attempt < MAX_SWAP_ATTEMPTS; attempt++) {
        const current = (attempt === 0 ? seen : undefined) ?? (await storage.get(key));
        const [next, result] = change(parse<T>(current));
        const value = next === undefined ? undefined : JSON.stringify(next);
        if (value === current?.value) return result;
        const record = value === undefined ? undefined : { value, version: globalThis.crypto.randomUUID() };
        if (await storage.swap(key, current?.version, record)) return result;
        if (attempt > 2) await sleep(Math.random() * attempt * 5);
    }
    throw new Error(`events storage: gave up on a write after ${MAX_SWAP_ATTEMPTS} conflicts`);
}

/**
 * An {@linkcode EventsStorage} in this process's memory, for tests. Each log keeps its latest 10 000 entries.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export class InMemoryEventsStorage implements EventsStorage {
    readonly #records = new Map<string, EventsRecord>();
    readonly #logs = new Map<string, Array<{ seq: number; id: string; value: string }>>();

    async get(key: string): Promise<EventsRecord | undefined> {
        return this.#records.get(key);
    }

    async swap(key: string, expectedVersion: string | undefined, next: EventsRecord | undefined): Promise<boolean> {
        if (this.#records.get(key)?.version !== expectedVersion) return false;
        if (next === undefined) this.#records.delete(key);
        else this.#records.set(key, next);
        return true;
    }

    async keys(prefix: string): Promise<string[]> {
        return [...this.#records.keys()].filter(key => key.startsWith(prefix));
    }

    async append(log: string, id: string, value: string): Promise<void> {
        const entries = this.#logs.get(log) ?? [];
        this.#logs.set(log, entries);
        if (entries.some(entry => entry.id === id)) return;
        entries.push({ seq: (entries.at(-1)?.seq ?? 0) + 1, id, value });
        if (entries.length > IN_MEMORY_LOG_ENTRIES) entries.shift();
    }

    async read(log: string, after: number, limit: number): Promise<EventsLogPage> {
        const entries = this.#logs.get(log) ?? [];
        return { entries: entries.filter(entry => entry.seq > after).slice(0, limit), head: entries.at(-1)?.seq ?? 0 };
    }
}
