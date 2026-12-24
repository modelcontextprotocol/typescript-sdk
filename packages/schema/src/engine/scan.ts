// The shared loops. Every schema in the isolate runs through these few functions, so they are the only code that has to warm up.
import type { Fault, Result } from './errors';
import { addSlotSite, append, fail, FAILED, faultAt, missingFault, placeItems, surplus, under, underIndex, underKey } from './errors';
import { grow } from './growth';
import { twinsOf } from './keywords';
import { ALL, ANY, ARRAY, BRANCH, FIRST, kindOf, NAN, OBJECT, OTHER, QUIET, STRING } from './kinds';
import { charge, chargeKeys, chargeObject, keysOf } from './meter';
import type { Limits, Rule, Slot } from './rule';
import { CONST, ENUM, LARGE, LOGIC, OVERFLOW, UNEVALUATED, WIDE } from './rule';
import type { Loose } from './types';
import { codePoints, has, includes, keyOf, sameText } from './values';
import { effort, walk } from './walk';

export function check(rule: Rule, v: Loose, mode: number): Result {
    const kind = kindOf(v);
    if ((rule.pass & kind) !== 0) return null;
    return (rule.plain & kind) === OBJECT ? scanObject(rule, v, mode) : inspect(rule, v, kind, mode);
}

// The closer look, for a kind that is not in `rule.pass`.
export function inspect(rule: Rule, v: Loose, kind: number, mode: number): Result {
    const plain = rule.plain & kind;
    if (plain === OBJECT) return scanObject(rule, v, mode);
    if (plain === ARRAY) return scanArray(rule, v, mode);
    if (plain !== 0 && scalarFits(rule, v)) return null;
    return rule.logic !== null && rule.types & kind ? walk(rule, v, kind, mode) : reject(rule, v, kind, mode);
}

const MANY_VALUES = 32;
const MANY_NUMBERS = 64;
const sets = new WeakMap<unknown[], Set<unknown>>();

function amongMany(values: unknown[], v: unknown): boolean {
    const key = keyOf(v);
    if (key === undefined) return includes(values, v);
    if (!sets.has(values)) addSet(values);
    return sets.get(values)!.has(key);
}

function addSet(values: unknown[]): void {
    charge(8 * values.length);
    grow(16 + 5 * values.length, () => sets.delete(values));
    sets.set(values, new Set(values.map(value => keyOf(value))));
}

export function listed(values: unknown[], v: unknown): boolean {
    if (values.length > (typeof v === 'string' ? MANY_VALUES : MANY_NUMBERS)) return amongMany(values, v);
    if (values.length > 7) charge(values.length >> 3);
    if (typeof v !== 'string') return values.includes(v);
    for (let i = 0; i !== values.length; i++) if (sameText(values[i], v)) return true;
    return false;
}

export function within(limits: Limits, v: unknown): unknown {
    if (typeof v === 'number') return v >= limits.min && v <= limits.max && (limits.number === null || limits.number(v));
    if (typeof v !== 'string') return true;
    if (v.length > limits.maxLength || (v.length < limits.minLength && codePoints(v) * 2 - 1 < limits.minLength)) return false;
    if (limits.format !== null) charge(8 + (v.length >> 3));
    return (limits.pattern === null || limits.pattern.test(v)) && (limits.format === null || limits.format(v));
}

export function scalarFits({ values, limits }: Rule, v: unknown): unknown {
    return (values === null || listed(values, v)) && (limits === null || within(limits, v));
}

// The kinds for which the only error is `type`.
export const wrongKinds = ({ types, flags }: Rule) => (types === 0 || (flags & (CONST | ENUM | LOGIC)) !== 0 ? 0 : ANY & ~(types | flags));

