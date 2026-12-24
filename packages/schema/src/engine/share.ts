// The table through which equal schemas share one validator.
import type { Loose } from './types';

// Stays in the table only while a validator that uses it is alive.
export interface Shared {
    // What a schema has to match. Empty in a new entry.
    tokens: unknown[];
    validate: Loose;
}

const MAX_SIGHTINGS = 16_000;
const ENTRY_WEIGHT = 100;

// Without WeakRef, as in Workers with an old compatibility date, the table keeps its validators alive and has to be smaller.
export const WEAK = typeof WeakRef === 'function';
const CAPACITY = WEAK ? 2_000_000 : 150_000;

const table = new Map<number, { deref(): Shared | undefined }>();
// A schema seen only once leaves nothing but its hash.
const sightings = new Set<number>();
let total = 0;

// The entry for a hash that has been seen before. It may belong to a different schema.
export function entryFor(hash: number, weight: number): Shared | undefined {
    const known = table.get(hash)?.deref();
    if (known) return known;
    if (sightings.size === MAX_SIGHTINGS) sightings.clear();
    return sightings.size === sightings.add(hash).size ? addEntry(hash, weight) : undefined;
}

function addEntry(hash: number, weight: number): Shared {
    const entry = { tokens: [], validate: null };
    table.set(hash, WEAK ? new WeakRef(entry) : { deref: () => entry });
    total += ENTRY_WEIGHT + weight;
    if (total > CAPACITY) {
        table.clear();
        total = 0;
    }
    return entry;
}
