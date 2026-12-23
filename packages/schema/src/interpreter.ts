// The engine for when eval is unavailable. It walks the IR in place, so it needs no setup and all
// schemas share the same few functions, which the JIT only has to optimise once.
import type { ArrayRules, Check, Logic, Node, NumberRules, ObjectRules, StringRules, Union } from './ir';
import { ARRAY, bare, BOOLEAN, FRACTION, INTEGER, isBare, NULL, OBJECT, OTHER, STRING, UNBOUNDED } from './ir';
import type { JsonObject } from './runtime';
import { codePoints, countProperties, includes, isMultipleOf, isObject, isUnique, own, read, typeOf } from './runtime';
import type { Tracked } from './unevaluated';
import { checkTracked } from './unevaluated';

/** By far the commonest schema, and cheaper to recognise than to evaluate. */
export const TEXT = bare(STRING);

export function interpret(root: Node): Check {
    return data => passes(root, data);
}

export function passes(node: Node, data: unknown): boolean {
    const { types } = node;
    if (typeof data === 'string') {
        if ((types & STRING) === 0) return false;
        if (node.string !== null && !passesString(node.string, data)) return false;
    } else if (typeof data === 'number') {
        if (!passesNumber(types, node.number, data)) return false;
    } else if (typeof data !== 'object') {
        if ((types & (typeof data === 'boolean' ? BOOLEAN : OTHER)) === 0) return false;
    } else if (data === null) {
        if ((types & NULL) === 0) return false;
    } else if (Array.isArray(data)) {
        if ((types & ARRAY) === 0) return false;
        if (node.array !== null && !passesArray(node.array, data)) return false;
    } else {
        if ((types & OBJECT) === 0) return false;
        if (node.object !== null && !passesObject(node.object, data as JsonObject)) return false;
    }
    if (node.values !== null && !isListed(node.values, data)) return false;
    return node.logic === null || passesLogic(node.logic, data);
}

function passesNumber(types: number, rules: NumberRules | null, data: number): boolean {
    if ((types & (Number.isInteger(data) ? INTEGER : Number.isFinite(data) ? FRACTION : OTHER)) === 0) return false;
    return (
        rules === null ||
        (data >= rules.minimum &&
            data <= rules.maximum &&
            data > rules.exclusiveMinimum &&
            data < rules.exclusiveMaximum &&
            (rules.multipleOf === 0 || isMultipleOf(data, rules.multipleOf)))
    );
}

function passesString(rules: StringRules, data: string): boolean {
    const { minLength, maxLength, pattern, format } = rules;
    const { length } = data;
    // A code point is one or two units, so most lengths settle the bounds without counting.
    if (length > maxLength || (length + 1) >> 1 < minLength) {
        if (length < minLength || length >> 1 > maxLength) return false;
        const count = codePoints(data);
        if (count < minLength || count > maxLength) return false;
    }
    return (pattern === null || pattern.test(data)) && (format === null || format(data));
}

const LONG_ENUM = 24;
const valueSets = new WeakMap<unknown[], Set<unknown>>();

function isListed(values: unknown[], data: unknown): boolean {
    if (typeof data === 'object' && data !== null) return includes(values, data);
    if (values.length <= LONG_ENUM) return values.includes(data);
    let set = valueSets.get(values);
    if (set === undefined) valueSets.set(values, (set = new Set(values)));
    return set.has(data);
}

function passesArray(rules: ArrayRules, data: unknown[]): boolean {
    const { prefixItems, items } = rules;
    const { length } = data;
    if (length < rules.minItems || length > rules.maxItems) return false;
    let i = 0;
    for (; i < prefixItems.length && i < length; i++) if (!passes(prefixItems[i]!, data[i])) return false;
    if (items === TEXT) {
        for (; i < length; i++) if (typeof data[i] !== 'string') return false;
    } else if (items !== null && isBare(items)) {
        const { types } = items;
        for (; i < length; i++) if ((typeOf(data[i]) & types) === 0) return false;
    } else if (items !== null) {
        for (; i < length; i++) if (!passes(items, data[i])) return false;
    }
    if (rules.uniqueItems && !isUnique(data)) return false;
    return rules.contains === null || passesContains(rules, rules.contains, data);
}

function passesContains({ minContains, maxContains }: ArrayRules, node: Node, data: unknown[]): boolean {
    const enough = maxContains < data.length ? maxContains + 1 : minContains;
    let count = 0;
    for (let i = 0; i < data.length && count < enough; i++) if (passes(node, data[i])) count++;
    return count >= minContains && count <= maxContains;
}

/** The most names that fit in `requiredBits` as a small integer. */
const MAX_SCANNED = 30;
const UNPREPARED = -1;
const GENERAL = -2;