function reject(rule: Rule, v: Loose, kind: number, mode: number): Result {
    const { flags, limits } = rule;
    if ((rule.types & kind) === 0) {
        if (mode === QUIET) return FAILED;
        if ((wrongKinds(rule) & kind) !== 0) return fail(rule, 'type', { type: rule.type });
        if (kind < NAN && rule.plain !== 0 && (flags & ANY) === 0 && !listed(rule.values!, v)) {
            // Counted so that a union that tries many is worth remembering. With all errors, an enum is more often for many items.
            if (mode !== ALL || (flags & CONST) !== 0) effort.steps++;
            return append(fail(rule, 'type', { type: rule.type }), modeIn(rule, mode) === FIRST ? null : unlisted(rule));
        }
    } else if ((rule.plain & kind) !== 0) {
        if (limits === null) return mode === QUIET ? FAILED : unlisted(rule);
        const errors = rule.values === null ? loneLimit(rule, limits, v, mode) : null;
        if (errors !== null) return errors;
    } else if (kind === ARRAY && isTupleOrSet(rule)) return scanTupleOrSet(rule, v, mode);
    return walk(rule, v, kind, mode);
}

function unlisted(rule: Rule): Fault {
    return rule.flags & ENUM ? fail(rule, 'enum', { allowedValues: rule.values }) : fail(rule, 'const', { allowedValue: rule.values![0] });
}

// The error for a scalar that is not within its limits, where only one keyword can be the cause. No expression is run again.
function loneLimit(rule: Rule, limits: Limits, v: string | number, mode: number): Result {
    const extra = rule.extra!;
    if (typeof v === 'string') {
        const { pattern, format } = limits;
        if (v.length > limits.maxLength) return null;
        if (v.length < extra.minLength! && (mode !== ALL || (pattern ?? format) === null)) {
            effort.steps++;
            return mode === QUIET ? FAILED : fail(rule, 'minLength', { limit: extra.minLength });
        }
        if (v.length < limits.minLength || (pattern === null) === (format === null)) return null;
        if (mode === QUIET) return FAILED;
        return pattern ? fail(rule, 'pattern', { pattern: extra.pattern }) : fail(rule, 'format', { format: extra.format });
    }
    if (mode === QUIET || limits.number !== null || v < limits.min === v > limits.max) return null;
    const low = v < limits.min;
    if ((low ? extra.exclusiveMinimum : extra.exclusiveMaximum) !== undefined) return null;
    return fail(rule, low ? 'minimum' : 'maximum', { comparison: low ? '>=' : '<=', limit: low ? extra.minimum : extra.maximum });
}

// Like check(), for a value that has been turned down at a glance. Where only strings are allowed, one is not tested again.
function explain(rule: Rule, v: unknown, kind: number, mode: number): Result {
    if ((rule.pass & kind) !== 0) return null;
    return (rule.types | kind) === STRING && rule.plain === STRING ? reject(rule, v, kind, mode) : inspect(rule, v, kind, mode);
}

// Generated code asks through these two. The shared loops charge for a value before they look at it, and that code does not.
export function consult(rule: Rule, v: unknown, mode: number): Result {
    charge(1);
    return check(rule, v, mode);
}

export function examine(rule: Rule, v: unknown, mode: number): Result {
    charge(1);
    return explain(rule, v, kindOf(v), mode);
}

// Ajv forgets that it is inside anyOf or oneOf where a schemaPath restarts.
export const modeIn = (rule: Rule, mode: number): number => (mode === BRANCH && rule.keyword === '#' ? FIRST : mode);

// Whether a rule's rare keywords for arrays are at most a tuple and uniqueItems.
export const isTupleOrSet = ({ flags, extra }: Rule): boolean => (flags & (CONST | ENUM | UNEVALUATED)) === 0 && !extra!.contains;

function scanTupleOrSet(rule: Rule, array: Loose[], mode: number): Result {
    const extra = rule.extra!;
    const tuple = extra.prefixItems;
    if (badSize(rule, array) || (tuple && array.length > tuple.length)) return walk(rule, array, ARRAY, mode);
    let errors = tuple ? null : scanArray(rule, array, mode);
    charge(4);
    for (let i = 0; tuple && i !== array.length && (errors === null || mode === ALL); i++) {
        charge(4);
        const found = check(tuple[i]!, array[i], modeIn(rule, mode));
        if (found !== null) errors = append(errors, underIndex(i, found));
    }
    const twins = extra.uniqueItems && (errors === null || mode === ALL) && twinsOf(rule, array);
    return twins ? append(errors, mode === QUIET ? FAILED : fail(rule, 'uniqueItems', twins, true)) : errors;
}

