import { Validator } from '@cfworker/json-schema';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Case } from './index.ts';

type Schema = Case['schema'];

/** Payloads of each verdict per schema. Schemas that allow fewer distinct values get fewer. */
const COUNT = { input: 8, output: 4, protocol: 4 };

// prettier-ignore
const WORDS = "fix the retry logic when a request times out and update tests for streaming client server cache release notes add support remove unused option from config parser should handle empty response before closing connection".split(" ");

class Random {
    state = 0x811c9dc5;

    constructor(seed: string) {
        for (const c of seed) this.state = Math.imul(this.state ^ c.charCodeAt(0), 0x01000193);
    }

    /** mulberry32 */
    next(): number {
        let t = (this.state = (this.state + 0x6d2b79f5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    }

    int(min: number, max: number): number {
        return min + Math.floor(this.next() * (max - min + 1));
    }

    pick<T>(items: readonly T[]): T {
        return items[this.int(0, items.length - 1)];
    }

    shuffle<T>(items: readonly T[]): T[] {
        const out: T[] = [];
        for (const item of items) out.splice(this.int(0, out.length), 0, item);
        return out;
    }

    words(min: number, max: number, separator = ' '): string {
        return Array.from({ length: this.int(min, max) }, () => this.pick(WORDS)).join(separator);
    }
}

/** A string of roughly the length and content that the property's name suggests. */
function string(random: Random, schema: Schema, key: string): string {
    const name = key.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    const hex = (length: number) => Array.from({ length }, () => random.int(0, 15).toString(16)).join('');
    if (schema.format === 'date-time' || /(_at|date|since|until)$/.test(name)) {
        return new Date(random.int(1.7e9, 1.79e9) * 1000).toISOString().replace('.000', '');
    }
    if (schema.format === 'uri' || /ur[il]s?$/.test(name)) return `https://example.com/${random.words(2, 5, '/')}`;
    if (schema.format === 'uuid' || /(udid|simulator_id|device_id)$/.test(name)) {
        return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
    }
    if (schema.format === 'email' || name.endsWith('email')) return `${random.words(1, 2, '.')}@example.com`;
    if (schema.pattern) {
        const pattern = new RegExp(schema.pattern, 'u');
        const candidates = [`e${random.int(1, 400)}`, hex(32), hex(16), random.words(1, 1), `${random.int(1, 30)}d`];
        return candidates.find(candidate => pattern.test(candidate)) ?? '';
    }
    if (/(sha|oid|hash)$/.test(name)) return hex(40);
    if (/(cursor|^after|node_id)$/.test(name)) return btoa(`cursor:${hex(14)}`);
    if (/(^|_)u?ids?$/.test(name)) return String(random.int(1000, 99_999_999));
    if (/(paths?|filename|dir|source|destination)$/.test(name)) return `src/${random.words(1, 4, '/')}.ts`;
    if (/^(body|contents?|text|patch|diff|html|raw|prompt|thought|function)$/.test(name)) {
        return random.words(10, 90) + random.pick(['.', '.', '.\n', ' ✅', ' 🎉']);
    }
    if (/(title|message|description|query|summary|comment|reason|note|bio|error|steps)$/.test(name)) {
        return random.words(3, 12);
    }
    return random.words(1, 2, '-');
}

function forbids(schema: any): boolean {
    if (schema === false) return true;
    return Boolean(schema.not) && Object.keys(schema.not).every(key => key === 'description');
}

/** One candidate value. It follows the common keywords; the caller discards wrong guesses. */
function sample(random: Random, root: Schema, kind: Case['kind'], branch: number): unknown {
    // Items of one list mostly share a shape, as they do when a server serialises a struct.
    const presence = new Map<string, number>();

    // The outermost union's branch is given, or discarding would favour its simplest branch.
    let outermost = true;
    function choose(branches?: unknown[]): unknown {
        if (!branches) return undefined;
        if (!outermost) return random.pick(branches);
        outermost = false;
        return branches[branch % branches.length];
    }

    function flatten(schema: unknown): Schema {
        if (typeof schema !== 'object' || schema === null) return {};
        const { $ref, allOf = [], anyOf, oneOf, ...merged } = schema as Schema;
        const parts = [...allOf, choose(anyOf), choose(oneOf)];
        if ($ref)
            parts.push(
                $ref
                    .split('/')
                    .slice(1)
                    .reduce((s: Schema, key: string) => s[key], root)
            );
        for (const part of parts.map(flatten)) {
            const properties = { ...merged.properties };
            for (const [key, value] of Object.entries(part.properties ?? {})) {
                if (forbids(value)) delete properties[key];
                else properties[key] = key in properties ? { allOf: [properties[key], value] } : value;
            }
            const required = [...new Set([...(merged.required ?? []), ...(part.required ?? [])])];
            Object.assign(merged, part, { properties, required });
        }
        return merged;
    }

    function object(schema: Schema, path: string, lists: number): unknown {
        const declared = Object.keys(schema.properties ?? {});
        const required: string[] = schema.required ?? [];
        // Go servers sort `properties`, and only `required` keeps the order that fields are written in.
        const inOrder = declared.filter(key => required.includes(key)).join() === required.join();
        let keys = [...new Set(inOrder ? declared : [...required, ...declared])].filter(key => {
            if (required.includes(key)) return true;
            const at = `${path}/${key}`;
            if (!presence.has(at)) presence.set(at, kind === 'input' ? 0.4 : random.pick([1, 1, 1, 0.5, 0]));
            return random.next() < presence.get(at)! && at.split('/').length < 10;
        });
        // Models do not always write arguments in the order the schema lists them.
        if (kind === 'input' && random.next() < 0.25) keys = random.shuffle(keys);
        const out: Record<string, unknown> = {};
        for (const key of keys) out[key] = value(schema.properties?.[key], `${path}/${key}`, lists);
        if (declared.length === 0 && schema.additionalProperties !== false && path !== '') {
            for (let n = random.int(1, 3); n > 0; n--) {
                out[random.words(1, 2, '_')] = value(schema.additionalProperties, `${path}/value`, lists);
            }
        }
        return out;
    }

    function value(source: unknown, path: string, lists: number): unknown {
        const schema = flatten(source);
        if ('const' in schema) return schema.const;
        if (schema.enum) return random.pick(schema.enum);
        const name = path.slice(path.lastIndexOf('/') + 1);
        const types: string[] = [schema.type ?? (Object.keys(schema.properties ?? {}).length > 0 ? 'object' : 'string')].flat();
        const type = types.includes('null') && random.next() < 0.1 ? 'null' : types.find(t => t !== 'null');
        switch (type) {
            case 'object':
                return object(schema, path, lists);
            case 'array': {
                const usual = lists > 0 ? random.int(0, 3) : kind === 'input' ? random.int(1, 4) : random.int(1, 10);
                const length = Math.min(Math.max(usual, schema.minItems ?? 0), schema.maxItems ?? Infinity);
                return Array.from({ length }, () => value(schema.items, path, lists + 1));
            }
            case 'string':
                return string(random, schema, name)
                    .padEnd(schema.minLength ?? 0, 'x')
                    .slice(0, schema.maxLength);
            case 'integer':
            case 'number': {
                const min = Math.max(schema.minimum ?? (schema.exclusiveMinimum ?? -1) + 1, 0);
                const usual = /(^id|_id|Id)$/.test(name) ? 4e9 : random.pick([10, 100, 5000]);
                return random.int(min, Math.min(min + usual, schema.maximum ?? Infinity));
            }
            case 'boolean':
                return random.next() < 0.5;
            default:
                return null;
        }
    }

    return value(root, '', 0);
}

/** Mistakes that callers make. Each edits one place, and may turn out to be harmless there. */
const MISTAKES: ((parent: any, key: string) => unknown)[] = [
    (parent, key) => (parent[key] = typeof parent[key] === 'string' ? 42 : JSON.stringify(parent[key]).slice(0, 80)),
    (parent, key) => (Array.isArray(parent) ? parent.splice(0) : delete parent[key]),
    (parent, key) => {
        const old = parent[key];
        if (typeof old === 'string') parent[key] = old === old.toUpperCase() ? old.toLowerCase() : old.toUpperCase();
        if (typeof old === 'number') parent[key] = old % 2 ? -1 : 1e6 + 0.5;
    },
    (parent, key) => Array.isArray(parent) || (parent[`${key}_extra`] = true)
];

function places(value: unknown): [parent: unknown, key: string][] {
    if (typeof value !== 'object' || value === null) return [];
    return Object.entries(value).flatMap(([key, child]): [unknown, string][] => [[value, key], ...places(child)]);
}

/** The verdict that Ajv and @cfworker/json-schema agree on, or undefined if it depends on `format`. */
function referee(schema: Schema): (value: unknown) => boolean | undefined {
    const draft7 = /draft-0[67]/.test(schema.$schema ?? '');
    const [withFormats, withoutFormats] = [true, false].map(validateFormats => {
        const ajv = new (draft7 ? Ajv : Ajv2020)({
            strict: false,
            validateSchema: false,
            validateFormats
        });
        return addFormats.default(ajv).compile(schema);
    });
    const second = new Validator(structuredClone(schema), draft7 ? '7' : '2020-12');
    return value => {
        const verdict = withFormats(value);
        if (verdict !== withoutFormats(value)) return undefined;
        if (verdict !== second.validate(value).valid) throw new Error(`Validators disagree on ${JSON.stringify(value)}`);
        return verdict;
    };
}

/** Deterministic payloads for a schema. Valid ones are generated unless real `examples` are given. */
export function payloads(
    { name, kind, schema }: Pick<Case, 'name' | 'kind' | 'schema'>,
    examples?: unknown[]
): Pick<Case, 'valid' | 'invalid'> {
    const random = new Random(`${name}:${kind}`);
    const verdict = referee(schema);

    function collect(expected: boolean, candidate: (attempt: number, count: number) => unknown): unknown[] {
        const found = new Set<string>();
        for (let attempt = 0; attempt < 2000 && found.size < COUNT[kind]; attempt++) {
            const value = candidate(attempt, found.size);
            if (verdict(value) === expected) found.add(JSON.stringify(value));
        }
        return [...found].map(json => JSON.parse(json));
    }

    if (examples?.some(example => !verdict(example))) throw new Error(`${name} has an invalid example`);
    const first = random.int(0, 99);
    const valid = examples ?? collect(true, (attempt, count) => sample(random, schema, kind, first + count + (attempt >> 8)));
    if (valid.length === 0) throw new Error(`Could not generate a valid ${kind} for ${name}`);

    const invalid = collect(false, attempt => {
        const value = structuredClone(valid[attempt % valid.length]);
        const place = random.pick(places(value));
        if (place) random.pick(MISTAKES)(...place);
        return value;
    });
    // A tool without parameters can only be given the wrong type.
    if (invalid.length === 0 && verdict([]) === false) invalid.push([]);
    return { valid, invalid };
}
