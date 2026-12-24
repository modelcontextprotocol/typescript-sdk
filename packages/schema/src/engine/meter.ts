// Keeps the work of one call in proportion to its input. A unit is about one value, or eight characters, looked at once.
import type { Loose } from './types';

export const FREE_UNITS = 5_000_000;
const UNITS_PER_VALUE = 16;
// A wide union needs far more for each value, so this rate applies until it comes to what a few megabytes get anyway.
const EARLY_UNITS_PER_VALUE = 256;
const MAX_EARLY_UNITS = 32_000_000;
const MAX_HELD = 500_000;
const UNLIMITED = 1_000_000_000;

// A small schema and small data can multiply into millions of errors. Past this many in one call, lists stop growing.
const MAX_ERRORS = 100_000;
const MAX_METERED_ERRORS = 1000;

// Objects with more keys than this are hash tables, which are much slower to go through.
const MANY_KEYS = 127;
const HUGE = 50_000;
const MAX_DEPTH = 64;
const MAX_LONG_NAMES = 8;

const INDEX_UNITS = 12;
// V8 turns to a hash table rather than skip this many slots at once, or have more than this many that are mostly empty.
const MAX_GAP = 1050;
const MAX_SLOTS = 5000;

// Every limit on work or memory is multiplied by `scale`, which is 1 unless the meter is running.
export const meter = { left: UNLIMITED, scale: 1, kept: 0, running: false, held: 0, maxErrors: MAX_ERRORS, data: undefined as unknown };

// Throws if a metered call has used up its allowance, so that no `not` or `if` can mistake that for a failure.
export function charge(units: number): void {
    if ((meter.left -= units) < 0) refill();
}

// For what a compiled schema holds on to. A unit of that is about 16 bytes.
export function keep(units: number): void {
    if (meter.running) meter.kept += units;
    charge(units);
}

// For going through so many keys of an object. If any are integers, the first one is.
export function chargeKeys(count: number, first: string | undefined, object: object): void {
    charge(count > MANY_KEYS ? (count > HUGE ? 16 : 8) * count : count + 1);
    if (meter.running && first && startsWithDigit(first) && count <= MANY_KEYS) chargeIndexes(object);
}

// Integer keys are slow to list, and a copy of an object can have an empty slot, which is visited too, for each integer that they skip.
function chargeIndexes(object: object): void {
    let last = 0;
    for (const key of Object.keys(object)) {
        const index = key.length > 10 ? Number.NaN : Number(key);
        charge(index >= 0 ? INDEX_UNITS : 2);
        if (index > last && index < 2 * last + MAX_GAP) last = index;
    }
    charge(Math.min(last, MAX_SLOTS) >> 2);
}

// Engines can hash a numeral by its value, and a string longer than this by its length, so those can be chosen to collide.
export const MAX_HASHED = 16_383;
export const maybeNumeral = (text: string): boolean => text.codePointAt(0)! <= 57;
export const startsWithDigit = (text: string): boolean => (text.codePointAt(0)! ^ 48) < 10;

// Reading a property by such a name goes through all the others that are as long. A table of names can add a character.
export function limitName(name: string): void {
    if (name.length >= MAX_HASHED) throw new Error(`a property name is longer than ${MAX_HASHED - 1} characters`);
}

// Starting on the keys of an object can cost as much as going through them all.
export function chargeObject(object: object): void {
    if (meter.running) keysOf(object);
}

export function keysOf(object: object): string[] {
    const keys = Object.keys(object);
    chargeKeys(keys.length, keys[0], object);
    return keys;
}

// Counts the keys or indexes that are kept in lists while further subschemas are tried. Returns what to pass to release().
export function hold(count: number): number {
    const before = meter.held;
    if (meter.running && before > MAX_HELD * meter.scale) throw new RangeError('validation takes too much memory');
    meter.held += count;
    return before;
}

export function release(before: number): void {
    meter.held = before;
}

function unitsFor(data: unknown): number {
    const size = sizeOf(data);
    return Math.max(UNITS_PER_VALUE * size, Math.min(EARLY_UNITS_PER_VALUE * size, MAX_EARLY_UNITS));
}

// Set by metered(), so that a bundle without that function can leave out the counting too.
let earned: typeof unitsFor | undefined;

function refill(): void {
    meter.left = meter.running ? meter.left + meter.scale * (earned?.(meter.data) ?? 0) : UNLIMITED;
    meter.data = undefined;
    if (meter.left < 0) throw new RangeError('validation takes too many steps');
}

export function metered<T>(validate: (data: unknown) => T, data: unknown, scale = 1): T {
    meter.left = FREE_UNITS * scale;
    meter.scale = scale;
    meter.running = true;
    meter.held = 0;
    meter.maxErrors = MAX_METERED_ERRORS;
    meter.data = data;
    earned ??= unitsFor;
    try {
        return validate(data);
    } finally {
        meter.running = false;
        meter.scale = 1;
        meter.maxErrors = MAX_ERRORS;
        meter.data = undefined;
    }
}

// Runs a task on a fixed number of units, and leaves in the account what remains of them, which is negative if they ran out.
export function allowing<T>(account: { units: number }, task: () => T, scale = 1): T {
    meter.scale = scale;
    meter.left = account.units;
    meter.kept = 0;
    meter.running = true;
    try {
        return task();
    } finally {
        account.units = meter.left;
        meter.scale = 1;
        meter.running = false;
    }
}

function sizeOf(data: unknown): number {
    // What lies too deep for recursion waits here.
    const pending = data === undefined ? [] : [data];
    let size = 0;
    let longNames = 0;
    function add(v: Loose, depth: number): void {
        size += typeof v === 'string' ? 1 + (v.length >> 2) : 1;
        // Counting stops in the end, in case the data contains itself.
        if (typeof v !== 'object' || v === null || size > FREE_UNITS) return;
        if (depth === MAX_DEPTH) pending.push(v);
        else if (Array.isArray(v)) for (let i = 0; i !== v.length; i++) add(v[i], depth + 1);
        else {
            for (const key in v) {
                if (key.length > MAX_HASHED) longNames++;
                add(key, depth);
                add(v[key], depth + 1);
            }
        }
    }
    while (pending.length > 0) add(pending.pop(), 0);
    // Data whose names collide is slow at every step, so it gets no more of them.
    return longNames > MAX_LONG_NAMES ? 0 : Math.min(size, FREE_UNITS);
}
