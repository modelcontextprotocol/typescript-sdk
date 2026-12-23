// A rule's own code is not metered, so a metered validator only gets it if it goes over each value a few times at most.
import { ARRAY, OBJECT, STRING } from './kinds';
import type { Rule } from './rule';

// The work that a rule does on a value, and the most that it does on any one value inside an array or an object.
type Load = [here: number, inArray: number, inObject: number];

// Applying a rule counts as 1, and going through the value's members or characters as this.
const PASS = 32;
const MAX_LOAD = 256;
const MAX_RULES = 2000;
const MAX_ROUNDS = 8;
// A long chain of references would run out of stack.
const MAX_DEPTH = 300;

const present = (rules: unknown[]) => rules.filter(rule => rule && !Array.isArray(rule)) as Rule[];

export function isLight(root: Rule): boolean {
    const loads = new Map<Rule, Load>();
    const visited = new Set<Rule>();
    let changed = true;
    let heavy = false;
    let depth = 0;
    const peak = (rule: Rule) => Math.max(...loadOf(rule));
    const largest = (rules: unknown[]) => {
        let most = 0;
        for (const rule of present(rules)) most = Math.max(most, peak(rule));
        return most;
    };
    const total = (rules: unknown[]) => present(rules).reduce((sum, rule) => sum + peak(rule), 0);

    function loadOf(rule: Rule): Load {
        const known = loads.get(rule) ?? [0, 0, 0];
        heavy ||= visited.size > MAX_RULES || depth > MAX_DEPTH;
        if (heavy || visited.has(rule)) return known;
        visited.add(rule);
        depth++;
        const { logic, items, rest } = rule;
        const extra = rule.extra ?? {};
        const patterns = extra.patternProperties?.map(entry => entry[1]) ?? [];
        const needs = [extra.dependencies, extra.dependentRequired, extra.dependentSchemas].flatMap(
            entries => entries?.map(entry => entry[1]) ?? []
        );
        const searched = 4 * (needs.length + needs.flat().length) + (rule.values?.filter(value => typeof value !== 'string').length ?? 0);
        // Generated code compares a string with each listed value, and a key with each declared one, unless there are very many.
        const compared = (Math.min(rule.values?.length ?? 0, 32) >> 1) + (Math.min(rule.slots().length, 200) >> 2);
        const divided = extra.multipleOf === undefined ? 0 : 4;
        const counted = [extra.propertyNames, extra.minProperties ?? extra.maxProperties].filter(operand => operand !== undefined).length;
        const load: Load = [
            1 + searched + compared + divided + PASS * (patterns.length + counted + (rule.flags & (STRING | ARRAY | OBJECT) ? 1 : 0)),
            largest([items, extra.additionalItems, ...(extra.prefixItems ?? [])]) + total([extra.contains, extra.unevaluatedItems]),
            largest([rest, ...rule.slots().map(slot => slot.rule)]) + total([...patterns, extra.propertyNames, extra.unevaluatedProperties])
        ];
        const operands = logic
            ? [logic.refs, logic.allOf, logic.anyOf, logic.oneOf, logic.not, logic.condition, logic.whenTrue, logic.whenFalse]
            : [];
        for (const operand of present([...operands.flat(), ...needs])) for (const [i, work] of loadOf(operand).entries()) load[i]! += work;
        changed ||= load.some((work, i) => work !== known[i]);
        heavy ||= Math.max(...load) > MAX_LOAD;
        loads.set(rule, load);
        depth--;
        return load;
    }

    // The load of a recursive schema either settles or grows without limit.
    for (let round = 0; changed && !heavy; round++) {
        heavy = round === MAX_ROUNDS;
        changed = false;
        visited.clear();
        loadOf(root);
    }
    return !heavy;
}
