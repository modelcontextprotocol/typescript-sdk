// A slow, literal reading of the specs that referees differences from Ajv. Like Ajv, it applies keywords next to $ref in every draft.
import { Ajv } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Case } from './harness';

/** One subschema applied to one value. inPlace holds it and every other subschema it applied to the same value. */
export type Visit = { s: any; v: any; dialect: number; inPlace: any[] };

export const isObject = (v: any) => typeof v === 'object' && v !== null && !Array.isArray(v);
const has = Object.hasOwn;
const canonical = (v: any): string =>
    Array.isArray(v)
        ? `[${v.map(canonical)}]`
        : isObject(v) && !(v instanceof Date)
          ? `{${Object.keys(v)
                .sort()
                .map(k => JSON.stringify(k) + canonical(v[k]))}}`
          : JSON.stringify(v);
const isType = (v: any, t: string) =>
    t === 'integer' ? Number.isInteger(v) : t === (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
function isMultiple(...pair: number[]) {
    const [a, b] = pair.map(n => {
        const [, whole = '', fraction = '', exponent] = /^(-?\d)\.?(\d*)e(.*)/.exec(n.toExponential())!;
        return BigInt(whole + fraction) * 10n ** BigInt(400 + Number(exponent) - fraction.length);
    });
    return a! % b! === 0n;
}

let metaSchemas: Ajv[] | undefined;
const metaSchema = (uri: string) =>
    (metaSchemas ??= [new Ajv(), new Ajv2019(), new Ajv2020()]).map(ajv => ajv.getSchema(uri.replace('-06', '-07'))?.schema).find(Boolean);

/** Returns the verdict, or undefined when it cannot tell. */
export function referee(c: Case, data: unknown, hasFormat: (name: string, v: unknown) => boolean) {
    type Place = { base: string; dialect: number; vocabularies?: string };
    const places = new Map<object, Place>();
    const named = new Map<string, any>();
    const visits: Visit[] = [];

    function index(s: any, at: Place) {
        if (!isObject(s) || places.has(s)) return;
        if (s.$schema) {
            const vocabularies = c.external?.[s.$schema]?.$vocabulary;
            at = {
                ...at,
                dialect: Number(/json-schema.org\/draft.(\d+)/.exec(s.$schema)?.[1] ?? at.dialect),
                vocabularies: vocabularies && Object.keys(vocabularies).join()
            };
        }
        if (typeof s.$id === 'string') {
            const [base = '', anchor] = new URL(s.$id, at.base).href.split('#');
            named.set(anchor ? `${base}#${anchor}` : base, s);
            at = { ...at, base };
        }
        places.set(s, at);
        for (const anchor of [s.$anchor, s.$dynamicAnchor]) if (anchor) named.set(`${at.base}#${anchor}`, s);
        for (const [k, x] of Object.entries<any>(s)) {
            if (/^(\$defs|definitions|properties|patternProperties|dependentSchemas|dependencies)$/.test(k))
                Object.values(x).forEach(y => index(y, at));
            else if (
                /^((all|any|one)Of|not|if|then|else|items|contains|propertyNames|(prefix|additional|unevaluated)(Items|Properties))$/.test(
                    k
                )
            )
                [x].flat().forEach(y => index(y, at));
        }
    }
    function add(base: string, s: any) {
        named.set(base, s);
        index(s, { base, dialect: c.dialect });
    }
    function resolve(ref: string, at: Place) {
        const [base = '', fragment = ''] = new URL(ref, at.base).href.split('#');
        if (!named.has(base)) add(base, structuredClone(metaSchema(base)));
        if (/^[^/]/.test(fragment)) return named.get(`${base}#${fragment}`);
        let s = named.get(base);
        for (const key of decodeURIComponent(fragment).split('/').slice(1))
            [at, s] = [places.get(s) ?? at, s[key.replaceAll('~1', '/').replaceAll('~0', '~')]];
        index(s, at);
        return s;
    }

    /** Returns the evaluated keys or indexes, or false. Never stops early, so that visits is complete. */
    function evaluate(s: any, v: any, scope: string[], parent: any[] = []): Set<string | number> | false {
        const seen = new Set<string | number>();
        if (typeof s === 'boolean') return s && seen;
        const at = places.get(s)!;
        const inPlace = [s];
        visits.push({ s, v, dialect: at.dialect, inPlace });
        scope = [...scope, at.base];
        if (scope.length > 200) throw new RangeError('endless recursion');
        let ok = true;
        const must = (condition: unknown) => void (ok = ok && !!condition);
        const assert = (condition: unknown) => must(condition || at.vocabularies?.includes('/validation') === false);
        const here = (sub: any) => {
            const result = evaluate(sub, v, scope, inPlace);
            if (result) result.forEach(key => seen.add(key));
            return !!result;
        };
        const child = (sub: any, key: string | number) => sub !== undefined && must(seen.add(key) && evaluate(sub, v[key], scope));
        const between = (n: number, min = -Infinity, max = Infinity) => assert(n >= min && n <= max);

        if (has(s, '$ref')) must(here(resolve(s.$ref, at)));
        if (s.$recursiveRef && at.dialect === 2019) {
            const target = resolve(s.$recursiveRef, at);
            must(here(target.$recursiveAnchor ? scope.map(base => named.get(base)).find(x => x.$recursiveAnchor) : target));
        }
        if (s.$dynamicRef && at.dialect === 2020) {
            const [target, name] = [resolve(s.$dynamicRef, at), s.$dynamicRef.split('#')[1]];
            const outermost = scope.map(base => named.get(`${base}#${name}`)).find(x => x?.$dynamicAnchor === name);
            must(here((name && target.$dynamicAnchor === name && outermost) || target));
        }
        if (s.type) assert([s.type].flat().some(t => isType(v, t)) || (s.nullable && v === null));
        if (has(s, 'const')) assert(canonical(s.const) === canonical(v));
        if (s.enum) assert(s.enum.map(canonical).includes(canonical(v)));
        if (has(s, 'not')) must(!evaluate(s.not, v, scope));
        if (s.allOf) must(s.allOf.filter(here).length === s.allOf.length);
        if (s.anyOf) must(s.anyOf.filter(here).length > 0);
        if (s.oneOf) must(s.oneOf.filter(here).length === 1);
        if (has(s, 'if')) must(here((here(s.if) ? s.then : s.else) ?? true));
        if (s.format && c.options.validateFormats !== false) must(hasFormat(s.format, v));
        if (typeof v === 'number') {
            between(v, s.minimum, s.maximum);
            assert(!(v <= s.exclusiveMinimum) && !(v >= s.exclusiveMaximum) && (!s.multipleOf || isMultiple(v, s.multipleOf)));
        } else if (typeof v === 'string') {
            between([...v].length, s.minLength, s.maxLength);
            assert(new RegExp(s.pattern ?? '', 'u').test(v));
        } else if (Array.isArray(v)) {
            between(v.length, s.minItems, s.maxItems);
            assert(!s.uniqueItems || new Set(v.map(canonical)).size === v.length);
            const [tuple = [], rest] =
                at.dialect === 2020 ? [s.prefixItems, s.items] : Array.isArray(s.items) ? [s.items, s.additionalItems] : [[], s.items];
            v.forEach((_, i) => child(tuple[i] ?? rest, i));
            if (has(s, 'contains')) {
                const hits = [...v.keys()].filter(i => evaluate(s.contains, v[i], scope));
                if (at.dialect < 2019) must(hits.length);
                else between(hits.length, s.minContains ?? 1, s.maxContains);
                if (at.dialect === 2020) hits.forEach(i => seen.add(i));
            }
            if (at.dialect >= 2019) v.forEach((_, i) => seen.has(i) || child(s.unevaluatedItems, i));
        } else if (isObject(v)) {
            const keys = Object.keys(v);
            between(keys.length, s.minProperties, s.maxProperties);
            assert((s.required ?? []).every((k: string) => has(v, k)));
            for (const key of keys) {
                const subs = Object.entries(s.patternProperties ?? {}).flatMap(([p, sub]) => (new RegExp(p, 'u').test(key) ? [sub] : []));
                if (has(s.properties ?? {}, key)) subs.push(s.properties[key]);
                for (const sub of subs.length ? subs : [s.additionalProperties]) child(sub, key);
                must(evaluate(s.propertyNames ?? true, key, scope));
                for (const map of at.dialect < 2019 ? [s.dependencies] : [s.dependencies, s.dependentRequired, s.dependentSchemas]) {
                    if (map && has(map, key)) must(Array.isArray(map[key]) ? map[key].every((k: string) => has(v, k)) : here(map[key]));
                }
            }
            if (at.dialect >= 2019) keys.forEach(key => seen.has(key) || child(s.unevaluatedProperties, key));
        }
        parent.push(...inPlace);
        return ok && seen;
    }

    try {
        for (const [uri, s] of Object.entries({ ...c.external, 'https://root.invalid/': c.schema })) add(uri, s);
        const valid = !!evaluate(c.schema, data, []);
        return { valid, visits };
    } catch {
        return { valid: undefined, visits };
    }
}
