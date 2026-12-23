// Splitting a rule in two keeps its ordinary keywords in the shared loops when it also has rare ones.
import { unevaluatedKeys } from './keywords';
import { ARRAY, QUIET } from './kinds';
import { charge, chargeLookup, chargeObject } from './meter';
import type { Extra, Pattern } from './rule';
import { ALWAYS, CONST, ENUM, LARGE, Rule, UNEVALUATED } from './rule';
import { check, read } from './scan';
import type { Loose } from './types';
import { has, isUnique } from './values';

type Test = (v: Loose) => boolean;
type MaybeTest = Test | false | null | undefined;

// A value is valid if `common` accepts it and then `rare` does. Neither explains a failure.
export interface Split {
    common: Rule;
    rare: Test;
    // What is left of `rare` once tuples and dependencies have been checked.
    others: MaybeTest;
}

const RARE = /^(?:(?:prefix|additional|unique)Items|contains|(?:pattern|unevaluated)Properties|dependen\w+|steps|fusions|choices)$/;
const UNSPLITTABLE = ['unevaluatedItems', 'precision', 'custom', 'discriminator', '$comment', 'itemDefaults', 'propertyDefaults'] as const;
const MAX_NAMES = 256;
const MAX_BRANCHES = 16;
const FEW_NAMES = 32;

const passes = (rule: Rule, v: unknown) => check(rule, v, QUIET) === null;
const clone = (rule: Rule, changes: Partial<Rule>) => Object.assign(new Rule(null, '', '', undefined, 0), rule, changes);
const both = (a: MaybeTest, b: MaybeTest): MaybeTest => (a && b ? v => a(v) && b(v) : a || b);

// Splits a rule for values that are `kinds`: ARRAY or OBJECT. Null if there is no need or no way to.
export function split(rule: Rule, kinds: number): Split | null {
    const { extra, logic } = rule;
    if (extra === null || rule.flags & (CONST | ENUM) || UNSPLITTABLE.some(name => extra[name])) return null;
    if ((rule.types & rule.flags & ~rule.plain & kinds) === 0) return null;
    if (logic !== null && (kinds === ARRAY || !extra.unevaluatedProperties)) return null;
    if (kinds !== ARRAY && !slotsSuffice(rule)) return null;
    const others = kinds === ARRAY ? arrayTest(rule) : objectTest(rule);
    const rare = both(kinds === ARRAY ? tupleTest(extra.prefixItems, extra.additionalItems ?? rule.items) : dependentTest(rule), others);
    if (!rare) return null;

    const own = logic?.body ?? rule;
    const kept = Object.fromEntries(Object.entries(extra).filter(([name]) => !RARE.test(name)));
    const changes = { items: extra.prefixItems ? null : own.items, rest: extra.patternProperties ? null : own.rest };
    const body = clone(own, { ...changes, extra: kept, flags: own.flags & ~UNEVALUATED, plain: own.plain | (own.types & kinds) });
    if (logic === null) return { common: body, rare, others };
    const flags = rule.flags & ~UNEVALUATED;
    return { common: clone(rule, { ...changes, extra: { ...kept }, flags, logic: { ...logic, body } }), rare, others };
}

function arrayTest({ extra }: Rule): MaybeTest {
    const { contains, minContains = 1, maxContains = Infinity, uniqueItems } = extra!;
    return both(contains && containsTest(contains, minContains, maxContains), uniqueItems && isUnique);
}

function tupleTest(tuple: Extra['prefixItems'], rest: Rule | null): MaybeTest {
    if (!tuple) return undefined;
    return v => {
        const end = rest === null ? Math.min(v.length, tuple.length) : v.length;
        charge(end);
        for (let i = 0; i < end; i++) if (!passes(i < tuple.length ? tuple[i]! : rest!, v[i])) return false;
        return true;
    };
}

function containsTest(wanted: Rule, min: number, max: number): Test {
    return v => {
        let count = 0;
        charge(v.length);
        for (let i = 0; i < v.length && (count < min || max !== Infinity); i++) if (passes(wanted, v[i])) count++;
        return count >= min && count <= max;
    };
}

// Slots cannot weigh a name that is required twice or too many names, or tell whether a pattern declares one that is only required.
function slotsSuffice(rule: Rule): boolean {
    const { required, patternProperties } = rule.extra!;
    const slots = rule.slots();
    if (rule.needed > LARGE) return false;
    if (required && (required as string[]).length !== slots.filter(slot => slot.weight > 0).length) return false;
    return !patternProperties || rule.rest === null || slots.every(slot => slot.rank > 0);
}

function objectTest(rule: Rule): MaybeTest {
    const { patternProperties, unevaluatedProperties } = rule.extra!;
    return both(
        patternProperties && patternTest(rule, patternProperties),
        unevaluatedProperties && unevaluatedTest(rule, unevaluatedProperties)
    );
}

function patternTest(rule: Rule, patterns: [Pattern, Rule][]): Test {
    const { rest } = rule;
    const names = new Set(rule.slots().map(slot => slot.key));
    return v => {
        chargeObject(v);
        for (const key in v) {
            charge(patterns.length * (1 + (key.length >> 3)));
            chargeLookup(key, names.size);
            const member = read(v, key);
            let declared = rest === null;
            for (const entry of patterns) {
                if (!entry[0].test(key)) continue;
                if (!passes(entry[1], member)) return false;
                declared = true;
            }
            if (!declared && !names.has(key) && !(rest && passes(rest, member))) return false;
        }
        return true;
    };
}

export function dependentsOf({ extra }: Rule): [string, string[] | Rule][] {
    return [extra!.dependencies, extra!.dependentRequired, extra!.dependentSchemas].flatMap(entries => entries ?? []);
}

function dependentTest(rule: Rule): MaybeTest {
    const entries = dependentsOf(rule);
    if (entries.length === 0) return undefined;
    const names = entries.reduce((sum, [, needs]) => sum + 1 + (Array.isArray(needs) ? needs.length : 0), 0);
    return v => {
        charge(4 * names);
        return entries.every(
            ({ 0: key, 1: needs }) => !has(v, key) || (Array.isArray(needs) ? needs.every(name => has(v, name)) : passes(needs, v))
        );
    };
}

function unevaluatedTest(rule: Rule, rest: Rule): Test {
    const names = certainNames(rule);
    // Most objects have only keys that the rule itself, or one branch with it, evaluates.
    const likely = [ALWAYS, ...(rule.logic?.oneOf ?? []), ...(rule.logic?.anyOf ?? [])]
        .slice(0, MAX_BRANCHES)
        .map(branch => ({ branch, covered: [...new Set([...names, ...certainNames(branch)])] }))
        .filter(({ covered }) => covered.length <= FEW_NAMES);
    return v => {
        for (const { branch, covered } of likely) if (keysAmong(covered, v) && (branch === ALWAYS || passes(branch, v))) return true;
        const left = [];
        chargeObject(v);
        for (const key in v) if (!names.has(key)) left.push(key);
        return unevaluatedKeys(rule, v, left, branch => passes(branch, v)).every(key => passes(rest, v[key]));
    };
}

// The names are searched as a ring, like slots.
function keysAmong(names: string[], object: object): boolean {
    let i = 0;
    chargeObject(object);
    for (const key in object) {
        let left = names.length;
        while (left > 0 && names[i] !== key) {
            left--;
            if (++i === names.length) i = 0;
        }
        if (left === 0) return false;
    }
    return true;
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
