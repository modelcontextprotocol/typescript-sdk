// What a schema may cost. A unit of the meter stands for about 20 ns of compiling, and a unit that is kept for 16 bytes.
import { growth, undo } from '../engine/growth';
import type { Validator } from '../engine/types';

export const MAX_UNITS = 1_250_000;
export const MAX_KEPT = 500_000;
export const allowanceFor = (size: number): number => 64 + 4 * size;

// Small schemas that refer to large ones draw on this. It is restored whenever the caller yields.
export const SPARE_UNITS = 24_000_000;
// The least that they draw for each character that they reach.
export const BORROWED_UNITS = 1;

export const tooComplex = (): Error => new Error('schema is too complex');

// A compiled schema that is large, or large for its text, is heavy. An isolate keeps the first of those, and the latest used.
const LARGE_UNITS = 20_000;
let unclaimed = 250_000;

export const isHeavy = (units: number, size: number): boolean => units > Math.min(LARGE_UNITS, 32 + 0.75 * size);

export function mayKeep(units: number, size: number): boolean {
    if (!isHeavy(units, size)) return true;
    if (units > unclaimed) return false;
    unclaimed -= units;
    return true;
}

function isJson(v: unknown): boolean {
    if (typeof v !== 'object' || v === null) return v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);
    if (Array.isArray(v)) return [...v].every(item => isJson(item));
    return Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every(member => isJson(member));
}

// Parsed JSON can take twenty times the memory of its text, so the text is what is kept, if it says the same.
export function stored(schema: object): () => object {
    const kept = isJson(schema) ? JSON.stringify(schema) : schema;
    return () => (typeof kept === 'string' ? JSON.parse(kept) : kept);
}

const MAX_GROWTH = 1_000_000;
// One for each scale rather than each instance, since a server can make an instance for every request.
const caches: Record<number, { grown: Set<Compiled>; units: number }> = {};

// Rules hold strings that the meter does not count. The limit keeps any one schema from filling its cache.
export const withText = (weight: number, text: number, scale: number): number => Math.max(weight, Math.min(text >>> 3, MAX_KEPT * scale));

export function dropGrowth(): void {
    growth.entries = [];
    growth.units = 0;
}

// One compiled schema and what calls have added to it. Beyond its free units, that lasts only until others have grown enough.
export class Compiled {
    declare validate: Validator | null;
    declare readonly scale: number;
    // Set for a heavy schema, which is dropped whole and compiled again when it is needed.
    declare private readonly droppable: boolean;
    // Keeps its place in the table of shared validators.
    declare readonly twin: unknown;
    declare private readonly weight: number;
    declare private readonly free: number;
    declare private entries: unknown[] | null;
    declare private units: number;
    declare private cost: number;

    constructor(validate: Validator, scale: number, weight: number, size: number, twin: unknown, droppable: boolean) {
        this.validate = validate;
        this.scale = scale;
        this.droppable = droppable;
        this.entries = null;
        this.twin = twin;
        this.weight = weight;
        this.free = 32 + (size >> 2);
        this.units = this.cost = 0;
    }

    revive(rebuild: () => Validator): Validator {
        const validate = (this.validate = rebuild());
        this.claim();
        return validate;
    }

    claim(): void {
        const { entries } = growth;
        this.units += growth.units;
        dropGrowth();
        // What fits in the free units is never undone, so it need not be listed.
        if (this.units <= this.free && !this.droppable) return;
        for (const item of entries) (this.entries ??= []).push(item);
        const cache = (caches[this.scale] ??= { grown: new Set(), units: 0 });
        // The entries keep the compiled schema alive, so that counts too.
        cache.units -= this.cost;
        cache.units += this.cost = this.units + this.weight;
        for (const oldest of cache.grown.add(this)) {
            if (cache.units <= MAX_GROWTH * this.scale) break;
            cache.grown.delete(oldest);
            cache.units -= oldest.cost;
            oldest.cost = 0;
            oldest.units = oldest.droppable ? 0 : oldest.free;
            undo(oldest.entries ?? []);
            oldest.entries = null;
            if (!oldest.droppable) continue;
            // The schema in use only loses its growth, or every call to it could compile it again.
            if (oldest === this) this.claim();
            else oldest.validate = null;
        }
    }
}
