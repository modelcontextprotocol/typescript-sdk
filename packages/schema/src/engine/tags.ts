// A union that is in use only tries the branches that a value or its tag leaves in the running.
import { cache, grow, growth } from './growth';
import { OBJECT } from './kinds';
import { charge, maybeNumeral } from './meter';
import type { Logic, Rule } from './rule';
import type { Loose } from './types';
import { keyOf } from './values';

// Sorting the branches costs many ordinary visits.
const SORT_AFTER = 20;
// Many unions can refer to one list, so a metered call that has added much makes do with shorter ones.
const maxLiterals = () => (growth.units < 500_000 ? 32 : 4);
// Each union keeps its own copy of a literal that may be a numeral.
const MAX_LENGTH = 100;
const MAX_TAGS = 3;
const MAX_PARTS = 4;
const MAX_SLOTS = 64;

export interface Choice {
    // The property that decides, or null if the value itself does.
    tag: string | null;
    // Set if some branch can do without the tag.
    optional: boolean;
    // The branches that each literal allows. Those that allow anything are in `open`.
    byLiteral: Map<unknown, Rule[]>;
    open: Rule[];
}

// The branches that the value could match, in no particular order.
export function candidates(logic: Logic, branches: Rule[], v: Loose, kind: number): Rule[] {
    const { choice } = logic;
    if (choice === undefined && ++logic.visits > SORT_AFTER) {
        logic.visits = 0;
        cache(logic, 'choice', null, 0);
        logic.choice = choose(branches);
    }
    if (!choice) return branches;
    const { tag, optional, byLiteral, open } = choice;
    if (tag !== null && (kind !== OBJECT || (optional && !Object.prototype.propertyIsEnumerable.call(v, tag)))) return branches;
    const key = keyOf(tag === null ? v : v[tag]);
    if (key === undefined) return branches;
    const found = byLiteral.get(key);
    if (found === undefined || open.length === 0) return found ?? open;
    charge(found.length + open.length);
    return [...found, ...open];
}

// Some of the rules that a value must pass if it is to pass this one.
function partsOf(rule: Rule): Rule[] {
    const parts = [rule];
    for (const { logic, size } of parts) {
        charge(8 + size);
        if (logic !== null) for (const operands of [logic.refs, logic.allOf]) parts.push(...operands.slice(0, MAX_PARTS - parts.length));
    }
    return parts;
}

const isCheap = (literal: unknown) => typeof literal !== 'string' || literal.length <= MAX_LENGTH || !maybeNumeral(literal);
const literalsOf = (rule: Rule) =>
    partsOf(rule).find(({ values }) => values !== null && values.length <= maxLiterals() && values.every(literal => isCheap(literal)))
        ?.values;
export const membersOf = (branch: Rule) =>
    partsOf(branch).flatMap(part => part.slots().filter((slot, i) => slot.rank > 0 && i < MAX_SLOTS));

function choose(branches: Rule[]): Choice | null {
    if (branches.length === 2 && (branches[0]!.types & branches[1]!.types) === 0) return null;
    const tagged = branches.slice(0, MAX_PARTS).flatMap(branch => membersOf(branch).filter(slot => literalsOf(slot.rule)));
    let best: Choice | null = null;
    for (const tag of [null, ...new Set(tagged.map(slot => slot.key))].slice(0, 1 + MAX_TAGS)) {
        const choice: Choice = { tag, optional: false, byLiteral: new Map(), open: [] };
        for (const branch of branches) {
            const slot =
                tag === null ? { rule: branch, weight: 1 } : membersOf(branch).find(({ key, rule }) => key === tag && literalsOf(rule));
            const literals = slot && literalsOf(slot.rule);
            charge(32);
            if (!literals) choice.open.push(branch);
            choice.optional ||= slot?.weight === 0;
            for (const key of new Set(literals?.map(literal => keyOf(literal)))) {
                if (choice.byLiteral.get(key)?.push(branch) === undefined) choice.byLiteral.set(key, [branch]);
            }
        }
        if (choice.byLiteral.size > (best?.byLiteral.size ?? 1)) best = choice;
    }
    if (best === null) return null;
    grow(16 + best.open.length);
    for (const [key, found] of best.byLiteral) grow(16 + 2 * found.length + (String(key).length >> 3));
    return best;
}
