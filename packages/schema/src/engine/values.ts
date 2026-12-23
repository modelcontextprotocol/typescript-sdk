// Operations on JSON values.
import { charge, chargeKeys, keep, MAX_HASHED, maybeNumeral, meter } from './meter';
import type { Loose } from './types';

// Inherited properties count, as they do in Ajv, except for those that every object has.
export function has(object: Loose, key: string): boolean {
    const v = object[key];
    return (
        v !== undefined && ((typeof v !== 'function' && key !== '__proto__') || !(key in Object.prototype) || Object.hasOwn(object, key))
    );
}

export function countValues(v: Loose): number {
    charge(typeof v === 'string' ? 1 + (v.length >> 3) : 1);
    let count = 1;
    if (Array.isArray(v)) for (let i = 0; i !== v.length; i++) count += countValues(v[i]);
    else if (typeof v === 'object') {
        for (const key in v) {
            charge(key.length >> 3);
            count += key === 'description' && typeof v[key] === 'string' ? 1 : countValues(v[key]);
        }
    }
    return count;
}

export function assign(object: Loose, key: string | number, value: unknown): void {
    if (key === '__proto__') Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
    else object[key] = value;
}

export const isContainer = (v: unknown): v is Record<string, Loose> => typeof v === 'object' && v !== null;

const isPlain = (v: object) => Array.isArray(v) || (Object.getPrototypeOf(Object.getPrototypeOf(v) ?? v) ?? null) === null;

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
    return Object.fromEntries(keys.map(key => [key, copy(v[key])]));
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

// Stands for a scalar in a Map or Set, and cannot be chosen to collide there. Undefined if the value has no such key.
export function keyOf(v: unknown): unknown {
    if (typeof v === 'number') {
        charge(4);
        return `#${v}`;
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

export function keysOf(object: object): string[] {
    const keys = Object.keys(object);
    chargeKeys(keys.length);
    return keys;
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

const MANY_ITEMS = 256;
const HASH_DEPTH = 32;

// A Set takes a lot of memory and items can be chosen to collide in it, so a metered call uses findTwins().
export const isCrowd = (items: unknown[]): boolean => items.length > MANY_ITEMS && meter.running;

export function findTwins(items: unknown[]): { i: number; j: number } | null {
    charge(32 + 2 * items.length);
    const shift = Math.clz32(items.length + (items.length >> 1));
    const table = new Int32Array(2 ** (32 - shift));
    const hashes = new Int32Array(items.length);
    for (let i = 0; i !== items.length; i++) {
        const hash = (hashes[i] = hashOf(items[i], HASH_DEPTH));
        let at = hash >>> shift;
        for (; table[at] !== 0; at = (at + 1) % table.length) {
            const j = table[at]! - 1;
            if (hashes[j] === hash && equal(items[j], items[i])) return { i, j };
            charge(1);
        }
        table[at] = i + 1;
    }
    return null;
}

const mix = (hash: number, n: number) => Math.imul((hash << 5) ^ (hash >>> 27) ^ n, 0x9e_37_79_b1);

function hashOf(v: unknown, depth: number): number {
    let hash = 1;
    if (typeof v === 'number' && v === Math.trunc(v) && Math.abs(v) < 2 ** 31) return mix(2, v);
    if (!isContainer(v)) {
        const text = String(v);
        charge(2 + (text.length >> 3));
        for (let i = 0; i !== text.length; i++) hash = mix(hash, text.codePointAt(i)!);
    } else if (depth > 0 && Array.isArray(v)) {
        charge(1 + v.length);
        for (let i = 0; i !== v.length; i++) hash = mix(hash, hashOf(v[i], depth - 1));
    } else if (depth > 0) {
        // A sum does not depend on the order of the keys.
        for (const key of keysOf(v)) hash = (hash + mix(hashOf(key, 0), hashOf(v[key], depth - 1))) >>> 0;
    }
    return mix(hash, 3);
}

export function isUnique(items: unknown[]): boolean {
    if (items.length > FEW_ITEMS) return meter.running ? findTwins(items) === null : new Set(identities(items)).size === items.length;
    charge(3 * items.length);
    for (let i = 1; i < items.length; i++) for (let j = 0; j < i; j++) if (equal(items[i], items[j])) return false;
    return true;
}

// The items, with equal containers replaced by one of them. It looks inside a container only while another is still alike.
export function identities(items: unknown[]): unknown[] {
    const containers: number[] = [];
    for (let i = 0; i !== items.length; i++) {
        const item = items[i];
        if (isContainer(item)) containers.push(i);
        const length = typeof item === 'string' ? item.length : 0;
        // In a Map, an item may be compared with each one before it.
        if (meter.running) charge(4 + i + (length >> 3) * (length > MAX_HASHED ? 1 + i : 1));
    }
    if (containers.length < 2) return items;
    const ids = [...items];
    const parts = [...items] as unknown[][];
    const sizes = containers.map(i => (Array.isArray(items[i]) ? ~items[i].length : keysOf(items[i]!).length));
    const pending = regroup(containers, sizes, 0, []);
    while (pending.length > 0) {
        const { members, compared } = pending.pop()!;
        if (compared === 0) for (const i of members) parts[i] = partsOf(items[i]);
        if (compared === parts[members[0]!]!.length) for (const i of members) ids[i] = items[members[0]!];
        else regroup(members, identities(members.map(i => parts[i]![compared])), compared + 1, pending);
    }
    return ids;
}

// The indexes of containers whose first parts are equal.
interface Alike {
    members: number[];
    compared: number;
}

function regroup(indexes: number[], keys: unknown[], compared: number, into: Alike[]): Alike[] {
    const groups = new Map<unknown, number[]>();
    charge(8 * keys.length);
    for (let n = 0; n !== keys.length; n++) {
        const members = groups.get(keys[n]);
        if (members === undefined) groups.set(keys[n], [indexes[n]!]);
        else if (members.push(indexes[n]!) === 2) into.push({ members, compared });
    }
    return into;
}

function partsOf(v: Loose): unknown[] {
    if (Array.isArray(v)) return v;
    const keys = keysOf(v).toSorted();
    for (const key of keys) charge((key.length >> 3) * (32 - Math.clz32(keys.length)));
    return [...keys.map(key => v[key]), ...keys, isPlain(v) || v.constructor, isPlain(v) || unwrap(v)];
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

export function escapeKey(key: string): string {
    const special = key.includes('~') || key.includes('/');
    // A copy is likely to be kept, so it counts for more.
    charge(special ? 8 * key.length : 1 + (key.length >> 3));
    // Unlike replaceAll(), this does not leave an object behind for every replacement.
    return special ? key.split('~').join('~0').split('/').join('~1') : key;
}

export const unescapeKey = (token: string): string => (token.includes('~') ? token.replaceAll('~1', '/').replaceAll('~0', '~') : token);
