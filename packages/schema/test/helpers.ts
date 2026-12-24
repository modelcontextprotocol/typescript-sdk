import { readdirSync, readFileSync } from 'node:fs';

export function deepFreeze<T>(value: T): T {
    const pending: unknown[] = [value];
    for (const item of pending) {
        if (typeof item !== 'object' || item === null || Object.isFrozen(item)) continue;
        for (const child of Object.values(Object.freeze(item))) pending.push(child);
    }
    return value;
}

export interface CorpusCase {
    name: string;
    schema: Record<string, unknown>;
    valid: unknown[];
    invalid: unknown[];
}

/** Schemas from real MCP servers, with payloads. */
export function loadCorpus(): { id: string; cases: CorpusCase[] }[] {
    const folder = new URL('../bench/corpus/data/', import.meta.url);
    return readdirSync(folder)
        .filter(name => name.endsWith('.json'))
        .map(name => {
            const { id, cases, $defs } = JSON.parse(readFileSync(new URL(name, folder), 'utf8'));
            return { id, cases: cases.map((c: CorpusCase) => ($defs ? { ...c, schema: { ...c.schema, $defs } } : c)) };
        });
}

const DETAIL = /(?<=allowed values|constant|(?:additional|unevaluated) properties|name must be valid) \(.*?\)(?=, data|$)/g;

/** A message from SchemaValidator, without what it adds to Ajv's text. */
export const withoutDetails = (message: string | undefined) => message?.replaceAll(DETAIL, '');

export const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
export const key = (i: number) => `k${i.toString(36)}`;
export const named = (n: number, make: (i: number) => unknown) => Object.fromEntries(times(n, i => [key(i), make(i)]));

export function nest<T>(depth: number, wrap: (inner: T, level: number) => T, inner: T): T {
    for (let level = 0; level < depth; level++) inner = wrap(inner, level);
    return inner;
}
