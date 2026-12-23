// A slow, literal reading of the specification that shares no code with src/. The fuzzer uses it as
// its oracle because Ajv gets parts of unevaluated* and $dynamicRef wrong. It ignores $vocabulary.
import { DIALECTS, type Dialect } from '../suite/load';

/** The property names or item indexes a passing schema evaluated, or null when it failed. */
type Outcome = Set<string | number> | null;

const SINGLE = [
    'additionalItems',
    'additionalProperties',
    'contains',
    'else',
    'if',
    'items',
    'not',
    'propertyNames',
    'then',
    'unevaluatedItems',
    'unevaluatedProperties'
];
const MULTIPLE = [
    '$defs',
    'allOf',
    'anyOf',
    'definitions',
    'dependencies',
    'dependentSchemas',
    'oneOf',
    'patternProperties',
    'prefixItems',
    'properties'
];

export const isObject = (value: unknown): value is Record<string, any> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
    if (!isObject(value)) return JSON.stringify(value);
    return `{${Object.keys(value)
        .toSorted()
        .map(key => JSON.stringify(key) + canonical(value[key]))
        .join()}}`;
}

function hasType(data: unknown, type: string): boolean {
    if (type === 'integer') return Number.isInteger(data);
    return type === (data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data);
}

function exact(value: number): bigint {
    const [mantissa = '', exponent = '0'] = String(value).split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return BigInt(whole + fraction) * 10n ** BigInt(400 + Number(exponent) - fraction.length);
}