export const badSize = ({ limits }: Rule, { length }: unknown[]) => limits !== null && (length < limits.minSize || length > limits.maxSize);

function scanArray(rule: Rule, array: Loose[], mode: number): Result {
    if (badSize(rule, array)) return walk(rule, array, ARRAY, mode);
    let item = rule.items;
    if (item === null) return null;
    charge(array.length);
    const { pass, plain } = item;
    let errors: Result = null;
    let i = 0;
    // A loop without calls is much quicker, and most arrays hold only strings.
    if ((pass & STRING) !== 0) while (i !== array.length && typeof array[i] === 'string') i++;
    for (; i !== array.length; i++) {
        const v = array[i];
        const kind = kindOf(v);
        if ((pass & kind) !== 0) continue;
        const inner = mode === BRANCH ? modeIn(rule, mode) : mode;
        if ((plain & kind) === 0 && mode !== QUIET) item = placeItems(rule);
        const found = (plain & kind) === OBJECT ? scanObject(item, v, inner) : inspect(item, v, kind, inner);
        if (found === null) continue;
        errors = append(errors, underIndex(i, found));
        if (mode !== ALL) break;
    }
    return errors;
}

function scanObject(rule: Rule, object: Record<string, Loose>, mode: number): Result {
    if (rule.cold !== 0 && !admit(rule, object)) return scanOther(rule, object, mode);
    let expected = rule.first!;
    let missing = rule.needed;
    let unseen = rule.size;
    let others = 0;
    let faults: Fault | null = null;
    let first;
    for (const key in object) {
        first ??= key;
        const v = read(object, key);
        let slot = expected;
        if (slot.key !== key) {
            if (rule.size > WIDE) {
                slot = rule.extra!.index!.get(key) ?? expected;
            } else {
                do slot = slot.next;
                while (slot.key !== key && slot !== expected);
            }
            if (slot === expected) {
                if (rule.rest !== null) faults = additional(rule, key, v, mode, faults);
                if (faults !== null && mode === QUIET) return abandon(object);
                others++;
                continue;
            }
        }
        const { pass } = slot;
        expected = slot.next;
        missing -= slot.weight;
        unseen--;
        if (typeof v === 'string' && (pass & STRING) !== 0) continue;
        const kind = kindOf(v);
        if ((pass & kind) !== 0) continue;
        if (faults !== null && mode !== ALL && faults.rank < slot.rank && v !== undefined) continue;
        // This repeats the start of inspect(), which V8 does not inline into a recursive caller.
        const child = slot.rule;
        const plain = child.plain & kind;
        const inner = mode === BRANCH ? modeIn(rule, mode) : mode;
        let errors: Result;
        if (plain === OBJECT) errors = scanObject(child, v, inner);
        else if (plain === ARRAY) errors = scanArray(child, v, inner);
        else if (plain !== 0 && kind !== OTHER) errors = scalarFits(child, v) ? null : reject(child, v, kind, inner);
        else if (v === undefined && slot.rank > 0) {
            missing += slot.weight;
            continue;
        } else {
            if (v === undefined) missing += slot.weight;
            if (mode !== QUIET) {
                faults = suspect(rule, slot, v, kind, inner, faults);
                continue;
            }
            errors = (child.types & kind) === 0 ? FAILED : check(child, v, QUIET);
        }
        if (errors === null) continue;
        if (mode === QUIET) return abandon(object);
        faults = blame(rule, slot, errors, mode, faults);
    }
    chargeKeys(rule.size - unseen + others, first, object);
    if (unseen !== 0 && object.constructor !== Object && hidesProperties(rule, object)) return walk(rule, object, OBJECT, mode);
    return missing === 0 ? faults : (reportMissing(rule, object, missing, faults, mode) ?? walk(rule, object, OBJECT, mode));
}

