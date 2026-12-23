// Names and values come from small pools, so that keywords collide and data lands on boundaries.
import { DIALECTS, type Dialect } from '../suite/load.ts';
import { isObject } from './reference.ts';

const TYPES = ['null', 'boolean', 'integer', 'number', 'string', 'array', 'object'];
const KEYS = ['a', 'b', 'c', 'ab', 'kind', 'x1'];
const ODD_KEYS = ['', '0', '1', 'length', 'a/b~c', 'q"\\', '💩', 'undefined'];
const INHERITED_KEYS = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
const STRINGS = [
    '',
    'a',
    'b',
    'c',
    'ab',
    'ba',
    'abc',
    'x1',
    '0',
    '1',
    'true',
    'null',
    'A',
    'a\n',
    'é',
    '💩',
    'a💩',
    '💩💩',
    '\ud83d',
    'a-b_c.d',
    'kind'
];
const NUMBERS = [0, 1, 2, 3, 4, 6, 10, -1, -2, 0.5, 1.5, -2.5];
const ODD_NUMBERS = [-0, 0.1, 0.3, 0.07, 1e-9, 2 ** 30, 2 ** 31, -(2 ** 31) - 1, 2 ** 32 + 0.5, 2 ** 53, 1e21, 1e308];
const ATOMS = ['a', 'b', 'ab', 'x', '.', '\\.', '\\d', '\\w', '\\S', '[a-c]', '[^a]', '[a-zA-Z0-9_-]', '💩', '(a|b)', '\\p{L}'];
const QUANTIFIERS = ['', '', '', '+', '*', '?', '{2}', '{1,3}'];

