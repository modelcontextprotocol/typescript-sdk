// Gives a busy rule loops of its own without eval: V8 optimises each shipped copy of a loop apart, with its arguments as constants.
import { byIndex, byKey5, byKey12, byKey24, byName2 } from './blanks.js';
import { FAILED } from './errors';
import { ALL, ANY, ARRAY, BOOLEAN, FRACTION, INTEGER, isObject, kindOf, NUMBER, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Rule } from './rule';
import { ALWAYS, COLD, LARGE, OVERFLOW, UNEVALUATED } from './rule';
import type { Check } from './scan';
import {
    again,
    check,
    conclude,
    hidesRequired,
    limitsKeys,
    listed,
    lists,
    noteItem,
    noteProperty,
    read,
    readsByName,
    within
} from './scan';

// A copy loses its constants once it is used twice, so it is never handed out again. Tests set `reuse` so as not to run out.
export const stamping = { reuse: false };
const pools = new Map<() => unknown[], unknown[]>();

function poolOf<Blank>(load: () => Blank[]): Blank[] {
    if (stamping.reuse || !pools.has(load)) pools.set(load, load());
    return pools.get(load) as Blank[];
}

const OBJECT_BLANKS = [
    { load: byName2, width: 2, byName: true },
    { load: byKey5, width: 5, byName: false },
    { load: byKey12, width: 12, byName: false },
    { load: byKey24, width: 24, byName: false }
];

// Returns null if the rule's own loop would still be a shared one.
export function stamp(rule: Rule, mode: number): Check | null {
    // Recursion through a union could multiply the work, which only the shared loops guard against.
    const outer = open.get(rule);
    if (outer || open.size === MAX_DEPTH) return outer && mode !== QUIET ? v => outer.check(v) : null;
    const own = { check: nothing };
    open.set(rule, own);
    try {
        const made = stampRule(rule, mode);
        return made && (own.check = made);
    } finally {
        open.delete(rule);
    }
}

function stampRule(rule: Rule, mode: number): Check | null {
    const { logic } = rule;
    if (logic === null)
        return rule.plain & ~rule.pass & OBJECT ? stampObject(rule, mode) : rule.plain & ARRAY ? stampArray(rule, mode) : null;
    if (logic.not || logic.oneOf || rule.flags & UNEVALUATED || !(logic.fusion || stamping.reuse)) return null;
    // Long combinations are quicker fused.
    const parts = [logic.body, ...logic.refs, ...logic.allOf].filter(part => part.pass !== ANY);
    const branches = logic.anyOf?.filter(branch => branch.pass !== branch.types);
    if (parts.length > 4 || branches?.length === 0 || (branches && branches.length > 2)) return null;
    const checks = parts.map(part => member(part, QUIET));
    const { condition } = logic;
    if (branches) checks.push(either(rule.pass & ~OTHER, ...branches.map(branch => member(branch, QUIET))));
    if (condition) {
        const [whenTrue, whenFalse] = [member(logic.whenTrue ?? ALWAYS, QUIET), member(logic.whenFalse ?? ALWAYS, QUIET)];
        checks.push(v => (check(condition, v, QUIET) === null ? whenTrue(v) : whenFalse(v)));
    }
    const [a = nothing, b = anything, c = anything, d = anything, e = anything, f = anything] = checks;
    return v => Boolean(a(v) || b(v) || c(v) || d(v) || e(v) || f(v));
}

function either(pass: number, first = nothing, second = nothing): Check {
    return pass === 0 ? v => first(v) && second(v) : v => (pass & kindOf(v)) === 0 && first(v) && second(v);
}

// The rules being stamped, each with a place for its check.
const open = new Map<Rule, { check: Check }>();
const MAX_DEPTH = 8;

