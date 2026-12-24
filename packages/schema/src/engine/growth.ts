// Whatever validation builds on first use can be dropped between calls. A metered call lists what it adds, so that it can be.
import { meter } from './meter';
import type { Extra, Rule } from './rule';
import type { Loose } from './types';

// An entry is three items: an object, a key and the old value, or a function and two blanks. A unit is about 16 bytes.
export const growth = { entries: [] as Loose[], units: 0 };

export function grow(units: number, holder?: object, key?: PropertyKey, old?: unknown): void {
    if (!meter.running) return;
    if (holder) growth.entries.push(holder, key, old);
    growth.units += holder ? units + 2 : units;
}

export function cache<T extends object, K extends keyof T, V extends T[K]>(holder: T, key: K, value: V, units: number): V {
    if (holder[key] !== value) grow(units, holder, key, holder[key]);
    return (holder[key] = value);
}

export const extraOf = (rule: Rule): Extra => rule.extra ?? cache(rule, 'extra', {}, 4);

export function undo(entries: Loose[]): void {
    for (let i = entries.length - 3; i >= 0; i -= 3) {
        if (typeof entries[i] === 'function') entries[i]();
        else entries[i][entries[i + 1]] = entries[i + 2];
    }
}