/** `portable` leaves out the features that Ajv gets wrong, so that it can judge the rest. */
export function generator(seed: number, dialect: Dialect, portable: boolean) {
    const release = DIALECTS[dialect];
    let state = Math.imul(seed, 0x9e3779b1);
    // mulberry32
    function random(): number {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    }
    const chance = (p: number) => random() < p;
    const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
    const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)];
    const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
    const shuffle = <T>(list: T[]): T[] =>
        list
            .map(item => [random(), item] as const)
            .toSorted((a, b) => a[0] - b[0])
            .map(([, item]) => item);
    const record = (names: string[], make: (name: string) => unknown) => Object.fromEntries(names.map(name => [name, make(name)]));

    const keyPool = [...KEYS];
    if (chance(0.3)) keyPool.push(pick(ODD_KEYS), pick(ODD_KEYS));
    if (!portable && chance(0.3)) keyPool.push(pick(INHERITED_KEYS), pick(INHERITED_KEYS));
    const key = () => pick(keyPool);
    const keys = (max: number) => [...new Set(times(int(0, max), key))];
    const number = () => pick(!portable && chance(0.15) ? ODD_NUMBERS : NUMBERS);
    const string = () => pick(STRINGS) + (chance(0.15) ? pick(STRINGS) : '');
    const pattern = () =>
        (chance(0.6) ? '^' : '') + times(int(1, 2), () => pick(ATOMS) + pick(QUANTIFIERS)).join('') + (chance(0.4) ? '$' : '');

    function value(depth: number, type = pick(depth > 0 ? TYPES : TYPES.slice(0, 5))): any {
        switch (type) {
            case 'null':
                return null;
            case 'boolean':
                return chance(0.5);
            case 'integer':
                return Math.trunc(number());
            case 'number':
                return number();
            case 'string':
                return string();
            case 'array':
                return times(int(0, 3), () => value(depth - 1));
            default:
                return record(keys(3), () => value(depth - 1));
        }
    }

    const container = release > 7 ? '$defs' : 'definitions';
    const definitions = chance(0.45) ? int(1, 4) : 0;
    const resources = !portable && definitions > 0 && chance(0.4);
    const hasId = times(definitions, () => resources && chance(0.8));
    const theme = pick(['object', 'object', 'object', 'array', 'array', 'any']);
    const reusable: unknown[] = [];

    // Only definitions from `first` on may be referenced. It is -1 once the data has been descended
    // into, which is the only place where a cycle terminates.
    function ref(first: number): object {
        if (first >= definitions) return {};
        const i = int(first, definitions - 1);
        if (resources && first < 0 && chance(0.5)) {
            if (release === 2020) return { $dynamicRef: hasId[i] ? `d${i}#node` : '#node' };
            if (release === 2019) return { $recursiveRef: '#' };
        }
        if (hasId[i]) return { $ref: `d${i}` };
        return { $ref: (resources ? 'root#' : '#') + (i < 0 ? '' : `/${container}/d${i}`) };
    }

    // Each part of what makes a union tagged may be missing, or sit on the parent or in an allOf.
    function tagged(depth: number): Record<string, unknown> {
        const tag = key();
        const tags = shuffle<unknown>(['a', 'b', 'c', '1', 1, 0, null, true, 'true']);
        const hoisted = chance(0.25);
        const common = (p: number) => ({
            ...(chance(p) && { type: chance(0.95) ? 'object' : ['object', 'null'] }),
            ...(chance(p) && { required: [...new Set([tag, ...keys(1)])] })
        });
        const branches = times(int(2, 5), i => {
            const branch = {
                ...common(hoisted ? 0.2 : 0.92),
                properties: {
                    ...record(keys(2), () => schema(depth - 2, -1)),
                    [tag]: chance(0.8) ? { const: tags[chance(0.95) ? i : 0] } : { enum: [tags[i], tags[i + int(1, 4)]] }
                },
                ...(chance(0.3) && { additionalProperties: false })
            };
            return chance(0.15) ? { ...common(0.5), allOf: [branch] } : branch;
        });
        return { ...common(hoisted ? 0.9 : 0), [pick(['anyOf', 'oneOf'])]: branches };
    }

    function schema(depth: number, first: number, kind = pick(TYPES)): any {
        if (chance(0.06)) return chance(0.65);
        if (first < 0 && !resources && reusable.length > 0 && chance(0.05)) return pick(reusable);
        const s: Record<string, unknown> = {};
        const maybe = (p: number, keyword: string, make: () => unknown) => {
            if (chance(p)) s[keyword] = make();
        };
        const child = () => schema(depth - 1, -1);
        const childOrFalse = () => (chance(0.5) ? false : child());
        const sibling = () => schema(depth - 1, first, chance(0.8) ? kind : undefined);
        const siblings = () => times(int(1, 3), sibling);

        // Applicators with nothing beside them are the ones that get simplified away.
        if (depth > 0 && chance(0.12)) {
            if (chance(0.3)) return tagged(depth);
            const types = [...new Set([kind, pick(TYPES), pick(TYPES)])];
            const branches = chance(0.6)
                ? types.map(type => ({
                      ...schema(depth - 1, portable ? definitions : first, type),
                      type
                  }))
                : siblings();
            return { [pick(['allOf', 'anyOf', 'anyOf', 'oneOf'])]: branches };
        }
        if (definitions > 0 && chance(0.25)) {
            Object.assign(s, ref(first));
            if (chance(0.6) || (portable && release <= 7)) return s;
        }
        maybe(0.6, 'type', () => (chance(0.8) ? kind : [...new Set([kind, pick(TYPES), pick(TYPES)])]));
        maybe(0.05, 'const', () => value(2, chance(0.8) ? kind : undefined));
        maybe(0.08, 'enum', () => times(chance(0.2) ? int(8, 40) : int(1, 4), () => value(1, chance(0.7) ? kind : undefined)));

        if (kind === 'integer' || kind === 'number') {
            for (const keyword of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) maybe(0.2, keyword, number);
            maybe(0.2, 'multipleOf', () => pick(portable ? [1, 2, 3, 0.5] : [1, 2, 3, 0.5, 0.1, 0.01, 1.5, 1e-9]));
        }
        if (kind === 'string' || chance(0.03)) {
            maybe(0.3, 'minLength', () => int(0, 3));
            maybe(0.3, 'maxLength', () => int(0, 4));
            maybe(0.3, 'pattern', pattern);
        }
        if (depth > 0 && (kind === 'array' || chance(0.03))) {
            maybe(0.2, 'minItems', () => int(0, 3));
            maybe(0.2, 'maxItems', () => int(0, 4));
            // Ajv skips the tuple's items when it looks for duplicates.
            maybe(0.35, release === 2020 ? 'prefixItems' : 'items', () => times(int(1, 3), child));
            if (!portable || !(s.items ?? s.prefixItems)) maybe(0.2, 'uniqueItems', () => chance(0.9));
            maybe(0.4, s.items ? 'additionalItems' : 'items', () => (chance(0.15) ? false : child()));
            if (!portable) maybe(0.25, 'contains', child);
            maybe(0.15, 'minContains', () => int(0, 2));
            maybe(0.15, 'maxContains', () => int(0, 2));
            if (!portable) maybe(0.25, 'unevaluatedItems', childOrFalse);
        }
        if (depth > 0 && (kind === 'object' || chance(0.03))) {
            const wide = chance(0.04);
            const names = wide ? times(int(9, chance(0.1) ? 600 : 80), i => `p${i}`) : keys(4);
            if (wide) s.properties = record(names, () => ({ type: pick(TYPES) }));
            else maybe(0.8, 'properties', () => record(names, child));
            const share = pick([0.3, 0.6, 1]);
            maybe(0.55, 'required', () => shuffle([...new Set([...names.filter(() => chance(share)), ...(chance(0.25) ? keys(2) : [])])]));
            maybe(0.2, 'patternProperties', () => record(times(int(1, 2), pattern), child));
            maybe(0.3, 'additionalProperties', childOrFalse);
            maybe(0.08, 'propertyNames', () => schema(depth - 1, -1, 'string'));
            maybe(0.1, 'minProperties', () => int(0, 3));
            maybe(0.1, 'maxProperties', () => int(0, 4));
            maybe(0.1, release > 7 ? 'dependentRequired' : 'dependencies', () => record(keys(2), () => keys(2)));
            maybe(0.1, release > 7 ? 'dependentSchemas' : 'dependencies', () => record(keys(2), sibling));
            if (chance(0.1)) Object.assign(s, tagged(depth));
            if (!portable) maybe(0.25, 'unevaluatedProperties', childOrFalse);
        }
        if (depth > 0) {
            for (const keyword of ['allOf', 'anyOf', 'oneOf']) maybe(0.13, keyword, siblings);
            maybe(0.04, pick(['anyOf', 'oneOf']), () => shuffle([sibling(), { type: 'null' }]));
            maybe(0.02, pick(['anyOf', 'oneOf']), () => times(int(2, 6), () => ({ const: value(1) })));
            maybe(0.06, 'not', sibling);
            if (release >= 7 && chance(0.14)) {
                for (const keyword of ['if', 'then', 'else']) maybe(keyword === 'if' ? 0.95 : 0.7, keyword, sibling);
            }
        }
        reusable.push(s);
        return s;
    }

    function resource(body: unknown, id: string): unknown {
        const s: Record<string, unknown> = {
            ...(isObject(body) && !(release <= 7 && body.$ref) ? body : { allOf: [body] }),
            $id: id
        };
        if (release === 2019) s.$recursiveAnchor = chance(0.7);
        if (release === 2020) {
            const anchor = { [chance(0.75) ? '$dynamicAnchor' : '$anchor']: 'node' };
            if (chance(0.6)) Object.assign(s, anchor);
            else s.$defs = { node: { ...anchor, allOf: [schema(1, definitions)] } };
        }
        return s;
    }

    const themed = () => (theme !== 'any' && chance(0.85) ? theme : undefined);
    let root = schema(int(1, 3), 0, themed());
    if (resources) root = resource(root, 'https://fuzz.test/root');
    if (definitions > 0) {
        if (!isObject(root)) root = {};
        root = { ...root, [container]: { ...root[container] } };
        for (let i = 0; i < definitions; i++) {
            const body = schema(int(1, 2), i + 1, themed());
            root[container][`d${i}`] = hasId[i] ? resource(body, `d${i}`) : body;
        }
    }

    // Aims at a schema without promising to satisfy it.
    function aim(s: any, fuel: number): any {
        if (!isObject(s) || fuel <= 0 || chance(0.03)) return value(chance(0.3) ? 2 : 0);
        if (s.const !== undefined) return structuredClone(s.const);
        if (s.enum) return structuredClone(pick(s.enum));

        const parts: unknown[] = [
            ...(s.allOf ?? []),
            pick(s.anyOf ?? []),
            pick(s.oneOf ?? []),
            ...(chance(0.5) ? [s.if, s.then] : [s.else])
        ];
        const target = s.$ref ?? s.$dynamicRef ?? s.$recursiveRef;
        if (target) parts.push(root[container][/d\d/.exec(target)?.[0] ?? ''] ?? root);
        const candidates = parts.filter(isObject).map(part => aim(part, fuel - 1));

        const type = s.type ? pick([s.type].flat()) : guessType(s);
        if (type === 'object') {
            const properties = s.properties ?? {};
            const names = [...Object.keys(properties).filter(() => chance(0.6)), ...(s.required ?? []), ...(chance(0.35) ? keys(2) : [])];
            const other = () => pick([s.additionalProperties, s.unevaluatedProperties, ...Object.values(s.patternProperties ?? {})]);
            candidates.push(
                record(names, name => {
                    if (name.startsWith('p') && properties[name]) return value(0, properties[name].type);
                    return aim(Object.hasOwn(properties, name) ? properties[name] : other(), fuel - 1);
                })
            );
        } else if (type === 'array') {
            const prefix = s.prefixItems ?? (Array.isArray(s.items) ? s.items : []);
            const other = () => pick([s.additionalItems, s.items, s.contains, s.unevaluatedItems].filter(isObject));
            if (s.uniqueItems && chance(0.15))
                candidates.push(times(int(10, 40), i => (chance(0.1) ? value(1) : pick([i, String(i), [i], { a: i }]))));
            else candidates.push(times(int(0, prefix.length + 2), i => aim(prefix[i] ?? other(), fuel - 1)));
        } else if (type === 'integer' || type === 'number') {
            const bounds = [s.minimum, s.maximum, s.exclusiveMinimum, s.exclusiveMaximum];
            candidates.push(pick(bounds) ?? value(0, type));
        } else if (type || candidates.length === 0) {
            candidates.push(value(1, type));
        }
        if (type === 'object' || candidates.every(isObject)) {
            const entries = candidates.filter(isObject).flatMap(candidate => Object.entries(candidate));
            return Object.fromEntries(chance(0.5) ? shuffle(entries) : entries);
        }
        return pick(candidates);
    }

    function mutate(data: any): any {
        if (typeof data !== 'object' || data === null || chance(0.1)) return value(1);
        const entries = Object.entries(data);
        const at = int(0, entries.length - 1);
        if (entries.length === 0 || chance(0.25))
            entries.push([key(), chance(0.3) && entries[at] ? structuredClone(entries[at][1]) : value(1)]);
        else if (chance(0.3)) entries.splice(at, 1);
        else entries[at][1] = mutate(entries[at][1]);
        return Array.isArray(data) ? entries.map(([, item]) => item) : Object.fromEntries(entries);
    }

    /** The same JSON as a program might build it: with undefined properties and null prototypes. */
    function disguise(data: any): any {
        if (Array.isArray(data)) return data.map(disguise);
        if (!isObject(data)) return data;
        const names = shuffle([...new Set([...Object.keys(data), ...keys(3)])]);
        const copy = record(names, name => (Object.hasOwn(data, name) ? disguise(data[name]) : undefined));
        return chance(0.2) ? Object.setPrototypeOf(copy, null) : copy;
    }

    return {
        schema: root,
        data: () => (chance(0.35) ? mutate(aim(root, 5)) : aim(root, 5)),
        disguise
    };
}

function guessType(schema: object): string | undefined {
    const keywords = Object.keys(schema).join();
    if (/propert|required|depend/i.test(keywords)) return 'object';
    if (/items|contains/i.test(keywords)) return 'array';
    if (/Length|pattern/.test(keywords)) return 'string';
    return /imum|multipleOf/.test(keywords) ? 'number' : undefined;
}