function abandon(object: object): Result {
    chargeObject(object);
    return FAILED;
}

// Runs for a rule's first objects, and always for rules that limit keys or name no properties.
function admit(rule: Rule, object: object): boolean {
    // V8 updates an object with an outdated shape on its first read. If that happened inside for-in, the loop would stay slow.
    if (rule.first === null || object.constructor === admit) return false;
    if (limitsKeys(rule)) return keysFit(rule, rule.limits!, object);
    rule.cold--;
    return true;
}

export function limitsKeys({ limits, extra }: Rule): boolean {
    return limits !== null && (limits.minSize > 0 || limits.maxSize < LARGE || ((extra!.propertyNames?.pass ?? ANY) & STRING) === 0);
}

export function keysFit(rule: Rule, limits: Limits, object: object): boolean {
    const names = rule.extra!.propertyNames;
    const size = keysOf(object).length;
    if (names) for (const key in object) if (check(names, key, QUIET) !== null) return false;
    return size >= limits.minSize && size <= limits.maxSize;
}

// Objects used as maps get a loop of their own. They tend to be hash tables, which would slow the main loop for everyone.
function scanOther(rule: Rule, object: Record<string, unknown>, mode: number): Result {
    if (rule.first !== null || (limitsKeys(rule) && !keysFit(rule, rule.limits!, object))) return walk(rule, object, OBJECT, mode);
    if (rule.rest === null || (rule.rest !== false && rule.rest.pass === ANY)) return null;
    let faults: Fault | null = null;
    let count = 0;
    let first;
    for (const key in object) {
        first ??= key;
        count++;
        faults = additional(rule, key, read(object, key), mode, faults);
        if (faults !== null && mode !== ALL) break;
    }
    if (faults === null || mode === ALL) chargeKeys(count, first, object);
    else chargeObject(object);
    return faults;
}

// Whether the object has a property, such as a class's getter, that the rule names and for-in does not list.
export function hidesProperties(rule: Rule, object: object): boolean {
    charge(4 * rule.size);
    for (let slot = rule.first!, left = rule.size; left > 0; slot = slot.next, left--) {
        if (has(object, slot.key) && !Object.prototype.propertyIsEnumerable.call(object, slot.key)) return true;
    }
    return false;
}

// Looks at a property that did not pass at a glance, or that a rule's own code has tested.
function suspect(rule: Rule, slot: Slot, v: unknown, kind: number, mode: number, faults: Result): Result {
    if ((wrongKinds(slot.rule) & kind) === 0) {
        const errors = explain(slot.rule, v, kind, mode);
        return errors === null ? faults : blame(rule, slot, errors, mode, faults);
    }
    const site = slot.site ?? addSlotSite(rule, slot);
    return insert(faultAt(site, { type: slot.rule.type }, site.segment, slot.rank), mode, faults);
}

export const mistyped = (rule: Rule, slot: Slot, path: string, faults: Result): Result =>
    append(faults, faultAt(slot.site ?? addSlotSite(rule, slot), { type: slot.rule.type }, path, 0));

function additional(rule: Rule, key: string, v: unknown, mode: number, faults: Result): Result {
    if (rule.rest === false) return mode === QUIET ? FAILED : insert(forbid(rule, key), mode, faults);
    const errors = check(rule.rest!, v, modeIn(rule, mode));
    return errors === null ? faults : insert(underKey(key, errors), mode, faults);
}

const forbid = (rule: Rule, key: string) => fail(rule, 'additionalProperties', { additionalProperty: key });

function blame(rule: Rule, slot: Slot, errors: Fault, mode: number, faults: Result): Fault {
    const undeclared = slot.rank === 0 && rule.rest === false;
    return insert(
        undeclared ? forbid(rule, slot.key) : under((slot.site ?? addSlotSite(rule, slot)).segment, errors, slot.rank),
        mode,
        faults
    );
}

// Adds the errors of one property to those of its object, in Ajv's order.
const insert = (more: Fault, mode: number, faults: Result) => (faults === null ? more : merge(more, mode, faults));

