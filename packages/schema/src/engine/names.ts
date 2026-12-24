import { charge, startsWithDigit } from './meter';
import type { Loose } from './types';

function spelled(name: Loose): Loose {
    if (typeof name !== 'string' || !startsWithDigit(name)) return name;
    charge(2 + (name.length >> 3));
    return `${name}!`;
}

// A Map for names from a schema. It keeps a numeral with a mark after it, so that numerals cannot be chosen to collide.
export class Names<K, V> extends Map<K, V> {
    override get(name: K): V | undefined {
        return super.get(spelled(name));
    }

    override has(name: K): boolean {
        return super.has(spelled(name));
    }

    override set(name: K, value: V): this {
        return super.set(spelled(name), value);
    }

    override delete(name: K): boolean {
        return super.delete(spelled(name));
    }

    // Unlike Map's own ways of listing names, this gives them without the mark.
    list(): [K, V][] {
        return [...this].map(([name, value]: Loose) => [
            typeof name === 'string' && startsWithDigit(name) ? name.slice(0, -1) : name,
            value
        ]);
    }
}
