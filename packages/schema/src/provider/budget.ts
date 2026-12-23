// What a schema may cost. A unit of the meter stands for about 20 ns of compiling, and a unit that is kept for 16 bytes.
import { growth, undo } from '../engine/growth';
import type { Loose, Validator } from '../engine/types';

const MAX_SIZE = 2_000_000;
const MAX_DEPTH = 256;

export const MAX_UNITS = 1_250_000;
export const MAX_KEPT = 500_000;
export const allowanceFor = (size: number): number => 64 + 4 * size;

// Small schemas that refer to large ones draw on this. It is restored whenever the caller yields.
export const SPARE_UNITS = 24_000_000;

export const tooComplex = (): Error => new Error('schema is too complex');

// About the length of a schema's JSON text, and never more.
export function measure(schema: object, scale: number): number {
    let size = 0;
    (function visit(container: Loose, depth: number): void {
        if (depth > MAX_DEPTH * scale) throw new Error('schema is nested too deeply');
        const keys = Array.isArray(container) ? null : Object.keys(container);
        const { length } = keys ?? container;
        for (let i = 0; i !== length; i++) {
            const v = container[keys === null ? i : keys[i]!];
            size += (keys === null ? 2 : 5 + keys[i]!.length) + (typeof v === 'string' ? v.length + 1 : 0);
            if (size > MAX_SIZE * scale) throw new Error('schema is too large');
            if (typeof v === 'object' && v !== null) visit(v, depth + 1);
        }
    })(schema, 1);
    return size;
}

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

const MAX_RESIDENT = 750_000;
const resident = new Set<Rebuilt>();
let residentUnits = 0;

// A validator that gives way to later ones, and is compiled again when it is needed.
export class Rebuilt {
    private validate: Validator | null = null;
    private held = 0;

    constructor(
        private readonly units: number,
        private readonly scale: number,
        private readonly compile: () => Validator
    ) {}

    get(): Validator {
        return this.validate ?? this.hold(this.compile()).validate!;
    }

    hold(validate: Validator): this {
        this.validate = validate;
        this.grow(this.units);
        return this;
    }

    grow(units: number): void {
        this.held += units;
        residentUnits += units;
        for (const oldest of resident.add(this)) {
            if (residentUnits <= MAX_RESIDENT * this.scale) break;
            resident.delete(oldest);
            residentUnits -= oldest.held;
            oldest.held = 0;
            oldest.validate = null;
        }
    }
}

const MAX_GROWTH = 1_000_000;
const grown = new Set<Growth>();
let grownUnits = 0;

export function dropGrowth(): void {
    growth.entries = [];
    growth.units = 0;
}

// What calls have added to one validator. If that is much for its text, it lasts only until others have grown enough.
export class Growth {
    private entries: unknown[] = [];
    private units = 0;

    constructor(
        private readonly weight: number,
        private readonly size: number
    ) {}

    // The entries keep the compiled schema alive, so that counts too.
    private cost(): number {
        return this.units > 32 + this.size / 4 ? this.units + this.weight : 0;
    }

    claim(): void {
        grownUnits -= this.cost();
        for (const item of growth.entries) this.entries.push(item);
        this.units += growth.units;
        dropGrowth();
        if (this.cost() === 0) return;
        grownUnits += this.cost();
        for (const oldest of grown.add(this)) {
            if (grownUnits <= MAX_GROWTH) break;
            grown.delete(oldest);
            grownUnits -= oldest.cost();
            oldest.units = 0;
            undo(oldest.entries.splice(0));
        }
    }
}
