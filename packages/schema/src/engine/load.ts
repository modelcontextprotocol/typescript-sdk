// A rule's own code is not metered, so a metered validator only gets it if it goes over each value a few times at most.
import { tagOf } from './emit';
import { ARRAY, OBJECT, STRING } from './kinds';
import type { Rule, Slot } from './rule';
import { keyOf } from './values';

// The work that a rule does on a value, and the most that it does on any one value inside an array or an object.
type Load = [here: number, inArray: number, inObject: number];

// Applying a rule, and going through the value's members or characters. Data can keep V8 from optimising either.
const APPLY = 8;
const PASS = 25;
// Reading a tag that has just been read for another operand.
const TAG = 8;
const MAX_LOAD = 256;
const MAX_RULES = 2000;
const MAX_ROUNDS = 8;
// A long chain of references would run out of stack.
const MAX_DEPTH = 300;

export function isLight(root: Rule): boolean {
    const loads = new Map<Rule, Load>();
    const tags = new Map<Rule, Slot | undefined>();
    const visited = new Set<Rule>();
    let changed = true;
    let heavy = false;
    let depth = 0;
    const largest = (rules: unknown[]) => {
        let most = 0;
        for (const rule of rules) if (rule) most = Math.max(most, ...loadOf(rule as Rule));
        return most;
    };

    function loadOf(rule: Rule): Load {
        const known = loads.get(rule) ?? [0, 0, 0];
        heavy ||= visited.size > MAX_RULES || depth > MAX_DEPTH;
        if (heavy || visited.has(rule)) return known;
        visited.add(rule);
        depth++;
        const { logic, items, rest, values } = rule;
        const extra = rule.extra ?? {};
        const body = logic?.body ?? rule;
        // With any other keyword or type, the code could start on something other than the tag.
        if (body.flags === OBJECT && body.plain === OBJECT) tags.set(rule, tagOf(rule.slots()));
        // Generated code compares a value with each listed one, and a key with each declared one, unless there are very many.
        const compared = (Math.min(values?.length ?? 0, 32) >> 1) + (Math.min(rule.size, 200) >> 2);
        // Apart from tuples and the shortcut of split(), rare keywords are left to code that is metered.
        const passes = [
            extra.propertyNames,
            extra.unevaluatedProperties,
            extra.dependencies ?? extra.dependentRequired ?? extra.dependentSchemas,
            extra.minProperties || extra.maxProperties! < Infinity,
            rule.flags & (STRING | ARRAY | OBJECT)
        ];
        const load: Load = [
            APPLY + compared + (extra.multipleOf === undefined ? 0 : APPLY) + PASS * passes.filter(Boolean).length,
            largest([items, extra.additionalItems, ...(extra.prefixItems ?? [])]),
            largest([rest, ...rule.slots().map(slot => slot.rule)]) + largest([extra.propertyNames])
        ];
        const operands = logic && [
            logic.refs,
            logic.allOf,
            logic.anyOf,
            logic.oneOf,
            logic.not,
            logic.condition,
            logic.whenTrue,
            logic.whenFalse
        ];
        // Of the operands whose tags have no literal in common, at most one gets past its tag, so only the heaviest counts in full.
        const heaviest = [0, 0, 0];
        const literals = new Set();
        let key: string | undefined;
        for (const operand of operands?.flat() ?? []) {
            if (!operand || load[0] > MAX_LOAD) continue;
            const works = loadOf(operand);
            const tag = tags.get(operand);
            const apart =
                tag && (key ??= tag.key) === tag.key && tag.rule.values!.every(value => literals.size < literals.add(keyOf(value)).size);
            for (const [i, work] of works.entries()) {
                const before = heaviest[i]!;
                load[i]! += apart
                    ? (heaviest[i] = Math.max(work, before)) - before + (before && TAG + (tag.rule.values!.length >> 1))
                    : work;
            }
        }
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
