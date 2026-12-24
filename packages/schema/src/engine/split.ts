// Splitting a rule in two keeps its ordinary keywords in the shared loops when it also has rare ones.
import { cache, grow } from './growth';
import type { Step } from './keywords';
import { matches, propertiesOf } from './keywords';
import { ANY, ARRAY, kindOf, OBJECT, OTHER } from './kinds';
import { charge, chargeKeys } from './meter';
import type { Logic, Test } from './rule';
import { ALWAYS, CONST, ENUM, LARGE, LOGIC, Rule, Slot, UNEVALUATED, WIDE } from './rule';
import { read } from './scan';
import { membersOf } from './tags';
import type { Loose } from './types';
import { has } from './values';
import { passes, stepsFor } from './walk';

const SPLIT_UNITS = 100;
const FEW_DEPENDENTS = 4;
const ORDINARY = /^(?:type|properties|required|propertyNames|m(?:in|ax)(?:Items|Properties))$/;
const TESTED = /^(?:contains|depend|patternProperties|additionalProperties)/;
const COMBINING = /^(?:\$ref|not|if|...Of)$/;
const NO_LOGIC = {
    body: ALWAYS,
    refs: [],
    not: null,
    anyOf: null,
    oneOf: null,
    allOf: [],
    condition: null,
    whenTrue: null,
    whenFalse: null,
    visits: 0,
    choice: null,
    test: null
};

const madeOf = (...fields: unknown[]): Rule =>
    Object.assign(new Rule(null, '', '', undefined, OBJECT), { pass: 0, flags: OBJECT }, ...fields);

// A combination with the same verdicts as the rule, for a kind of value that only the walker could judge otherwise.
export function split(rule: Rule, kind: number): Logic | null {
    const { extra, logic } = rule;
    if ((kind & (ARRAY | OBJECT) & rule.types & rule.flags & ~rule.plain) === 0 || rule.flags & (CONST | ENUM)) return null;
    if (extra!.split !== undefined) return extra!.split;
    const { prefixItems, patternProperties, required = [] } = extra!;
    // Slots cannot weigh a name that is required twice or too many names, or tell whether a pattern declares one that is only required.
    const weighed = rule.slots().filter(slot => slot.weight > 0 && (slot.rank > 0 || !patternProperties));
    if (rule.needed > LARGE || weighed.length < required.length) return cache(extra!, 'split', null, 0);

    const steps = stepsFor(rule).filter(step => step.kinds & (ARRAY | OBJECT) && !COMBINING.test(step.keyword));
    const ordinary = steps.filter(({ keyword }) =>
        keyword === 'items' ? !prefixItems : keyword === 'additionalProperties' ? !patternProperties : ORDINARY.test(keyword)
    );
    const rare = steps.filter(step => !ordinary.includes(step) && !TESTED.test(step.keyword));
    const part = (steps: Step[], changes?: Partial<Rule>) => madeOf(rule, changes, { extra: { ...extra, split: null, steps } });
    const body = part(ordinary, {
        items: prefixItems ? null : rule.items,
        rest: patternProperties ? null : rule.rest,
        logic: null,
        flags: rule.flags & ~UNEVALUATED,
        types: rule.types & (ARRAY | OBJECT),
        plain: rule.types & (ARRAY | OBJECT)
    });
    const parts: Logic = {
        ...(logic ?? NO_LOGIC),
        body: ordinary.some(step => step.keyword !== 'type') ? body : ALWAYS,
        allOf: [...(logic?.allOf ?? []), ...(rare.length > 0 ? [shortcut(rule, part(rare))] : [])],
        test: ordinary.length + rare.length < steps.length ? testOf(rule) : null
    };
    return cache(extra!, 'split', parts, SPLIT_UNITS + 6 * steps.length + parts.allOf.length);
}

function accepts(rule: Rule, v: unknown): boolean {
    charge(1);
    return passes(rule, v, kindOf(v));
}

// The walker's verdict on the keywords in TESTED, without its errors.
function testOf(rule: Rule): Test {
    const { rest } = rule;
    const {
        contains,
        minContains = 1,
        maxContains = Infinity,
        patternProperties,
        dependencies,
        dependentRequired,
        dependentSchemas
    } = rule.extra!;
    const dependents = [dependencies, dependentRequired, dependentSchemas].flatMap(entries => entries ?? []);
    const declared = propertiesOf(rule);
    grow(20 + dependents.length);
    const test: Test = (v: Loose) => {
        let count = 0;
        let valid = true;
        if (Array.isArray(v)) {
            if (!contains) return true;
            for (let i = 0; i < v.length && (maxContains === Infinity ? count < minContains : count <= maxContains); i++)
                if (accepts(contains, v[i])) count++;
            return count >= minContains && count <= maxContains;
        }
        for (let i = 0; valid && i !== dependents.length; i++) {
            charge(4);
            if (!has(v, dependents[i]![0])) continue;
            const needs = dependents[i]![1];
            if (Array.isArray(needs)) {
                charge(4 * needs.length);
                for (let j = 0; j !== needs.length; j++) valid &&= has(v, needs[j]!);
            } else valid = accepts(needs, v);
        }
        if (!patternProperties) return valid;
        let first;
        for (const key in v) {
            first ??= key;
            count++;
            let additional = rest !== null;
            for (let i = 0; valid && i !== patternProperties.length; i++) {
                if (!matches(patternProperties[i]![0], key)) continue;
                additional = false;
                valid = accepts(patternProperties[i]![1], read(v, key));
            }
            if (!additional || !valid) continue;
            valid = declared.has(key) || (rest !== false && accepts(rest!, read(v, key)));
        }
        chargeKeys(count, first, v);
        return valid;
    };
    if (!contains && !patternProperties && dependents.length <= FEW_DEPENDENTS) test.only = dependents;
    return test;
}

// No property is unevaluated if all of them are declared by subschemas that always apply.
function shortcut(rule: Rule, rare: Rule): Rule {
    if (rare.extra!.steps!.some(step => step.keyword !== 'unevaluatedProperties')) return rare;
    const condition = madeOf({ rest: false });
    for (const key of new Set(membersOf(rule).map(slot => slot.key))) {
        if (condition.size < WIDE) condition.first = new Slot(condition.first, key, ++condition.size, ALWAYS, ANY & ~OTHER);
    }
    grow(2 * SPLIT_UNITS);
    return madeOf({ plain: 0, types: ANY, flags: LOGIC, logic: { ...NO_LOGIC, condition, whenFalse: rare } });
}
