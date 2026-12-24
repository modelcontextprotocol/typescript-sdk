// Operations on JSON values.
import { ANY, ARRAY, kindOf } from './kinds';
import { charge, chargeKeys, keep, keysOf, MAX_HASHED, maybeNumeral } from './meter';
import type { Loose } from './types';

// Inherited properties count, as they do in Ajv, except for those that every object has.
export function has(object: Loose, key: string): boolean {
    const v = object[key];
    return (
        v !== undefined && ((typeof v !== 'function' && key !== '__proto__') || !(key in Object.prototype) || Object.hasOwn(object, key))
    );
}

export function countValues(v: Loose, withDefinitions = true): number {
    charge(typeof v === 'string' ? 1 + (v.length >> 3) : 1);
    let count = 1;
    if (Array.isArray(v)) for (let i = 0; i !== v.length; i++) count += countValues(v[i]);
    else if (typeof v === 'object') {
        let first;
        let keys = 0;
        for (const key in v) {
            first ??= key;
            keys++;
            charge(key.length >> 3);
            const skipped =
                key === '$defs' || key === 'definitions' ? !withDefinitions : key === 'description' && typeof v[key] === 'string';
            count += skipped ? 1 : countValues(v[key]);
        }
        chargeKeys(keys, first, v);
    }
    return count;
}

export const isContainer = (v: unknown): v is Record<string, Loose> => typeof v === 'object' && v !== null;

const isPlain = (v: object) => Array.isArray(v) || (Object.getPrototypeOf(Object.getPrototypeOf(v) ?? v) ?? null) === null;

// V8 sets aside a slot for every integer below a key such as "1023", unless the object has had a key as large as this.
export const FAR = 2 ** 30;

export function copy(v: Loose): Loose {
    if (!isContainer(v)) return v;
    keep(6);
    if (Array.isArray(v)) {
        keep(v.length);
        const items = [...v];
        for (let i = 0; i !== items.length; i++) if (typeof items[i] === 'object') items[i] = copy(items[i]);
        return items;
    }
    if (!isPlain(v)) return v;
    const keys = Object.keys(v);
    keep(4 * keys.length);
    const entries = keys.map(key => [key, copy(v[key])]);
    if (Number.isNaN(Number(keys[0]))) return Object.fromEntries(entries);
    keep(8);
    charge(8 * keys.length);
    const made = Object.fromEntries([[FAR, 0], ...entries]);
    if (!Object.hasOwn(v, FAR)) delete made[FAR];
    return made;
}

// Dates, regular expressions and the like are compared by what they stand for.
const unwrap = (v: object) => (v.valueOf() === v ? String(v) : v.valueOf());

// Inside for-in, V8 makes this free, unlike Object.hasOwn.
const { hasOwnProperty } = Object.prototype;

export function sameText(value: unknown, text: string): boolean {
    if (typeof value !== 'string' || value.length !== text.length) return false;
    charge(1 + (text.length >> 3));
    return value === text;
}

const isSmall = (n: number) => n === Math.trunc(n) && Math.abs(n) < 2 ** 31;
const double = new Float64Array(1);
const bits = new Uint16Array(double.buffer);

// Stands for a scalar in a Map or Set, and cannot be chosen to collide there. Undefined if the value has no such key.
export function keyOf(v: unknown): unknown {
    if (typeof v === 'number') {
        charge(4);
        if (isSmall(v) || Number.isNaN(v)) return `#${v}`;
        // Some numbers are very slow to print, so their bits stand for them.
        double[0] = v;
        return String.fromCodePoint(36, bits[0]!, bits[1]!, bits[2]!, bits[3]!);
    }
    if (typeof v !== 'string') return isContainer(v) ? undefined : v;
    if (v.length > MAX_HASHED - 1) return undefined;
    charge(2 + (v.length >> 3));
    return maybeNumeral(v) ? `!${v}` : v;
}

export function equal(a: unknown, b: unknown): boolean {
    if (typeof a === 'string') return sameText(b, a);
    if (a === b) return true;
    if (!isContainer(a) || !isContainer(b)) return Number.isNaN(a) && Number.isNaN(b);
    if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && equalItems(a, b);
    const plain = (a.constructor === Object && b.constructor === Object) || (isPlain(a) && isPlain(b));
    if (!plain && (a.constructor !== b.constructor || unwrap(a) !== unwrap(b))) return false;
    const keys = keysOf(a);
    charge(2 * keys.length);
    for (const key of keys) if (!equal(a[key], b[key]) || !hasOwnProperty.call(b, key)) return false;
    return keys.length === keysOf(b).length;
}

export function includes(values: unknown[], v: unknown): boolean {
    charge(values.length);
    for (let i = 0; i !== values.length; i++) if (equal(values[i], v)) return true;
    return false;
}

function equalItems(a: unknown[], b: unknown[]): boolean {
    if (a.length !== b.length) return false;
    charge(a.length);
    for (let i = 0; i !== a.length; i++) if (!equal(a[i], b[i])) return false;
    return true;
}

// Up to this many items are compared in pairs.
const FEW_ITEMS = 12;
const HASH_DEPTH = 32;

// eslint-disable-next-line unicorn/no-new-array -- A typed array is compact, but it and Array.from() are slow to create.
const zeros = (length: number) => (length > 1024 ? new Int32Array(length) : new Array<number>(length).fill(0));

