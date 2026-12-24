// The walks over a schema that come before compiling, and that can find it to have been compiled already.
import { limitName } from '../engine/meter';
import type { Shared } from '../engine/share';
import { entryFor } from '../engine/share';
import type { Loose } from '../engine/types';

const MAX_SIZE = 2_000_000;
const MAX_DEPTH = 256;
const MAX_SHARED_SIZE = 200_000;

// An ordinary server repeats fewer schemas than this, and starts sooner without sharing.
const SHARE_AFTER = 200;
let repeats = 0;

interface Measure {
    // About the length of the schema's JSON text, and never more.
    size: number;
    // How much of that is descriptions, which compiling never reads.
    prose: number;
    // Made of lengths alone, which is enough to tell real schemas apart.
    hash: number;
    // The schema whose definitions are left out.
    target: unknown;
}

export function measure(container: Loose, into: Measure, depth: number, scale: number): Measure {
    if (depth > MAX_DEPTH * scale) throw new Error('schema is nested too deeply');
    if (Array.isArray(container)) {
        into.size += 2 * container.length;
        for (let i = 0; i !== container.length && into.size <= MAX_SIZE * scale; i++) {
            const v = container[i];
            if (typeof v === 'string') into.size += v.length + 1;
            else if (typeof v === 'object' && v !== null) measure(v, into, depth + 1, scale);
        }
    } else {
        for (const key in container) {
            if (container === into.target && (key === '$defs' || key === 'definitions')) continue;
            const v = container[key];
            limitName(key);
            into.size += key.length + (typeof v === 'string' ? v.length + 6 : 5);
            if (key === 'description' && typeof v === 'string') into.prose += v.length;
            if (typeof v !== 'object' || v === null || !Object.prototype.hasOwnProperty.call(container, key)) continue;
            const { prose } = into;
            measure(v, into, depth + 1, scale);
            // A literal is kept whole, whatever its keys are called.
            if (key === 'const' || key === 'enum') into.prose = prose;
        }
    }
    if (into.size > MAX_SIZE * scale) throw new Error('schema is too large');
    into.hash = (31 * into.hash + into.size) & 0x1_ff_ff_ff;
    return into;
}

// A target's definitions count only when they become targets themselves.
export function textIn(target: unknown, scale: number): number {
    const { size, prose } = measure([target], { size: 0, prose: 0, hash: 0, target }, 0, scale);
    return size - prose;
}

// No other token is an object.
const OPEN_ARRAY = {};
const OPEN_OBJECT = {};
const CLOSE = {};

// Compares a token with the one at an index, or adds it there. Returns the next index, or -1 from the first difference on.
const step = (tokens: unknown[], at: number, token: unknown) =>
    at === tokens.length ? tokens.push(token) : at >= 0 && tokens[at] === token ? at + 1 : -1;

function trace(tokens: unknown[], at: number, container: Loose): number {
    if (Array.isArray(container)) {
        at = step(tokens, at, OPEN_ARRAY);
        for (let i = 0; i !== container.length; i++) {
            const v = container[i];
            at = typeof v === 'object' && v !== null ? trace(tokens, at, v) : step(tokens, at, v);
        }
    } else {
        at = container.constructor === Object ? step(tokens, at, OPEN_OBJECT) : -1;
        for (const key in container) {
            if (at < 0 || !Object.prototype.hasOwnProperty.call(container, key)) return -1;
            const v = container[key];
            at = step(tokens, at, key);
            at = typeof v === 'object' && v !== null ? trace(tokens, at, v) : step(tokens, at, v);
        }
    }
    return step(tokens, at, CLOSE);
}

// The entry that a schema shares with equal ones that have the same settings, if it has been seen before.
export function twinOf(schemaAndSettings: unknown[], size: number, hash: number): Shared | undefined {
    // The size is part of the key, so an entry weighs the same whichever schema fills it.
    const entry = size > MAX_SHARED_SIZE ? undefined : entryFor((size << 12) | hash % 4093, size >> 2);
    return entry && ++repeats > SHARE_AFTER && trace(entry.tokens, 0, schemaAndSettings) > 0 ? entry : undefined;
}
