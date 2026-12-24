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
const grown = new Set<Compiled>();
let grownUnits = 0;

export function dropGrowth(): void {
    growth.entries = [];
    growth.units = 0;
}

// One compiled schema and what calls have added to it. Beyond its free units, that lasts only until others have grown enough.
export class Compiled {
    declare validate: Validator | null;
    declare readonly scale: number;
    // Set for a heavy schema, which is dropped whole and compiled again when it is needed.
    declare rebuild: (() => Validator) | null;
    // Keeps its place in the table of shared validators.
    declare readonly twin: unknown;
    declare private readonly weight: number;
    declare private readonly free: number;
    declare private entries: unknown[] | null;
    declare private units: number;
    declare private cost: number;

    constructor(validate: Validator, scale: number, weight: number, size: number, twin: unknown) {
        this.validate = validate;
        this.scale = scale;
        this.rebuild = this.entries = null;
        this.twin = twin;
        this.weight = weight;
        this.free = 32 + (size >> 2);
        this.units = this.cost = 0;
    }

    revive(): Validator {
        const validate = (this.validate = this.rebuild!());
        this.claim();
        return validate;
    }

    claim(): void {
        const { entries } = growth;
        this.units += growth.units;
        dropGrowth();
        // What fits in the free units is never undone, so it need not be listed.
        if (this.units <= this.free && !this.rebuild) return;
        for (const item of entries) (this.entries ??= []).push(item);
        // The entries keep the compiled schema alive, so that counts too.
        grownUnits -= this.cost;
        grownUnits += this.cost = this.units + this.weight;
        for (const oldest of grown.add(this)) {
            if (grownUnits <= MAX_GROWTH * this.scale) break;
            grown.delete(oldest);
            grownUnits -= oldest.cost;
            oldest.cost = 0;
            oldest.units = oldest.rebuild ? 0 : oldest.free;
            if (oldest.rebuild) oldest.validate = null;
            undo(oldest.entries ?? []);
            oldest.entries = null;
        }
    }
}
