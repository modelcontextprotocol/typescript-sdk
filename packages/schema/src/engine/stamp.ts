// Gives a busy rule loops of its own without eval: V8 optimises each shipped copy of a loop apart, with its arguments as constants.
import { blanks } from './blanks.js';
import { ALL, ARRAY, BOOLEAN, FRACTION, INTEGER, isObject, kindOf, NUMBER, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Rule } from './rule';
import { COLD, LARGE, OVERFLOW } from './rule';
import type { Check } from './scan';
import { again, check, conclude, limitsKeys, listed, lists, noteItem, noteProperty, read, readsByName, within } from './scan';
import { split } from './split';
import { isUnion } from './walk';

// A copy loses its constants once it is used twice, so it is never handed out again. Tests set `reuse` so as not to run out.
export const stamping = { reuse: false };
let pools: ReturnType<typeof blanks> | undefined;

// How many members the copies in each pool take.
const WIDTHS = [2, 5, 12];

// Returns null if the rule's own loop would still be a shared one.
export function stamp(root: Rule, mode: number): Check | null {
    if (stamping.reuse || !pools) pools = blanks();
    const [arrays, ...objects] = pools;
    const made = new Map<Rule, Check | null>();

    function loop(rule: Rule, mode: number): Check | null {
        // Inside a union, using a check twice could multiply the work, which only the shared loops guard against.
        if (made.has(rule)) return mode === QUIET ? null : made.get(rule)!;
        made.set(rule, mode === QUIET ? null : v => own?.(v) ?? true);
        const own: Check | null =
            (rule.logic ? union : rule.plain & ~rule.pass & OBJECT ? object : array)(rule, mode) ?? tested(rule, mode);
        if (mode !== QUIET) made.set(rule, own);
        return own;
    }

    // None of these checks passes undefined.
    const member = (rule: Rule, mode: number): Check =>
        scalar(rule) ??
        (rule.logic && mode === QUIET ? null : loop(rule, mode)) ??
        (v => v === undefined || (check(rule, v, mode) ?? false));

    function union(rule: Rule): Check | null {
        const pass = rule.pass & ~OTHER;
        const branches = rule.logic!.anyOf?.filter(branch => branch.pass !== branch.types) ?? [];
        if (!isUnion(rule.logic!) || branches.length === 0 || branches.length > 2) return null;
        const [first, second = nothing] = branches.map(branch => member(branch, QUIET));
        return v => (pass & kindOf(v)) === 0 && first!(v) !== false && second(v) !== false;
    }

    function tested(rule: Rule, mode: number): Check | null {
        const kind = rule.extra?.contains ? ARRAY : OBJECT;
        const parts = rule.logic ? null : split(rule, kind);
        if (!parts?.test || parts.allOf.length > 0) return null;
        const { test } = parts;
        const body = member(parts.body, mode);
        return v => kindOf(v) !== kind || !test(v) || body(v);
    }

    function array(rule: Rule, mode: number): Check | null {
        const { items, limits } = rule;
        if (items === null || (rule.plain & ARRAY) === 0) return null;
        if (items.pass === STRING && limits === null) return strings;
        const blank = arrays.pop();
        if (!blank) return null;
        return blank(
            limits?.minSize ?? 0,
            limits?.maxSize ?? LARGE,
            mode !== ALL,
            (i, v, finding, errors) => (mode === QUIET ? again() : noteItem(rule, i, v, finding, mode, errors)),
            member(items, mode)
        );
    }

    function object(rule: Rule, mode: number): Check | null {
        const { needed, rest } = rule;
        // A rule that has seen no objects is not worth a blank.
        if (needed >= OVERFLOW || limitsKeys(rule) || (rule.first !== null && rule.cold === COLD && !stamping.reuse)) return null;
        // With the required properties first, a member's bit is its weight.
        const slots = rule.slots().toSorted((a, b) => (a.weight || LARGE) - (b.weight || LARGE));
        const pool = WIDTHS.findIndex((width, i) => rule.size <= width && objects[i]!.length > 0 && (i > 0 || readsByName(rule, slots)));
        if (pool === -1) return null;
        const byName = pool === 0;
        return objects[pool]!.pop()!(
            isObject,
            read,
            (i, key, v, finding, faults, object) =>
                mode === QUIET || (byName && slots[i]?.weight === 0 && !lists(object, key))
                    ? again()
                    : noteProperty(rule, slots[i] ?? null, key, v, finding, mode, faults),
            (object, seen, faults) => mode === QUIET || conclude(rule, object, needed & ~seen, faults, mode),
            needed,
            rest ? member(rest, mode) : rest === false ? nothing : byName ? null : () => false,
            ...Array.from({ length: WIDTHS[pool]! }, (_, i) =>
                slots[i] ? [slots[i].key, member(slots[i].rule, mode)] : [null, null]
            ).flat()
        );
    }

    return loop(root, mode);
}

const nothing: Check = () => true;
const string: Check = v => typeof v !== 'string';
const boolean: Check = v => typeof v !== 'boolean';
const integer: Check = v => !Number.isInteger(v);
const number: Check = v => !Number.isFinite(v);

const strings: Check = v => {
    if (!Array.isArray(v)) return true;
    for (let i = 0; i !== v.length; i++) if (typeof v[i] !== 'string') return true;
    return false;
};

// These checks are small, so that V8 inlines them into the loop.
function scalar({ pass, plain, types, values, limits }: Rule): Check | undefined {
    if (pass === STRING) return string;
    if (pass === BOOLEAN) return boolean;
    if (pass === types && pass & ~NUMBER) return v => (pass & ~OTHER & kindOf(v)) === 0;
    if (values !== null) return plain & STRING && limits === null ? v => typeof v !== 'string' || !listed(values, v) : undefined;
    if (plain === STRING) return v => typeof v !== 'string' || !within(limits!, v);
    if ((plain & INTEGER) === 0 || types & ~NUMBER) return undefined;
    const wrong = plain & FRACTION ? number : integer;
    return limits === null ? wrong : v => wrong(v) || !within(limits, v);
}
