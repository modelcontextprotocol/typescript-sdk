// In a long metered call, a union only tries the branches that a value or its tag leaves in the running.
import { cache, extraOf, grow } from './growth';
import { isObject } from './kinds';
import { charge } from './meter';
import type { Rule } from './rule';
import type { Loose } from './types';
import { keyOf } from './values';

const MIN_BRANCHES = 4;
const MAX_LITERALS = 4;
const MAX_TAGS = 3;
const MAX_PARTS = 4;
const MAX_SLOTS = 64;

export interface Choice {
    // The property that decides, or null if the value itself does.
    tag: string | null;
    // The branches that each literal allows. Those that allow anything are in `open`.
    byLiteral: Map<unknown, Rule[]>;
    open: Rule[];
}

export interface Choices {
    anyOf: Choice | null;
    oneOf: Choice | null;
}

// Null unless the rule is a union with literals, or a small combination that has one among its operands.
export function choicesOf(rule: Rule): Choices | null {
    const { logic } = rule;
    if (logic === null) return null;
    const extra = extraOf(rule);
    if (extra.choices !== undefined) return extra.choices;
    cache(extra, 'choices', null, 0);
    const choices = { anyOf: choose(logic.anyOf), oneOf: choose(logic.oneOf) };
    const wraps = (operands: readonly Rule[] | null) =>
        operands && operands.length < MIN_BRANCHES && operands.some(operand => choicesOf(operand));
    const useful = choices.anyOf ?? choices.oneOf ?? [logic.refs, logic.allOf, logic.anyOf, logic.oneOf].some(operands => wraps(operands));
    return useful ? cache(extra, 'choices', choices, 4) : null;
}

// The branches that the value could match, in no particular order.
export function candidates(branches: Rule[], choice: Choice | null | undefined, v: Loose): Rule[] {
    if (!choice) return branches;
    const { tag, byLiteral, open } = choice;
    if (tag !== null && !(isObject(v) && Object.prototype.propertyIsEnumerable.call(v, tag))) return branches;
    const key = keyOf(tag === null ? v : v[tag]);
    if (key === undefined) return branches;
    const found = byLiteral.get(key);
    return found === undefined ? open : open.length === 0 ? found : [...found, ...open];
}

// Some of the rules that a value must pass if it is to pass this one.
function partsOf(rule: Rule): Rule[] {
    const parts = [rule];
    charge(8);
    for (const { logic } of parts) {
        if (logic !== null) for (const operands of [logic.refs, logic.allOf]) parts.push(...operands.slice(0, MAX_PARTS - parts.length));
    }
    return parts;
}

const literalsOf = (rule: Rule) => partsOf(rule).find(({ values }) => values !== null && values.length <= MAX_LITERALS)?.values;

function membersOf(branch: Rule) {
    const slots = partsOf(branch).flatMap(part => part.slots().slice(0, MAX_SLOTS));
    for (const { size } of partsOf(branch)) charge(32 + 4 * size);
    return slots;
}

function choose(branches: Rule[] | null): Choice | null {
    if (branches === null || branches.length < MIN_BRANCHES) return null;
    const tagged = branches.slice(0, MIN_BRANCHES).flatMap(branch => membersOf(branch).filter(slot => literalsOf(slot.rule)));
    let best: Choice | null = null;
    for (const tag of [null, ...new Set(tagged.map(slot => slot.key))].slice(0, 1 + MAX_TAGS)) {
        const choice = sort(branches, tag);
        if (choice.byLiteral.size > (best?.byLiteral.size ?? 1)) best = choice;
    }
    // A fused pass is better than trying many branches in turn.
    if (best === null || best.open.length > branches.length / 4 || best.byLiteral.size < branches.length / 4) return null;
    grow(16 + 16 * best.byLiteral.size + 4 * branches.length);
    return best;
}

function sort(branches: Rule[], tag: string | null): Choice {
    const choice: Choice = { tag, byLiteral: new Map(), open: [] };
    for (const branch of branches) {
        const rules = tag === null ? [branch] : membersOf(branch).flatMap(slot => (slot.key === tag ? [slot.rule] : []));
        const literals = rules.map(rule => literalsOf(rule)).find(Boolean);
        charge(64);
        if (!literals) choice.open.push(branch);
        for (const key of new Set(literals?.map(literal => keyOf(literal)))) {
            if (choice.byLiteral.get(key)?.push(branch) === undefined) choice.byLiteral.set(key, [branch]);
        }
    }
    return choice;
}
