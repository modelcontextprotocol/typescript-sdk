// Helpers shared by the engines and the error reporter, so that they cannot disagree.
import { ARRAY, BOOLEAN, FRACTION, INTEGER, NULL, OBJECT, OTHER, STRING } from './ir';

export type JsonObject = Record<string, unknown>;

/** The single type bit that describes a value. */
export function typeOf(value: unknown): number {
    if (typeof value === 'string') return STRING;
    if (typeof value === 'object') return value === null ? NULL : Array.isArray(value) ? ARRAY : OBJECT;
    if (typeof value === 'number') {
        return Number.isInteger(value) ? INTEGER : Number.isFinite(value) ? FRACTION : OTHER;
    }
    return typeof value === 'boolean' ? BOOLEAN : OTHER;
}

export function isObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `{}[name]` finds something, so that reading the name needs `own`. */
export function isInherited(name: string): boolean {
    return name in Object.prototype;
}

export function own(object: JsonObject, name: string): unknown {
    return Object.hasOwn(object, name) ? object[name] : undefined;
}

/** For use inside for-in, where an inline `object[key]` can send V8 13 into an endless deopt loop. */
export function read(object: object, key: string): unknown {
    return (object as JsonObject)[key];
}

export function countProperties(object: JsonObject): number {
    let count = 0;
    for (const key in object) if (read(object, key) !== undefined) count++;
    return count;
}

/** Between `length / 2` and `length`, which usually settles a bound without counting. */
export function codePoints(text: string): number {
    let count = text.length;
    for (let i = 0; i < text.length - 1; i++) {
        // eslint-disable-next-line unicorn/prefer-code-point -- reads UTF-16 units
        if ((text.charCodeAt(i) & 0xfc_00) === 0xd8_00 && (text.charCodeAt(i + 1) & 0xfc_00) === 0xdc_00) {
            count--;
            i++;
        }
    }
    return count;
}

/** Divides the decimals as they were written, so 0.3 is a multiple of 0.1. */
export function isMultipleOf(value: number, divisor: number): boolean {
    if (Number.isSafeInteger(divisor) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
        return value % divisor === 0;
    }
    for (let scale = 10; scale <= 1e8; scale *= 10) {
        const step = Math.round(divisor * scale);
        if (step / scale !== divisor) continue;
        const scaled = Math.round(value * scale);
        if (step >= 1e15 || !(Math.abs(scaled) < 1e15)) break;
        return scaled / scale === value && scaled % step === 0;
    }
    if (!Number.isFinite(value)) return false;
    const [a, aExponent] = decimal(value);
    const [b, bExponent] = decimal(divisor);
    const shift = BigInt(aExponent - bExponent);
    return (shift < 0n ? a % (b * 10n ** -shift) : (a * 10n ** shift) % b) === 0n;
}

function decimal(value: number): [digits: bigint, exponent: number] {
    const [mantissa = '', exponent] = Math.abs(value).toExponential().split('e');
    const digits = mantissa.replace('.', '');
    return [BigInt(digits), Number(exponent) - digits.length + 1];
}

/** JSON equality. */
export function equal(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!equal(a[i], b[i])) return false;
        return true;
    }
    if (Array.isArray(b)) return false;
    let count = 0;
    for (const key in a) {
        const value = read(a, key);
        if (value === undefined) continue;
        // Other inherited names hold functions, which equal no JSON value.
        const other = key === '__proto__' ? own(b as JsonObject, key) : (b as JsonObject)[key];
        if (!equal(value, other)) return false;
        count++;
    }
    return count === countProperties(b as JsonObject);
}

export function includes(values: readonly unknown[], value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return values.includes(value);
    for (let i = 0; i < values.length; i++) if (equal(values[i], value)) return true;
    return false;
}

export function isUnique(items: readonly unknown[]): boolean {
    return findDuplicate(items) < 0;
}

/** The index of the first item that equals an earlier one, or -1. Linear for long arrays. */
export function findDuplicate(items: readonly unknown[]): number {
    if (items.length <= 16) {
        for (let i = 1; i < items.length; i++) {
            const item = items[i];
            if (typeof item === 'object') {
                for (let j = 0; j < i; j++) if (equal(item, items[j])) return i;
            } else {
                for (let j = 0; j < i; j++) if (item === items[j]) return i;
            }
        }
        return -1;
    }
    const primitives = new Set<unknown>();
    const composites: Seen = new Map();
    // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (typeof item === 'object' && item !== null) {
            if (isRepeat(composites, item)) return i;
        } else if (primitives.size === primitives.add(item).size) return i;
    }
    return -1;
}

/** Items by their top few levels, with a deeper index wherever those are not enough. */
type Seen = Map<string, { item: object; deeper: Seen | null }>;

// Reading each item in full would be quadratic for a tree with `uniqueItems` at every level.
function isRepeat(seen: Seen, item: object): boolean {
    for (let depth = 2, last = ''; ; depth *= 2) {
        const key = canonical(item, depth);
        if (key === last) return true;
        const entry = seen.get((last = key));
        if (entry === undefined) {
            seen.set(key, { item, deeper: null });
            return false;
        }
        if (entry.deeper === null && equal(entry.item, item)) return true;
        seen = entry.deeper ??= new Map([[canonical(entry.item, depth * 2), { ...entry }]]);
    }
}

function canonical(value: unknown, depth: number): string {
    if (typeof value === 'string') return `"${value.length}:${value}`;
    if (typeof value !== 'object' || value === null) return String(value) + ',';
    if (depth === 0) return '?';
    if (Array.isArray(value)) {
        let text = '[';
        for (let i = 0; i < value.length; i++) text += canonical(value[i], depth - 1);
        return text + ']';
    }
    let text = '{';
    for (const key of Object.keys(value).toSorted()) {
        const item = read(value, key);
        if (item !== undefined) text += canonical(key, 0) + canonical(item, depth - 1);
    }
    return text + '}';
}

/** "/" and the key, escaped for a JSON Pointer. */
export function segment(key: string): string {
    for (let i = 0; i < key.length; i++) {
        // eslint-disable-next-line unicorn/prefer-code-point -- reads UTF-16 units
        const code = key.charCodeAt(i);
        if (code === 0x2f || code === 0x7e) return '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
    }
    return '/' + key;
}

export function isStackOverflow(error: unknown): boolean {
    // V8 compiles a regex on first use, and reports running out of stack there as a syntax error.
    if (error instanceof SyntaxError) return error.message.endsWith('Stack overflow') || error.message.endsWith('too large');
    // Firefox throws an InternalError.
    return error instanceof RangeError || (error instanceof Error && error.name === 'InternalError');
}

const nameIndexes = new WeakMap<readonly string[], Map<string, number>>();

/** `names.indexOf(key)`, with an index for long lists. */
export function indexOf(names: readonly string[], key: string): number {
    if (names.length <= 32) {
        for (let i = 0; i < names.length; i++) if (names[i] === key) return i;
        return -1;
    }
    let indexes = nameIndexes.get(names);
    if (indexes === undefined) nameIndexes.set(names, (indexes = new Map(names.map((name, i) => [name, i]))));
    return indexes.get(key) ?? -1;
}
