// Gives a busy rule loops of its own without eval: V8 optimises each shipped copy of a loop apart, with its arguments as constants.
import { byIndex, byKey5, byKey12, byKey24, byName2, readers, wrappers } from './blanks.js';
import { FAILED } from './errors';
import { fuse } from './fuse';
import { ALL, ANY, ARRAY, BOOLEAN, FRACTION, INTEGER, isObject, kindOf, NUMBER, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Rule } from './rule';
import { ALWAYS, COLD, CONST, ENUM, LARGE, OVERFLOW, UNEVALUATED } from './rule';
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
import { dependentsOf, split } from './split';
import { has, includes } from './values';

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
    if (open.size === 0) room = MAX_RULES;
    if (outer || open.size === MAX_DEPTH || room-- <= 0) return outer && mode !== QUIET ? v => outer.check(v) : null;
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
    const { logic, values, flags, types } = rule;
    if (values !== null && (flags === ENUM || flags === CONST) && rule.extra === null)
        return v => (types & ~OTHER & kindOf(v)) === 0 || !includes(values, v);
    const rare = stampSplit(rule, OBJECT) ?? stampSplit(rule, ARRAY);
    if (rare !== null) return rare;
    if (logic === null)
        return rule.plain & ~rule.pass & OBJECT ? stampObject(rule, mode) : rule.plain & ARRAY ? stampArray(rule, mode) : null;
    if (logic.not || logic.oneOf || flags & UNEVALUATED) return null;
    // Long combinations are quicker fused.
    const parts = [logic.body, ...logic.refs, ...logic.allOf].filter(part => part.pass !== ANY);
    const branches = logic.anyOf?.filter(branch => branch.pass !== branch.types);
    if (parts.length > 4 || branches?.length === 0 || (branches && branches.length > 2)) return null;
    // Fusion shows that a rule is used, but the operands of a fused rule have none of their own.
    const used = logic.fusion || stamping.reuse;
    const holds = logic.condition && (used || mode === QUIET) ? tagTest(logic.condition) : null;
    if (!used && !holds) return null;
    const checks = parts.map(part => member(part, QUIET));
    const { condition } = logic;
    if (branches) checks.push(either(rule.pass & ~OTHER, ...branches.map(branch => member(branch, QUIET))));
    if (condition) {
        const [whenTrue, whenFalse] = [member(logic.whenTrue ?? ALWAYS, QUIET), member(logic.whenFalse ?? ALWAYS, QUIET)];
        const test = holds ?? (v => check(condition, v, QUIET) === null);
        checks.push(v => (test(v) ? whenTrue(v) : whenFalse(v)));
    }
    const blank = condition && poolOf(wrappers).pop();
    return blank ? blank(every(checks)) : every(checks);
}

function every(checks: Check[]): Check {
    const [a = nothing, b = anything, c = anything, d = anything, e = anything, f = anything] = checks;
    return v => Boolean(a(v) || b(v) || c(v) || d(v) || e(v) || f(v));
}

function reader(key: string): ((object: unknown) => unknown) | undefined {
    return key in Object.prototype ? undefined : poolOf(readers).pop()?.(key);
}

// Decides a condition that is only about the value of one property. Unlike a check, it has to be exact.
function tagTest(condition: Rule): ((v: unknown) => boolean) | null {
    const { first: slot, size, rest, logic, plain } = condition;
    if (size !== 1 || rest !== null || logic !== null || (plain & OBJECT) === 0 || limitsKeys(condition)) return null;
    const { key, weight, rule } = slot!;
    const { values } = rule;
    const kinds = rule.plain & (STRING | BOOLEAN | INTEGER);
    const get = values !== null && rule.limits === null && reader(key);
    if (!get) return null;
    return v => {
        const tag = isObject(v) ? get(v) : undefined;
        if ((kinds & (typeof tag === 'string' ? STRING : kindOf(tag))) !== 0) {
            if (listed(values, tag)) return true;
            if (weight > 0 || lists(v as object, key)) return false;
        }
        return check(condition, v, QUIET) === null;
    };
}

function stampSplit(rule: Rule, kinds: number): Check | null {
    const parts = rule.extra?.steps || stamping.reuse ? split(rule, kinds) : null;
    // Taking a blank first bounds the work, however often references repeat a rule.
    const blank = parts && poolOf(wrappers).pop();
    if (!blank) return null;
    const { common } = parts;
    if (common.logic !== null) common.logic.fusion = fuse([common]);
    const checks = [kinds === ARRAY && rule.extra!.prefixItems ? stampTuple(rule) : member(common, QUIET)];
    const dependents = kinds === OBJECT ? dependentsOf(rule) : [];
    const few = dependents.length <= 4;
    const test = few ? parts.others : parts.rare;
    if (few) checks.push(...dependents.map(([key, needs]) => stampDependent(key, needs)));
    if (test) checks.push(v => !test(v));
    const [fits, doubt] = [kinds === ARRAY ? Array.isArray : isObject, every(checks)];
    return blank(v => !fits(v) || doubt(v));
}

function lacks(key: string): Check {
    const get = reader(key);
    return get ? v => get(v) === undefined : v => !has(v, key);
}

function stampDependent(key: string, needs: string[] | Rule): Check {
    const absent = lacks(key);
    if (!Array.isArray(needs)) {
        const unmet = member(needs, QUIET);
        return v => !absent(v) && unmet(v);
    }
    if (needs.length > 3) return v => !absent(v) && !needs.every(name => has(v, name));
    const [a = anything, b = anything, c = anything] = needs.map(name => lacks(name));
    return v => !absent(v) && (a(v) || b(v) || c(v));
}

function stampTuple({ extra, items, limits }: Rule): Check {
    const rest = member(extra!.additionalItems ?? items ?? ALWAYS, QUIET);
    const checks = extra!.prefixItems!.map(item => member(item, QUIET));
    const [a = rest, b = rest, c = rest] = checks;
    const { minSize = 0, maxSize = LARGE } = limits ?? {};
    return v => {
        if (v.length < minSize || v.length > maxSize) return true;
        if ((v.length > 0 && a(v[0])) || (v.length > 1 && b(v[1])) || (v.length > 2 && c(v[2]))) return true;
        for (let i = 3; i < v.length; i++) if (i < checks.length ? checks[i]!(v[i]) : rest(v[i])) return true;
        return false;
    };
}

function either(pass: number, first = nothing, second = nothing): Check {
    return pass === 0 ? v => first(v) && second(v) : v => (pass & kindOf(v)) === 0 && first(v) && second(v);
}

// The rules being stamped, each with a place for its check.
const open = new Map<Rule, { check: Check }>();
const MAX_DEPTH = 8;
// References can repeat a rule exponentially often, so each schema has only so many stamped.
const MAX_RULES = 256;
let room = 0;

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
