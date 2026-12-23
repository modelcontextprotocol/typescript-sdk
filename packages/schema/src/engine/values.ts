// Operations on JSON values.
import type { Loose } from './types';

// Inherited properties count, as they do in Ajv, except for those that every object has.
export function has(object: Loose, key: string): boolean {
    const v = object[key];
    return (
        v !== undefined && ((typeof v !== 'function' && key !== '__proto__') || !(key in Object.prototype) || Object.hasOwn(object, key))
    );
}

export function assign(object: Loose, key: string | number, value: unknown): void {
    if (key === '__proto__') Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
    else object[key] = value;
}

export const isContainer = (v: unknown): v is Record<string, Loose> => typeof v === 'object' && v !== null;

const isPlain = (v: object) => Array.isArray(v) || (Object.getPrototypeOf(Object.getPrototypeOf(v) ?? v) ?? null) === null;

export function copy(v: Loose): Loose {
    if (!isContainer(v)) return v;
    if (Array.isArray(v)) {
        const items = [...v];
        for (let i = 0; i !== items.length; i++) if (typeof items[i] === 'object') items[i] = copy(items[i]);
        return items;
    }
    return isPlain(v) ? Object.fromEntries(Object.entries(v).map(([key, member]) => [key, copy(member)])) : v;
}

// Dates, regular expressions and the like are compared by what they stand for.
const unwrap = (v: object) => (v.valueOf() === v ? String(v) : v.valueOf());

// Inside for-in, V8 makes this free, unlike Object.hasOwn.
const { hasOwnProperty } = Object.prototype;

export function equal(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!isContainer(a) || !isContainer(b)) return Number.isNaN(a) && Number.isNaN(b);
    if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && equalItems(a, b);
    const plain = (a.constructor === Object && b.constructor === Object) || (isPlain(a) && isPlain(b));
    if (!plain && (a.constructor !== b.constructor || unwrap(a) !== unwrap(b))) return false;
    let size = 0;
    for (const key in a) {
        if (!hasOwnProperty.call(a, key)) continue;
        if (!equal(a[key], b[key]) || !hasOwnProperty.call(b, key)) return false;
        size++;
    }
    return size === Object.keys(b).length;
}

function equalItems(a: unknown[], b: unknown[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i !== a.length; i++) if (!equal(a[i], b[i])) return false;
    return true;
}

// Up to this many items are compared in pairs.
const FEW_ITEMS = 12;

export function isUnique(items: unknown[]): boolean {
    if (items.length > FEW_ITEMS) {
        const ids = items.some(item => isContainer(item)) ? items.map(item => canonical(item)) : items;
        return new Set(ids).size === items.length;
    }
    for (let i = 1; i < items.length; i++) for (let j = 0; j < i; j++) if (equal(items[i], items[j])) return false;
    return true;
}

// Text that is the same for equal values.
export function canonical(v: unknown): string {
    if (!isContainer(v)) return typeof v === 'string' ? `${v.length}"${v}` : String(v);
    if (Array.isArray(v)) return `[${v.map(item => canonical(item))}]`;
    const members = Object.keys(v)
        .toSorted()
        .map(key => `${canonical(key)}:${canonical(v[key])}`);
    return `${isPlain(v) ? '' : canonical(String(unwrap(v)))}{${members}}`;
}

export function codePoints(text: string): number {
    let count = 0;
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
    const [a, aExponent] = decimal(Math.abs(v));
    const [b, bExponent] = decimal(Math.abs(of));
    const scale = 10n ** BigInt(Math.abs(aExponent - bExponent));
    return (aExponent > bExponent ? (a * scale) % b : a % (b * scale)) === 0n;
}

export const escapeKey = (key: string): string =>
    key.includes('~') || key.includes('/') ? key.replaceAll('~', '~0').replaceAll('/', '~1') : key;
export const unescapeKey = (token: string): string => (token.includes('~') ? token.replaceAll('~1', '/').replaceAll('~0', '~') : token);
