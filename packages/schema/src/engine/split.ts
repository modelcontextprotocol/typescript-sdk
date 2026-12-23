// Splitting a rule in two keeps its ordinary keywords in the shared loops when it also has rare ones.
import { unevaluatedKeys } from './keywords';
import { ARRAY, QUIET } from './kinds';
import { CONST, ENUM, Rule, UNEVALUATED } from './rule';
import { check } from './scan';
import type { Loose } from './types';
import { has, isUnique } from './values';

type Test = (v: Loose) => boolean;

// A value is valid if `common` accepts it and then `rare` does. Neither explains a failure.
export interface Split {
    common: Rule;
    rare: Test;
}

const RARE = /^(?:(?:prefix|additional|unique)Items|contains|(?:pattern|unevaluated)Properties|dependen\w+|steps|fusions)$/;
const UNSPLITTABLE = ['unevaluatedItems', 'precision', 'custom', 'discriminator', '$comment', 'itemDefaults', 'propertyDefaults'];
const MAX_NAMES = 256;

const passes = (rule: Rule, v: unknown) => check(rule, v, QUIET) === null;
const clone = (rule: Rule, changes: Partial<Rule>) => Object.assign(new Rule(null, '', '', undefined, 0), rule, changes);
const both = (a: Test | undefined, b: Test | undefined): Test | undefined => (a && b ? v => a(v) && b(v) : a || b);

// Splits a rule for values that are `kinds`: ARRAY or OBJECT. Null if there is no need or no way to.
export function split(rule: Rule, kinds: number): Split | null {
    const { extra, logic } = rule;
    if (extra === null || rule.flags & (CONST | ENUM) || UNSPLITTABLE.some(name => extra[name])) return null;
    if ((rule.types & rule.flags & ~rule.plain & kinds) === 0 || (logic !== null && !extra.unevaluatedProperties)) return null;
    const rare = kinds === ARRAY ? arrayTest(rule) : objectTest(rule);
    if (!rare) return null;

    const own = logic?.body ?? rule;
    const kept = Object.fromEntries(Object.entries(extra).filter(([name]) => !RARE.test(name)));
    const changes = { items: extra.prefixItems ? null : own.items, rest: extra.patternProperties ? null : own.rest };
    const body = clone(own, { ...changes, extra: kept, flags: own.flags & ~UNEVALUATED, plain: own.plain | (own.types & kinds) });
    if (logic === null) return { common: body, rare };
    const flags = rule.flags & ~UNEVALUATED;
    return { common: clone(rule, { ...changes, extra: { ...kept }, flags, logic: { ...logic, body } }), rare };
}

function arrayTest({ extra, items }: Rule): Test | undefined {
    const { prefixItems, additionalItems, contains, minContains = 1, maxContains = Infinity, uniqueItems } = extra!;
    const tuple = prefixItems && tupleTest(prefixItems, additionalItems ?? items);
    return both(both(tuple, contains && containsTest(contains, minContains, maxContains)), uniqueItems && isUnique);
}

function tupleTest(tuple: Rule[], rest: Rule | null): Test {
    return v => {
        const end = rest === null ? Math.min(v.length, tuple.length) : v.length;
        for (let i = 0; i < end; i++) if (!passes(i < tuple.length ? tuple[i]! : rest!, v[i])) return false;
        return true;
    };
}

function containsTest(wanted: Rule, min: number, max: number): Test {
    return v => {
        let count = 0;
        for (let i = 0; i < v.length && (count < min || max !== Infinity); i++) if (passes(wanted, v[i])) count++;
        return count >= min && count <= max;
    };
}

function objectTest(rule: Rule): Test | undefined {
    const { required, patternProperties, dependencies, dependentRequired, dependentSchemas, unevaluatedProperties } = rule.extra!;
    const slots = rule.slots();
    // Slots cannot stand for a name that is required twice, or tell whether a pattern declares one that is only required.
    if (required && required.length !== slots.filter(slot => slot.weight > 0).length) return undefined;
    if (patternProperties && rule.rest !== null && slots.some(slot => slot.rank === 0)) return undefined;
    const dependents = [dependencies, dependentRequired, dependentSchemas].flatMap(entries => entries ?? []);
    return both(
        both(patternProperties && patternTest(rule, patternProperties), dependents[0] && dependentTest(dependents)),
        unevaluatedProperties && unevaluatedTest(rule, unevaluatedProperties)
    );
}

function patternTest(rule: Rule, patterns: [RegExp, Rule][]): Test {
    const { rest } = rule;
    const names = new Set(rule.slots().map(slot => slot.key));
    return v => {
        for (const key in v) {
            let declared = rest === null;
            for (const entry of patterns) {
                if (!entry[0].test(key)) continue;
                if (!passes(entry[1], v[key])) return false;
                declared = true;
            }
            if (!declared && !names.has(key) && !(rest && passes(rest, v[key]))) return false;
        }
        return true;
    };
}

function dependentTest(entries: [string, string[] | Rule][]): Test {
    return v =>
        entries.every(
            ({ 0: key, 1: needs }) => !has(v, key) || (Array.isArray(needs) ? needs.every(name => has(v, name)) : passes(needs, v))
        );
}

function unevaluatedTest(rule: Rule, rest: Rule): Test {
    const names = certainNames(rule);
    return v => {
        let left: string[] | undefined;
        for (const key in v) if (!names.has(key)) (left ??= []).push(key);
        return left === undefined || unevaluatedKeys(rule, v, left, branch => passes(branch, v)).every(key => passes(rest, v[key]));
    };
}

// Some or all of the properties that a rule evaluates whichever of its branches apply.
export function certainNames(rule: Rule): Set<string> {
    const names = new Set<string>();
    const parts = new Set([rule]);
    for (const part of parts) {
        if (names.size + part.size > MAX_NAMES || parts.size > MAX_NAMES) break;
        for (const slot of part.slots()) if (slot.rank > 0) names.add(slot.key);
        if (part.logic !== null) for (const operand of [...part.logic.refs, ...part.logic.allOf]) parts.add(operand);
    }
    return names;
}