function merge(more: Fault, mode: number, faults: Fault): Fault {
    if (faults.rank <= more.rank) return mode === ALL ? append(faults, more)! : faults;
    if (mode !== ALL) return more;
    if (surplus(more)) return faults;
    let later = faults.oldest ?? faults;
    for (; later.earlier !== null && later.earlier.rank > more.rank; later = later.earlier.oldest ?? later.earlier) charge(1);
    (more.oldest ?? more).earlier = later.earlier;
    later.earlier = more;
    faults.length += more.length;
    return faults;
}

// The bits that are left in `missing` name the slots. Returns null if a property that for-in did not list is there after all.
function reportMissing(rule: Rule, object: object, missing: number, faults: Result, mode: number): Result {
    if (missing >= OVERFLOW) return reportOverflow(rule, object, faults, mode);
    let errors: Result = null;
    for (let slot = rule.first!; missing !== 0; missing -= slot.weight) {
        charge(rule.size >> 2);
        while (slot.weight !== (missing & -missing)) slot = slot.next;
        if (slot.key in object && has(object, slot.key)) return null;
        if (mode === QUIET) return FAILED;
        errors = append(errors, missingFault(rule, slot));
        if (mode !== ALL) return errors;
    }
    return faults === null ? errors : append(errors, faults);
}

function reportOverflow(rule: Rule, object: object, faults: Result, mode: number): Result {
    if (hidesProperties(rule, object)) return null;
    let errors: Result = null;
    for (const key of rule.extra!.required!) {
        if (has(object, key)) continue;
        errors = append(errors, mode === QUIET ? FAILED : fail(rule, 'required', { missingProperty: key }, true));
        if (mode !== ALL) return errors;
    }
    return append(errors, faults);
}

// What a rule's own code reports about a value: its errors, or true to have the shared loops look at it.
export type Finding = Fault | true;

// A rule's own code, from emit() or stamp(). Returns false if the value is valid.
export type Check = (v: Loose) => Finding | false;

// V8 13.6 keeps no feedback for object[key] written inside for-in, so one integer key would deoptimise that loop endlessly.
export const read = (object: Record<string, Loose>, key: string): Loose => object[key];

// Reading by name is quickest while objects come in few shapes. With more keys to vary, going by the object's own keys wins.
export function readsByName({ rest }: Rule, slots: Slot[]): boolean {
    const optional = slots.filter(slot => slot.weight === 0).length;
    if (rest === null ? optional > 1 || slots.length > 6 : slots.length + optional > 4) return false;
    return slots.every(slot => !(slot.key in Object.prototype) && (rest === null || slot.rank > 0));
}

// The shared loops pass over an optional property that is not enumerable, so code that reads by name asks before it objects.
export function lists(object: object, key: string): boolean {
    for (const listed in object) if (listed === key) return true;
    return false;
}

// In place of an object's faults, this has the whole object looked at again.
export const again = (): Fault => FAILED;

export function noteProperty(
    rule: Rule,
    slot: Slot | null,
    key: string,
    v: unknown,
    finding: Finding,
    mode: number,
    faults: Result
): Result {
    if (slot === null) return finding === true ? additional(rule, key, v, mode, faults) : insert(underKey(key, finding), mode, faults);
    if (v === undefined) return slot.weight === 0 ? faults : FAILED;
    return finding === true ? suspect(rule, slot, v, kindOf(v), mode, faults) : blame(rule, slot, finding, mode, faults);
}

export function conclude(rule: Rule, object: object, missing: number, faults: Result, mode: number): Finding {
    return faults === FAILED || (missing === 0 ? faults! : (reportMissing(rule, object, missing, faults, mode) ?? true));
}

export function noteItem(rule: Rule, i: number, v: unknown, finding: Finding, mode: number, errors: Result): Result {
    const found = finding === true ? explain(placeItems(rule), v, kindOf(v), mode) : finding;
    return found === null ? errors : append(errors, underIndex(i, found));
}