/** The common case. Visiting the keys present is faster than reading every declared name. */
function passesObject(rules: ObjectRules, data: JsonObject): boolean {
    const { names, nodes, requiredBits } = rules;
    if (requiredBits < 0) return passesGeneralObject(rules, data);
    let seen = 0;
    let next = 0;
    for (const key in data) {
        const value = read(data, key);
        if (value === undefined) continue;
        // Keys often arrive in schema order.
        let i = next < names.length && names[next] === key ? next : 0;
        while (i < names.length && names[i] !== key) i++;
        let node = rules.additional;
        if (i < names.length) {
            node = nodes[i]!;
            seen |= 1 << i;
            next = i + 1;
        }
        if (node === TEXT ? typeof value !== 'string' : node !== null && !passes(node, value)) return false;
    }
    return (seen & requiredBits) === requiredBits;
}

function passesGeneralObject(rules: ObjectRules, data: JsonObject): boolean {
    if (rules.requiredBits === UNPREPARED) {
        rules.requiredBits = findRequiredBits(rules);
        return passesObject(rules, data);
    }
    const { minProperties, maxProperties, dependents } = rules;
    if (minProperties !== 0 || maxProperties !== UNBOUNDED) {
        const count = countProperties(data);
        if (count < minProperties || count > maxProperties) return false;
    }
    // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
    for (let i = 0; i < dependents.length; i++) {
        const dependent = dependents[i]!;
        if (own(data, dependent[0]) !== undefined && !passes(dependent[1], data)) return false;
    }
    return passesProperties(rules, data);
}

function passesProperties(rules: ObjectRules, data: JsonObject): boolean {
    const { nodes, patterns, propertyNames, additional, required } = rules;
    const lookup = nodes.length === 0 ? null : (rules.lookup ??= createLookup(rules));
    if (lookup === null) {
        for (const name of required) if (own(data, name) === undefined) return false;
        if (patterns.length === 0 && propertyNames === null && additional === null) return true;
    }
    let found = 0;
    for (const key in data) {
        const value = read(data, key);
        if (value === undefined) continue;
        const entry = lookup?.get(key) ?? 0;
        found += entry & 1;
        let matched = entry > 1;
        if (matched && !passes(nodes[(entry >> 1) - 1]!, value)) return false;
        // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
        for (let i = 0; i < patterns.length; i++) {
            const pattern = patterns[i]!;
            if (!pattern[0].test(key)) continue;
            if (!passes(pattern[1], value)) return false;
            matched = true;
        }
        if (!matched && additional !== null && !passes(additional, value)) return false;
        if (propertyNames !== null && !passes(propertyNames, key)) return false;
    }
    return lookup === null || found === required.length;
}

/** An entry's low bit means required. The rest is the position in `names` plus one, or 0. */
function createLookup({ names, required }: ObjectRules): Map<string, number> {
    const lookup = new Map<string, number>();
    for (const [i, name] of names.entries()) lookup.set(name, (i + 1) << 1);
    for (const name of required) lookup.set(name, (lookup.get(name) ?? 0) | 1);
    return lookup;
}

/** One bit for each declared name that is required, or GENERAL if the rules need more than that. */
function findRequiredBits(rules: ObjectRules): number {
    const { names, required } = rules;
    if (names.length === 0 || names.length > MAX_SCANNED) return GENERAL;
    if (rules.patterns.length > 0 || rules.dependents.length > 0 || rules.propertyNames !== null) return GENERAL;
    if (rules.minProperties !== 0 || rules.maxProperties !== UNBOUNDED) return GENERAL;
    let bits = 0;
    for (const name of required) {
        const index = names.indexOf(name);
        if (index === -1) return GENERAL;
        bits |= 1 << index;
    }
    return bits;
}

function passesLogic(logic: Logic, data: unknown): boolean {
    const { allOf, anyOf, oneOf, not, condition, tracked } = logic;
    for (let i = 0; i < allOf.length; i++) if (!passes(allOf[i]!, data)) return false;
    if (anyOf !== null && !passesUnion(anyOf, data, false)) return false;
    if (oneOf !== null && !passesUnion(oneOf, data, true)) return false;
    if (not !== null && passes(not, data)) return false;
    if (condition !== null) {
        const branch = passes(condition, data) ? logic.consequent : logic.alternate;
        if (branch !== null && !passes(branch, data)) return false;
    }
    return tracked === null || passesTracked(tracked, data);
}

function passesUnion({ branches, tag, cases }: Union, data: unknown, exclusive: boolean): boolean {
    if (tag !== null) {
        const branch = isObject(data) ? cases!.get(data[tag]) : undefined;
        return branch !== undefined && passes(branch, data);
    }
    let found = false;
    // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
    for (let i = 0; i < branches.length; i++) {
        if (!passes(branches[i]!, data)) continue;
        if (!exclusive) return true;
        if (found) return false;
        found = true;
    }
    return found;
}

const trackedChecks = new WeakMap<Tracked, Check[]>();

function passesTracked(tracked: Tracked, data: unknown): boolean {
    let checks = trackedChecks.get(tracked);
    if (checks === undefined) trackedChecks.set(tracked, (checks = tracked.nodes.map(node => interpret(node))));
    return checkTracked(tracked, checks, data);
}