function stampObject(rule: Rule, mode: number): Check | null {
    if (rule.size > 24 || rule.needed >= OVERFLOW || limitsKeys(rule) || (rule.size === 0 && !(rule.rest && rule.rest.pass !== ANY)))
        return null;
    // A rule that has seen no objects is not worth a blank.
    if (rule.first !== null && rule.cold === COLD && !stamping.reuse && mode !== QUIET) return null;
    // With the required properties first, a member's bit is its weight.
    const slots = rule.slots().toSorted((a, b) => (a.weight || LARGE) - (b.weight || LARGE));
    const named = readsByName(rule, slots);
    const kind = OBJECT_BLANKS.find(({ load, width, byName }) => slots.length <= width && (named || !byName) && poolOf(load).length > 0);
    if (!kind) return null;
    const { byName } = kind;
    const blank = poolOf(kind.load).pop()!;
    const members: (string | Check | null)[] = [];
    const required = rule.needed;
    for (const slot of slots) members.push(slot.key, member(slot.rule, mode));
    const rest = rule.rest === null ? (byName ? null : anything) : rule.rest === false ? nothing : member(rule.rest, mode);
    while (members.length < 2 * kind.width) members.push(null);
    if (mode === QUIET) return blank(isObject, read, () => again(null), nothing as () => true, required, rest, ...members);
    return blank(
        isObject,
        read,
        (i, key, v, finding, faults, object) => {
            if (i >= slots.length) return noteProperty(rule, null, key, v, finding, mode, faults);
            return byName && slots[i]!.weight === 0 && !lists(object, key)
                ? again(faults)
                : noteProperty(rule, slots[i]!, key, v, finding, mode, faults);
        },
        (object, seen, faults) => {
            const missing = required & ~seen;
            return (!byName && missing !== 0 && hidesRequired(rule, object, missing)) || conclude(rule, object, missing, faults, mode);
        },
        required,
        rest,
        ...members
    );
}

function stampArray(rule: Rule, mode: number): Check | null {
    const { items, limits } = rule;
    if (items === null) return null;
    if (items.pass === STRING && limits === null) return strings;
    const blank = poolOf(byIndex).pop();
    if (!blank) return null;
    const item = items.logic === null && items.types < ARRAY ? member(items, mode) : stamp(items, mode);
    if (item === null) {
        poolOf(byIndex).push(blank);
        return null;
    }
    return blank(
        limits?.minSize ?? 0,
        limits?.maxSize ?? LARGE,
        mode !== ALL,
        (i, v, finding, errors) => (mode === QUIET ? FAILED : noteItem(rule, i, v, finding, mode, errors)),
        item
    );
}

const anything: Check = () => false;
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

// These checks are small, so that V8 inlines them into the loop. None of them passes undefined.
function member(rule: Rule, mode: number): Check {
    const { values, limits } = rule;
    const pass = rule.pass & ~OTHER;
    if (pass === STRING) return string;
    if (pass === BOOLEAN) return boolean;
    if (pass & INTEGER && (pass & ~NUMBER) === 0) return pass & FRACTION ? number : integer;
    if (rule.plain & STRING && values !== null && limits === null) return v => typeof v !== 'string' || !listed(values, v);
    if (values === null && limits !== null) {
        const { min, max } = limits;
        const plain = rule.plain & (INTEGER | FRACTION);
        if (rule.plain === STRING) return v => typeof v !== 'string' || !within(limits, v);
        if (limits.number !== null && rule.plain & INTEGER) return v => (plain & kindOf(v)) === 0 || !within(limits, v);
        if (rule.plain & INTEGER && (rule.types & ~NUMBER) === 0) {
            return rule.plain & FRACTION
                ? v => !(Number.isFinite(v) && v >= min && v <= max)
                : v => !(Number.isInteger(v) && v >= min && v <= max);
        }
    }
    if (rule.pass === rule.types) return v => (pass & kindOf(v)) === 0;
    return stamp(rule, mode) ?? (v => v === undefined || (check(rule, v, mode) ?? false));
}
