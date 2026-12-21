import type { EventOccurrence } from '@modelcontextprotocol/core/ext/events';
import { canonicalJson } from '@modelcontextprotocol/core-internal/ext/events';

import { DEFAULT_MAX_EVENTS, selectEvent } from './poll';
import type { Batch } from './push';
import type { RegisteredEvent } from './registry';
import { sha256, update } from './storage';
import type { CheckContext, EventsStorage } from './types';

const CURSOR = /^s([0-9a-f]{8})\.(0|[1-9]\d{0,14})$/;

interface Logged {
    readonly at: number;
    // The hash of the payload schema it was emitted under.
    readonly schema: string;
    readonly occurrence: EventOccurrence;
}

// The emitted events of each type in `storage`; cursors `s<epoch>.<sequence>` hold on every instance that shares it.
export class StoredLog {
    readonly #storage: EventsStorage;
    readonly #report: (error: unknown) => void;

    constructor(storage: EventsStorage, report: (error: unknown) => void) {
        this.#storage = storage;
        this.#report = report;
    }

    async append(entry: RegisteredEvent, occurrence: EventOccurrence): Promise<void> {
        // One upstream event may be emitted once per recipient, so its id alone does not make a repeat.
        const id = await sha256(JSON.stringify([occurrence.eventId, occurrence.data, occurrence._meta]));
        const logged: Logged = { at: Date.now(), schema: await sha256(canonicalJson(entry.payloadJson)), occurrence };
        await this.#storage.append(entry.name, id, JSON.stringify(logged));
    }

    // One page after `from` (`null` is the head) as `match` and `transform` select it; the caller runs checkedSelection.
    async read(
        entry: RegisteredEvent,
        ctx: CheckContext,
        args: Record<string, unknown>,
        from: string | null,
        stored = false
    ): Promise<Batch> {
        const { name } = entry;
        const floor = ctx.maxAgeMs === undefined ? 0 : Date.now() - ctx.maxAgeMs;
        const parsed = CURSOR.exec(from ?? '');
        // A cursor that was `stored` would have been wiped along with its epoch.
        const epoch = (stored ? parsed?.[1] : undefined) ?? (await this.#epoch(name));
        const format = (seq: number): string => `s${epoch}.${seq}`;
        if (from === null) {
            const { head } = await this.#storage.read(name, 0, 0);
            return { cursor: format(head), truncated: false, events: [], position: format(head) };
        }
        let truncated = parsed?.[1] !== epoch;
        let position = truncated ? 0 : Number(parsed![2]);
        let page = await this.#storage.read(name, position, DEFAULT_MAX_EVENTS);
        if (position > page.head) {
            truncated = true;
            position = 0;
            page = await this.#storage.read(name, 0, DEFAULT_MAX_EVENTS);
        }
        const last = page.entries.at(-1);
        if (last !== undefined && (JSON.parse(last.value) as Logged).at < floor) {
            truncated = true;
            position = await this.#seek(name, last.seq, page.head, floor);
            page = await this.#storage.read(name, position, DEFAULT_MAX_EVENTS);
        }
        if (page.entries.length === 0 && position < page.head) {
            truncated = true;
            position = page.head;
        }
        const events: EventOccurrence[] = [];
        const schema = last === undefined ? undefined : await sha256(canonicalJson(entry.payloadJson));
        let start: number | undefined;
        for (const { seq, value } of page.entries) {
            if (events.length >= (ctx.maxEvents ?? DEFAULT_MAX_EVENTS)) break;
            const logged = JSON.parse(value) as Logged;
            let occurrence = logged.at < floor ? undefined : logged.occurrence;
            if (occurrence !== undefined && logged.schema !== schema) {
                const payload = await entry.parsePayload(occurrence.data);
                occurrence = payload.ok ? { ...occurrence, data: payload.data } : undefined;
            }
            if (seq !== position + 1 || occurrence === undefined) truncated = true;
            position = seq;
            const selected = occurrence && selectEvent(entry, ctx, args, { occurrence }, this.#report);
            if (selected === undefined) continue;
            start ??= seq - 1;
            events.push({ ...selected, cursor: format(seq) });
        }
        return { cursor: format(start ?? position), truncated, events, position: format(position), hasMore: position < page.head };
    }

    // Wiped storage gets a new epoch, so its sequence numbers are not taken for the old ones.
    #epoch(name: string): Promise<string> {
        return update<string, string>(this.#storage, `epoch/${encodeURIComponent(name)}`, current => {
            const next = current ?? globalThis.crypto.randomUUID().slice(0, 8);
            return [next, next];
        });
    }

    // The last sequence number from `low` to `high` logged before `floor`.
    async #seek(name: string, low: number, high: number, floor: number): Promise<number> {
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            const { entries } = await this.#storage.read(name, middle, 1);
            if (entries[0] !== undefined && (JSON.parse(entries[0].value) as Logged).at < floor) low = entries[0].seq;
            else high = middle;
        }
        return low;
    }
}
