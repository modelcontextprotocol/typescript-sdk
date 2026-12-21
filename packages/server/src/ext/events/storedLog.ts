import type { EventOccurrence } from '@modelcontextprotocol/core/ext/events';

import { DEFAULT_MAX_EVENTS, selectEvent } from './poll';
import type { Batch } from './push';
import type { RegisteredEvent } from './registry';
import { update } from './storage';
import type { CheckContext, EventsStorage } from './types';

const CURSOR = /^s([0-9a-f]{8})\.(0|[1-9]\d{0,14})$/;

interface Logged {
    readonly at: number;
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

    async append(occurrence: EventOccurrence): Promise<void> {
        await this.#storage.append(occurrence.name, occurrence.eventId, JSON.stringify({ at: Date.now(), occurrence } satisfies Logged));
    }

    // One page after `from` (`null` is the head) as `match` and `transform` select it; the caller runs checkedSelection.
    async read(entry: RegisteredEvent, ctx: CheckContext, args: Record<string, unknown>, from: string | null): Promise<Batch> {
        const { name } = entry;
        const floor = ctx.maxAgeMs === undefined ? 0 : Date.now() - ctx.maxAgeMs;
        // Wiped storage gets a new epoch, so its sequence numbers are not taken for the old ones.
        const epoch = await update<string, string>(this.#storage, `epoch/${encodeURIComponent(name)}`, current => {
            const next = current ?? globalThis.crypto.randomUUID().slice(0, 8);
            return [next, next];
        });
        const format = (seq: number): string => `s${epoch}.${seq}`;
        if (from === null) {
            const { head } = await this.#storage.read(name, 0, 0);
            return { cursor: format(head), truncated: false, events: [], position: format(head) };
        }
        const parsed = CURSOR.exec(from);
        let truncated = parsed?.[1] !== epoch;
        let position = truncated ? 0 : Number(parsed![2]);
        let page = await this.#storage.read(name, position, DEFAULT_MAX_EVENTS);
        if (position > page.head) {
            truncated = true;
            position = 0;
            page = await this.#storage.read(name, 0, DEFAULT_MAX_EVENTS);
        }
        if (page.entries.length === 0 && position < page.head) {
            truncated = true;
            position = page.head;
        }
        const events: EventOccurrence[] = [];
        let start: number | undefined;
        for (const { seq, value } of page.entries) {
            if (events.length >= (ctx.maxEvents ?? DEFAULT_MAX_EVENTS)) break;
            const logged = JSON.parse(value) as Logged;
            if (seq !== position + 1 || logged.at < floor) truncated = true;
            position = seq;
            const selected = logged.at < floor ? undefined : selectEvent(entry, ctx, args, logged, this.#report);
            if (selected === undefined) continue;
            start ??= seq - 1;
            events.push({ ...selected, cursor: format(seq) });
        }
        return { cursor: format(start ?? position), truncated, events, position: format(position), hasMore: position < page.head };
    }
}
