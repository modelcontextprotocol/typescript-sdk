// Each kind of value is one bit, so a set of types is a mask. The values are literals so that bundlers inline them.
import { meter } from './meter';

export const STRING = 1;
export const INTEGER = 2;
export const FRACTION = 4;
export const BOOLEAN = 8;
export const NULL = 16;
export const INFINITE = 32;
export const NAN = 64;
export const OTHER = 128;
export const ARRAY = 256;
export const OBJECT = 512;
export const NUMBER = 102; // INTEGER | FRACTION | INFINITE | NAN
export const ANY = 1023;

// How much to say about a failure. BRANCH is FIRST inside anyOf or oneOf, where Ajv reports slightly more.
export const QUIET = 0;
export const FIRST = 1;
export const BRANCH = 2;
export const ALL = 3;

export const kindOf = (v: unknown): number => {
    if (typeof v === 'string') return STRING;
    if (typeof v === 'number') return Number.isInteger(v) ? INTEGER : v - v === 0 ? FRACTION : Number.isNaN(v) ? NAN : INFINITE;
    if (v === null) return NULL;
    if (v === true || v === false) return BOOLEAN;
    return Array.isArray(v) ? ARRAY : typeof v === 'object' ? OBJECT : OTHER;
};

export const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

export const TYPES = new Map<unknown, number>([
    ['string', STRING],
    ['integer', INTEGER | INFINITE],
    ['number', NUMBER],
    ['boolean', BOOLEAN],
    ['null', NULL],
    ['array', ARRAY],
    ['object', OBJECT]
]);

// The kinds of value that a `type` keyword admits.
export function kindsOf(type: unknown): number {
    let kinds = TYPES.get(type) ?? 0;
    if (kinds === 0) {
        for (const name of Array.isArray(type) ? type : type ? [type] : []) {
            // Nested arrays would copy their text at every level, and some numbers are slow to print.
            if (!TYPES.has(name))
                throw new Error(`type must be JSONType or JSONType[]: ${meter.running ? [type].flat(Infinity).slice(0, 16) : type}`);
            kinds |= TYPES.get(name)!;
        }
    }
    return kinds || ANY;
}