function differInPairs(items: unknown[]): boolean {
    for (let i = 1; i < items.length; i++) for (let j = 0; j < i; j++) if (equal(items[i], items[j])) return false;
    return true;
}

// The two equal items that Ajv names. If the items are declared to be of scalar `kinds`, it picks another pair and skips other kinds.
export function findTwins(items: unknown[], kinds = ANY, depth = 0): { i: number; j: number } | null {
    charge(3 * items.length);
    if (items.length <= FEW_ITEMS && differInPairs(items)) return null;
    charge(32);
    // A Set takes much more memory, and items can be chosen to collide in it unmetered.
    const shift = Math.clz32(items.length + (items.length >> 1));
    const table = zeros(1 << (32 - shift));
    const hashes = zeros(items.length);
    let twins = null;
    for (let i = 0; i !== items.length; i++) {
        const item = items[i];
        if (kinds < ARRAY && (kindOf(item) & kinds) === 0) continue;
        const hash = (hashes[i] = hashOf(item, depth));
        let at = hash >>> shift;
        for (let j; (j = table[at]! - 1) >= 0; at = (at + 1) & (table.length - 1)) {
            charge(1);
            if (hashes[j] !== hash) continue;
            // Containers are only looked into once two of them are alike.
            if (depth === 0 && isContainer(item)) return findTwins(items, kinds, HASH_DEPTH);
            if (!equal(items[j], item)) continue;
            if (kinds >= ARRAY) twins = { i, j };
            else if (twins === null || j > twins.i) twins = { i: j, j: i };
            break;
        }
        table[at] = i + 1;
    }
    return twins;
}

const mix = (hash: number, n: number) => Math.imul((hash << 5) ^ (hash >>> 27) ^ n, 0x9e_37_79_b1);

function hashOf(v: unknown, depth: number): number {
    let hash = 1;
    if (typeof v === 'number' && isSmall(v)) return mix(2, v);
    if (!isContainer(v)) {
        const text = String(typeof v === 'number' ? keyOf(v) : v);
        charge(2 + (text.length >> 3));
        for (let i = 0; i !== text.length; i++) hash = mix(hash, text.codePointAt(i)!);
    } else if (Array.isArray(v)) {
        hash = ~v.length;
        if (depth > 0) charge(1 + v.length);
        for (let i = 0; depth > 0 && i !== v.length; i++) hash = mix(hash, hashOf(v[i], depth - 1));
    } else if (depth > 0) {
        if (v.constructor !== Object && !isPlain(v)) hash = hashOf(unwrap(v), 0);
        // A sum does not depend on the order of the keys.
        for (const key of keysOf(v)) hash = (hash + mix(hashOf(key, 0), hashOf(v[key], depth - 1))) >>> 0;
    }
    return mix(hash, 3);
}

export function codePoints(text: string): number {
    let count = 0;
    charge(text.length >> 3);
    for (let i = 0; i < text.length; count++) i += text.codePointAt(i)! > 0xff_ff ? 2 : 1;
    return count;
}

function decimal(n: number): [digits: bigint, exponent: number] {
    const [digits = '', exponent] = n.toExponential().replace('.', '').split('e');
    return [BigInt(digits), Number(exponent) - digits.length];
}

// Integers below this have few enough digits for any decimal scaling of them to survive as a double.
const EXACT = 1e15;

// The power of ten that makes a number whole, or Infinity if that takes too many digits.
export function scaleOf(n: number): number {
    for (let scale = 1; scale <= EXACT && Math.abs(n * scale) < EXACT; scale *= 10) if (Math.round(n * scale) / scale === n) return scale;
    return Infinity;
}

// Divides the numbers as they are written in decimal, so that 0.3 is a multiple of 0.1.
export function isMultiple(v: number, of: number, scale = scaleOf(of)): boolean {
    const units = Math.round(v * scale);
    if (Math.abs(units) < EXACT) return units / scale === v && Number.isInteger(units / Math.round(of * scale));
    return isLongMultiple(v, of);
}

function isLongMultiple(v: number, of: number): boolean {
    if (Number.isSafeInteger(v) && Number.isSafeInteger(of)) return v % of === 0;
    if (of === 0 || !Number.isFinite(v) || !Number.isFinite(of)) return v / of === 0;
    charge(128);
    const [a, aExponent] = decimal(Math.abs(v));
    const [b, bExponent] = decimal(Math.abs(of));
    const scale = 10n ** BigInt(Math.abs(aExponent - bExponent));
    return (aExponent > bExponent ? (a * scale) % b : a % (b * scale)) === 0n;
}

// The engine's one flat copy of a text, which it keeps for property names. Without a prototype, the object leaves no shape behind.
export const intern = (text: string): string => (text.length > MAX_HASHED ? text : Object.keys({ __proto__: null, [text]: 0 })[0]!);

export function escapeKey(key: string): string {
    const special = key.includes('~') || key.includes('/');
    // A copy is likely to be kept, so it counts for more.
    charge(special ? 8 * key.length : 1 + (key.length >> 3));
    // Unlike replaceAll(), this does not leave an object behind for every replacement.
    return special ? key.split('~').join('~0').split('/').join('~1') : key;
}

export const unescapeKey = (token: string): string => (token.includes('~') ? token.replaceAll('~1', '/').replaceAll('~0', '~') : token);