export function reference(root: unknown, dialect: Dialect, external: Record<string, unknown> = {}): (data: unknown) => boolean {
    const release = DIALECTS[dialect];
    const named = new Map<string, unknown>();
    const dynamic = new Map<string, unknown>();
    const bases = new Map<unknown, string>();

    function index(schema: any, base: string): void {
        if (Array.isArray(schema)) for (const member of schema) index(member, base);
        if (!isObject(schema)) return;
        if (typeof schema.$id === 'string' && (release > 7 || schema.$ref === undefined)) {
            const [uri = '', anchor] = new URL(schema.$id, base).href.split('#');
            named.set(anchor ? `${uri}#${anchor}` : uri, schema);
            base = uri;
        }
        bases.set(schema, base);
        if (schema.$anchor) named.set(`${base}#${schema.$anchor}`, schema);
        if (schema.$dynamicAnchor) {
            named.set(`${base}#${schema.$dynamicAnchor}`, schema);
            dynamic.set(`${base}#${schema.$dynamicAnchor}`, schema);
        }
        for (const keyword of SINGLE) index(schema[keyword], base);
        for (const keyword of MULTIPLE) index(Object.values(schema[keyword] ?? {}), base);
    }

    function resolve(ref: string, base: string): any {
        const [uri = '', fragment = ''] = new URL(ref, base).href.split('#');
        const pointer = decodeURIComponent(fragment).split('/');
        let target: any = named.get(pointer[0] ? `${uri}#${pointer[0]}` : uri);
        for (const token of pointer.slice(1)) target = target[token.replaceAll('~1', '/').replaceAll('~0', '~')];
        if (target === undefined) throw new Error(`unresolved ${ref}`);
        return target;
    }

    function evaluate(s: any, data: any, outer: string[]): Outcome {
        if (typeof s === 'boolean') return s ? new Set() : null;
        const base = bases.get(s) ?? outer.at(-1)!;
        const scope = outer.at(-1) === base ? outer : [...outer, base];
        if (release <= 7 && s.$ref !== undefined) return evaluate(resolve(s.$ref, base), data, scope);

        const seen = new Set<string | number>();
        const passes = (schema: unknown, value: unknown) => evaluate(schema, value, scope) !== null;
        const inPlace = (schema: unknown) => {
            const outcome = evaluate(schema, data, scope);
            for (const key of outcome ?? []) seen.add(key);
            return outcome !== null;
        };
        const child = (schema: unknown, key: string | number) => {
            if (schema === undefined) return true;
            seen.add(key);
            return passes(schema, data[key]);
        };

        if (s.type !== undefined && ![s.type].flat().some(type => hasType(data, type))) return null;
        if (s.const !== undefined && canonical(s.const) !== canonical(data)) return null;
        if (s.enum && !s.enum.map(canonical).includes(canonical(data))) return null;

        if (s.$ref !== undefined && !inPlace(resolve(s.$ref, base))) return null;
        if (release === 2020 && s.$dynamicRef !== undefined) {
            let target = resolve(s.$dynamicRef, base);
            const anchor = s.$dynamicRef.split('#')[1];
            if (anchor && target.$dynamicAnchor === anchor) {
                target = scope.map(uri => dynamic.get(`${uri}#${anchor}`)).find(Boolean) ?? target;
            }
            if (!inPlace(target)) return null;
        }
        if (release === 2019 && s.$recursiveRef !== undefined) {
            let target = resolve(s.$recursiveRef, base);
            if (target.$recursiveAnchor) target = scope.map(uri => resolve(uri, uri)).find(r => r.$recursiveAnchor);
            if (!inPlace(target)) return null;
        }
        if (s.allOf && !s.allOf.every(inPlace)) return null;
        if (s.anyOf && s.anyOf.filter(inPlace).length === 0) return null;
        if (s.oneOf && s.oneOf.filter(inPlace).length !== 1) return null;
        if (s.not !== undefined && passes(s.not, data)) return null;
        if (release >= 7 && s.if !== undefined && !inPlace((inPlace(s.if) ? s.then : s.else) ?? true)) return null;

        // Comparing with an absent bound is always false.
        if (typeof data === 'number') {
            if (data < s.minimum || data > s.maximum) return null;
            if (data <= s.exclusiveMinimum || data >= s.exclusiveMaximum) return null;
            if (s.multipleOf && exact(data) % exact(s.multipleOf) !== 0n) return null;
        } else if (typeof data === 'string') {
            const { length } = Array.from(data);
            if (length < s.minLength || length > s.maxLength) return null;
            if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(data)) return null;
        } else if (Array.isArray(data)) {
            if (data.length < s.minItems || data.length > s.maxItems) return null;
            if (s.uniqueItems && new Set(data.map(canonical)).size < data.length) return null;
            const [prefix, rest] =
                release === 2020 ? [s.prefixItems ?? [], s.items] : Array.isArray(s.items) ? [s.items, s.additionalItems] : [[], s.items];
            const indexes = [...data.keys()];
            if (!indexes.every(i => child(prefix[i] ?? rest, i))) return null;
            if (s.contains !== undefined) {
                const matches = indexes.filter(i => passes(s.contains, data[i]));
                const { minContains = 1, maxContains = Infinity } = release > 7 ? s : {};
                if (matches.length < minContains || matches.length > maxContains) return null;
                if (release === 2020) for (const i of matches) seen.add(i);
            }
            if (release > 7 && !indexes.every(i => seen.has(i) || child(s.unevaluatedItems, i))) return null;
        } else if (isObject(data)) {
            const keys = Object.keys(data);
            const has = (key: string) => keys.includes(key);
            if (keys.length < s.minProperties || keys.length > s.maxProperties) return null;
            if (s.required && !s.required.every(has)) return null;
            for (const key of keys) {
                if (!passes(s.propertyNames ?? true, key)) return null;
                const matches = Object.keys(s.patternProperties ?? {})
                    .filter(pattern => new RegExp(pattern, 'u').test(key))
                    .map(pattern => s.patternProperties[pattern]);
                if (Object.hasOwn(s.properties ?? {}, key)) matches.push(s.properties[key]);
                if (matches.length === 0) matches.push(s.additionalProperties);
                if (!matches.every(schema => child(schema, key))) return null;
            }
            for (const dependents of release > 7 ? [s.dependentRequired, s.dependentSchemas] : [s.dependencies]) {
                for (const [key, rule] of Object.entries(dependents ?? {})) {
                    if (has(key) && !(Array.isArray(rule) ? rule.every(has) : inPlace(rule))) return null;
                }
            }
            if (release > 7 && !keys.every(key => seen.has(key) || child(s.unevaluatedProperties, key))) return null;
        }
        return seen;
    }

    // Copying gives a subschema that appears twice its own base in each place.
    const documents = JSON.parse(JSON.stringify({ ...external, 'https://reference.test/': root }));
    for (const [uri, schema] of Object.entries(documents)) {
        named.set(uri.replace(/#$/, ''), schema);
        index(schema, uri.replace(/#$/, ''));
    }
    return data => evaluate(documents['https://reference.test/'], data, []) !== null;
}
