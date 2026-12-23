// Seeded schema + data + options fuzzer. Case n depends on n alone: FUZZ_SEED=n FUZZ_RUNS=1 replays it.
import { classFor, compare, failure, oracle, type Case, type Check, type Lib, type Outcome } from '../harness';
import { isObject } from '../spec';

export function random(seed: number) {
    const next = () => {
        let t = (seed = (seed + 0x6d2b79f5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
    return {
        int,
        chance: (p: number) => next() < p,
        pick: <const T>(list: readonly T[]) => list[int(0, list.length - 1)]!,
        many: <T>(min: number, max: number, make: () => T) => Array.from({ length: int(min, max) }, make)
    };
}

const TYPES = ['object', 'object', 'object', 'array', 'array', 'string', 'string', 'number', 'integer', 'boolean', 'null'];
const ODD_KEYS = ['a/b', '~0', 'a b', '%25', 'é', '0', 'length', '', '__proto__', 'toString', 'constructor', '\'"\\\n`${x}'];
const STRINGS = ['', 'a', 'b', 'ab', 'abc', '0', '1', '1.5', ' 2', 'true', 'false', 'null', '😀', '2024-02-29', 'a@b.co', 'https://a.b/c'];
const NUMBERS = [0, 1, 2, 3, 4, 10, -1, 0.5, 1.5, 2 ** 31];
const OPTIONS: [p: number, name: string, ...values: unknown[]][] = [
    [0.5, 'allErrors', true],
    [0.15, 'verbose', true],
    [0.2, 'coerceTypes', true, 'array'],
    [0.2, 'useDefaults', true, 'empty'],
    [0.2, 'removeAdditional', true, 'all', 'failing'],
    [0.2, 'strict', true, 'log', 'log', undefined],
    [0.02, 'validateSchema', true, 'log'],
    [0.15, 'discriminator', true],
    [0.05, '$data', true],
    [0.05, 'messages', false],
    [0.05, 'ownProperties', true],
    [0.05, 'validateFormats', false],
    [0.05, 'allowUnionTypes', true],
    [0.05, 'allowMatchingProperties', true]
];

export function generate(seed: number): Case {
    const { int, chance, pick, many } = random(seed);
    const dialect = pick([7, 2019, 2020, 2020]);
    const options: any = { strict: false, validateSchema: false };
    for (const [p, name, ...values] of OPTIONS) if (chance(p)) options[name] = pick(values);
    const mutating = options.coerceTypes || options.useDefaults || options.removeAdditional;
    const defs = dialect === 7 ? 'definitions' : '$defs';

    const key = () => (chance(0.025) ? pick(ODD_KEYS) : pick(['a', 'b', 'c', 'ab']));
    const unique = <T>(list: T[]) => [...new Map(list.map(x => [JSON.stringify(x), x])).values()];
    const keys = () => unique(many(1, 3, key));
    const map = (make: () => unknown, name = key) => Object.fromEntries(many(1, 3, () => [name(), make()]));
    const value = (depth = 2, type: string = pick(TYPES.slice(depth > 0 ? 0 : 5))): unknown => {
        if (type === 'object') return chance(0.15) ? {} : map(() => value(depth - 1));
        if (type === 'array') return many(0, 3, () => value(depth - 1));
        return pick<unknown>(type === 'string' ? STRINGS : type === 'boolean' ? [true, false] : type === 'null' ? [null] : NUMBERS);
    };

    // refs lists the targets that cannot loop. Moving into a property or an item makes all of them safe.
    const all = [`#/${defs}/x`, `#/${defs}/y`, '#'];
    function schema(depth: number, refs: string[], hint?: string): any {
        if (chance(0.07)) return pick([true, false, {}]);
        if (refs.length && chance(0.1)) return { $ref: pick(refs) };
        const type = hint && chance(0.8) ? hint : pick(TYPES.slice(depth > 0 ? 0 : 4));
        const here = () => schema(depth - 1, refs, type);
        const child = () => schema(depth - 1, all);
        const closing = () => (chance(0.6) ? false : child());
        const data = (x: unknown) => (options.$data && chance(0.4) ? { $data: pick(['/a', '/b', '/0', '0/a', '1/a', '0#']) } : x);
        const size = (of: string) => () => ({ [pick(['min', 'max']) + of]: data(int(0, 3)) });
        const bound = () => ({ [pick(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'])]: data(pick(NUMBERS)) });
        const properties = () => ({ properties: map(child), ...(chance(0.5) && { required: data(keys()) }) });
        const tagged = (tag: string) => ({
            properties: { ...map(child), kind: chance(0.7) ? { const: tag } : { enum: [tag, tag + tag] } },
            ...(chance(0.3) && { additionalProperties: false })
        });
        const parts: (() => object)[] = [
            () => (chance(0.5) ? { const: data(value(1, type)) } : { enum: data(unique([value(1, type), ...many(0, 2, () => value(1))])) })
        ];
        const offer = (when: unknown, ...more: (() => object)[]) => when && parts.push(...more);

        offer(
            type === 'string',
            size('Length'),
            () => ({ pattern: data(pick(['^a', 'b$', '^\\d+$', '^.$', '\\p{L}'])) }),
            () => ({ format: pick(['date', 'email', 'uri', 'int32', 'made-up']) })
        );
        offer(
            type === 'number' || type === 'integer',
            bound,
            bound,
            () => ({ multipleOf: data(pick([2, 3, 0.5])) }),
            () => ({ format: pick(['int32', 'double']) })
        );
        offer(type === 'array', size('Items'), () => ({ uniqueItems: data(chance(0.9)) }));
        offer(
            type === 'object',
            size('Properties'),
            () => ({ required: data(keys()) }),
            () => ({ [dialect === 7 || chance(0.2) ? 'dependencies' : 'dependentRequired']: map(keys) })
        );
        if (depth > 0) {
            offer(
                true,
                () => ({ [pick(['allOf', 'anyOf', 'oneOf'])]: many(1, 3, here) }),
                () => ({ [pick(['anyOf', 'oneOf'])]: many(2, 3, here) })
            );
            offer(true, () =>
                chance(0.4) ? { not: here() } : { if: here(), ...(chance(0.8) && { then: here() }), ...(chance(0.6) && { else: here() }) }
            );
            offer(refs.length && dialect > 7, () => ({ $ref: pick(refs) }));
            offer(
                type === 'array',
                () => ({ items: child() }),
                () => ({ items: child() }),
                () => ({
                    [dialect === 2020 ? 'prefixItems' : 'items']: many(1, 2, child),
                    ...(chance(0.5) && { [dialect === 2020 ? 'items' : 'additionalItems']: closing() })
                }),
                () => ({ contains: child(), ...(dialect > 7 && chance(0.5) && { ...size('Contains')(), ...size('Contains')() }) })
            );
            offer(
                type === 'object',
                properties,
                properties,
                properties,
                properties,
                () => ({ additionalProperties: closing() }),
                () => ({ ...properties(), additionalProperties: closing() }),
                () => ({ patternProperties: map(child, () => pick(['^a', 'b$', '^.$'])) }),
                () => ({ propertyNames: schema(depth - 1, refs, 'string') }),
                () => ({ [dialect === 7 ? 'dependencies' : 'dependentSchemas']: map(here) })
            );
            offer(
                type === 'object' && (options.useDefaults || options.removeAdditional),
                ...Array(6).fill(() => ({ ...properties(), additionalProperties: chance(0.5) ? schema(0, all) : chance(0.5) }))
            );
            offer(type === 'object' && options.discriminator, () => ({
                discriminator: { propertyName: 'kind' },
                required: ['kind'],
                oneOf: ['a', 'b'].map(tagged)
            }));
            offer(type === 'object' && dialect > 7, () => ({ unevaluatedProperties: closing() }));
            offer(type === 'array' && dialect > 7, () => ({ unevaluatedItems: closing() }));
        }
        const s: any = chance(0.75) ? { type: chance(0.15) ? unique([type, pick(TYPES)]) : type } : {};
        if (typeof s.type === 'string' && chance(0.08)) s.nullable = true;
        if (chance(options.useDefaults ? 0.4 : 0.03)) s.default = value(1, type);
        if (chance(0.01)) s[pick(['x-vendor', 'description', 'title'])] = 'text';
        return Object.assign(s, ...many(depth > 0 ? 1 : 0, Math.min(depth + 1, 4), () => pick(parts)()));
    }

    // Data follows the schema most of the time, so that it gets past the outer keywords.
    function sample(s: any, depth: number): unknown {
        if (!isObject(s) || depth < 0 || chance(0.08)) return value(Math.min(depth, 2));
        if (options.coerceTypes && depth < 4 && chance(0.3)) return chance(0.8) ? value(0) : [value(0)];
        if (s.$ref && chance(0.8)) return sample(s.$ref === '#' ? root : root[defs][s.$ref.at(-1)], depth - 1);
        if (('const' in s || Array.isArray(s.enum)) && chance(0.8)) return 'const' in s ? s.const : pick(s.enum);
        const { allOf, anyOf, oneOf, then, ...rest } = s;
        const branch: any = pick(oneOf ?? anyOf ?? allOf ?? [then]);
        if (isObject(branch))
            return sample(
                { ...rest, ...branch, properties: (rest.properties || branch.properties) && { ...rest.properties, ...branch.properties } },
                depth
            );
        if (s.properties) {
            const entries = Object.entries(s.properties).flatMap(([k, sub]) => (chance(0.8) ? [[k, sample(sub, depth - 1)]] : []));
            for (const k of [...(Array.isArray(s.required) && chance(0.8) ? s.required : []), ...(chance(0.3) ? [key()] : [])]) {
                if (!entries.some(([name]) => name === k)) entries.push([k, sample(s.additionalProperties, depth - 1)]);
            }
            return Object.fromEntries(chance(0.5) ? entries.reverse() : entries);
        }
        const tuple = s.prefixItems ?? s.items;
        if (Array.isArray(tuple))
            return [...tuple, ...many(0, 1, () => s.additionalItems ?? s.items)].slice(0, int(1, 3)).map(sub => sample(sub, depth - 1));
        if (s.items || s.contains) return many(0, 3, () => sample(s.contains ?? s.items, depth - 1));
        return value(2, s.type && pick([s.type].flat()));
    }

    let root = schema(int(1, 3), all.slice(0, 2), mutating && 'object');
    if (JSON.stringify(root).includes(`"#/${defs}`))
        root = { ...root, [defs]: { x: schema(int(0, 1), []), y: schema(2, all.slice(0, 1)) } };
    return {
        generated: true,
        dialect,
        options,
        schema: root,
        data: many(8, 8, () => sample(root, 4)),
        ...(chance(0.05) && { warm: 1200 })
    };
}

/** Every value that is one step simpler: a child in place of the parent, or one member removed or simplified. */
function* simpler(v: any): Generator<any> {
    if (typeof v !== 'object' || v === null) return;
    const entries = Object.entries<any>(v);
    const build = (list: [string, any][]) => (Array.isArray(v) ? list.map(([, x]) => x) : Object.fromEntries(list));
    for (const [, x] of entries)
        yield* [x, ...(typeof x === 'object' && x ? Object.values(x) : [])].filter(y =>
            Array.isArray(v) ? Array.isArray(y) : isObject(y)
        );
    for (const i of entries.keys()) yield build(entries.toSpliced(i, 1));
    for (const [i, [k, x]] of entries.entries()) for (const y of simpler(x)) yield build(entries.with(i, [k, y]));
}

function shrink(c: Case, fails: (c: Case) => unknown): Case {
    function* candidates(): Generator<Case> {
        if (c.warm) yield { ...c, warm: 0 };
        if (c.data.length > 1) for (const item of c.data) yield { ...c, data: [item] };
        if (c.data.length === 1 && typeof c.data[0] === 'object')
            for (const item of Object.values(c.data[0] ?? {})) for (const schema of simpler(c.schema)) yield { ...c, schema, data: [item] };
        for (const part of ['schema', 'data', 'options'] as const) for (const x of simpler(c[part])) yield { ...c, [part]: x };
    }
    for (const next of candidates()) if (fails(next)) return shrink(next, fails);
    return c;
}

/** Keeps a step only if it fails in the same field and the schema stays well-formed. */
export function minimize(lib: Lib, c: Case) {
    const label = failure(compare(lib, c))?.label;
    const meta = new (classFor(oracle, c.dialect))({ $data: c.options.$data });
    return shrink(c, next => meta.validateSchema(next.schema) && failure(compare(lib, next))?.label === label);
}

const first = Number(process.env.FUZZ_SEED ?? 1);
const runs = Number(process.env.FUZZ_RUNS ?? 4000);
export const checks: Check[] = Array.from({ length: Math.ceil(runs / 500) }, (_, batch) => {
    const seeds = Array.from({ length: Math.min(500, runs - batch * 500) }, (_, i) => first + batch * 500 + i);
    return {
        name: `seeds ${seeds[0]} to ${seeds.at(-1)}`,
        async run(lib, stopAtFailure) {
            const outcomes: Outcome[] = [];
            let shrunk = 0;
            for (const seed of seeds) {
                const result = compare(lib, generate(seed));
                const failed = failure(result);
                if (failed && stopAtFailure) return result;
                if (failed && shrunk++ < 3) {
                    const { detail } = failure(compare(lib, minimize(lib, generate(seed)))) ?? failed;
                    failed.detail = () => `FUZZ_SEED=${seed}, shrunk: ${detail!()}`;
                }
                for (const o of result) outcomes.push(o === failed ? o : { ...o, detail: undefined });
            }
            return outcomes;
        }
    };
});
