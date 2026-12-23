// The shared loops. Every schema in the isolate runs through these few functions, so they are the only code that has to warm up.
import type { Result } from './errors';
import { append, describe, error, fail, FAILED, pathOf, siteOf, under, underIndex, underKey } from './errors';
import { ALL, ANY, ARRAY, BRANCH, FIRST, kindOf, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Limits, Rule, Slot, SlotText } from './rule';
import { CONST, ENUM, LARGE, LOGIC, OVERFLOW, WEIGHED, WIDE } from './rule';
import type { ErrorObject, Loose } from './types';
import { codePoints, escapeKey, has } from './values';
import { walk } from './walk';

// Roughly how much data the shared loops have been through, so that a few large values can make a schema busy.
export const traffic = { containers: 0 };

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
    return plain !== 0 && scalarFits(rule, v) ? null : reject(rule, v, kind, mode);
}

export const sameText = (value: unknown, text: string): boolean =>
    typeof value === 'string' && value.length === text.length && value === text;

export function listed(values: unknown[], v: unknown): boolean {
    if (typeof v !== 'string') return values.includes(v);
    for (let i = 0; i !== values.length; i++) if (sameText(values[i], v)) return true;
    return false;
}

export function within(limits: Limits, v: unknown): unknown {
    if (typeof v === 'number') return v >= limits.min && v <= limits.max && (limits.number === null || limits.number(v));
    if (typeof v !== 'string') return true;
    if (v.length > limits.maxLength || (v.length < limits.minLength && codePoints(v) * 2 - 1 < limits.minLength)) return false;
    return (limits.pattern === null || limits.pattern.test(v)) && (limits.format === null || limits.format(v));
}

function scalarFits({ values, limits }: Rule, v: unknown): unknown {
    return (values === null || listed(values, v)) && (limits === null || within(limits, v));
}

// The kinds for which the only error is `type`.
const wrongKinds = ({ types, flags }: Rule) => (types === 0 || (flags & (CONST | ENUM | LOGIC)) !== 0 ? 0 : ANY & ~(types | flags));

function reject(rule: Rule, v: unknown, kind: number, mode: number): Result {
    if ((rule.types & kind) === 0) {
        if (mode === QUIET) return FAILED;
        if ((wrongKinds(rule) & kind) !== 0) return fail(rule, 'type', { type: rule.type });
    } else if ((rule.plain & kind) !== 0 && rule.limits === null) {
        if (mode === QUIET) return FAILED;
        return rule.flags & ENUM
            ? fail(rule, 'enum', { allowedValues: rule.values })
            : fail(rule, 'const', { allowedValue: rule.values![0] });
    }
    return walk(rule, v, kind, mode);
}

// Ajv forgets that it is inside anyOf or oneOf where a schemaPath restarts.
export const modeIn = (rule: Rule, mode: number): number => (mode === BRANCH && rule.keyword === '#' ? FIRST : mode);

function scanArray(rule: Rule, array: Loose[], mode: number): Result {
    const { limits } = rule;
    if (limits !== null && (array.length < limits.minSize || array.length > limits.maxSize)) return walk(rule, array, ARRAY, mode);
    let item = rule.items;
    if (item === null) return null;
    traffic.containers += array.length >> 3;
    const { pass, plain } = item;
    let errors: Result = null;
    for (let i = 0; i !== array.length; i++) {
        const v = array[i];
        if (typeof v === 'string' && (pass & STRING) !== 0) continue;
        const kind = kindOf(v);
        if ((pass & kind) !== 0) continue;
        const inner = mode === BRANCH ? modeIn(rule, mode) : mode;
        if ((plain & kind) === 0 && mode !== QUIET) item = rule.items = item.placed(rule, 'items', '');
        const found = (plain & kind) === OBJECT ? scanObject(item, v, inner) : inspect(item, v, kind, inner);
        if (found === null) continue;
        errors = append(errors, underIndex(i, found));
        if (mode !== ALL) break;
    }
    return errors;
}

// The errors of one property. Faults are kept in the reverse of the order that Ajv reports them in.
export interface Fault {
    rank: number;
    errors: ErrorObject[];
    earlier: Fault | null;
}

function scanObject(rule: Rule, object: Record<string, Loose>, mode: number): Result {
    if (rule.cold !== 0 && !admit(rule, object)) return scanOther(rule, object, mode);
    traffic.containers++;
    let expected = rule.first!;
    let missing = rule.needed;
    let unseen = rule.size;
    let faults: Fault | null = null;
    for (const key in object) {
        const v = read(object, key);
        let slot = expected;
        if (slot.key !== key) {
            if (rule.size > WIDE) slot = rule.extra!.index!.get(key) ?? expected;
            else {
                do slot = slot.next;
                while (slot.key !== key && slot !== expected);
            }
            if (slot === expected) {
                if (rule.rest !== null) faults = additional(rule, key, v, mode, faults);
                if (faults !== null && mode === QUIET) return FAILED;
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
        else if (plain !== 0 && kind !== OTHER && scalarFits(child, v)) continue;
        else if (v === undefined && slot.rank > 0) {
            missing += slot.weight;
            continue;
        } else {
            if (v === undefined) missing += slot.weight;
            if (mode !== QUIET) {
                faults = suspect(rule, slot, v, inner, faults);
                continue;
            }
            errors = (child.types & kind) === 0 ? FAILED : check(child, v, QUIET);
        }
        if (errors === null) continue;
        if (mode === QUIET) return FAILED;
        faults = blame(rule, slot, errors, faults);
    }
    if (unseen !== 0 && object.constructor !== Object && hidesProperties(rule, object)) return walk(rule, object, OBJECT, mode);
    if (missing === 0) return faults === null ? null : faults.earlier === null ? faults.errors : report(faults, mode);
    if (hidesRequired(rule, object, mode === QUIET ? missing & -missing : missing)) return walk(rule, object, OBJECT, mode);
    return mode === QUIET ? FAILED : reportMissing(rule, object, missing, faults, mode);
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

function keysFit(rule: Rule, limits: Limits, object: object): boolean {
    const names: Rule | null = rule.extra!.propertyNames;
    if (names) for (const key in object) if (check(names, key, QUIET) !== null) return false;
    const size = Object.keys(object).length;
    return size >= limits.minSize && size <= limits.maxSize;
}

// Objects used as maps get a loop of their own. They tend to be hash tables, which would slow the main loop for everyone.
function scanOther(rule: Rule, object: Record<string, unknown>, mode: number): Result {
    if (rule.first !== null || (limitsKeys(rule) && !keysFit(rule, rule.limits!, object))) return walk(rule, object, OBJECT, mode);
    if (rule.rest === null || (rule.rest !== false && rule.rest.pass === ANY)) return null;
    let faults: Fault | null = null;
    for (const key in object) {
        traffic.containers++;
        faults = additional(rule, key, read(object, key), mode, faults);
        if (faults !== null && mode !== ALL) break;
    }
    return faults && report(faults, mode);
}

// Whether the object has a property, such as a class's getter, that the rule names and for-in does not list.
function hidesProperties(rule: Rule, object: object): boolean {
    for (let slot = rule.first!, left = rule.size; left > 0; slot = slot.next, left--) {
        if (has(object, slot.key) && !Object.prototype.propertyIsEnumerable.call(object, slot.key)) return true;
    }
    return false;
}

// Whether a required property that for-in did not list is there after all.
export function hidesRequired(rule: Rule, object: object, missing: number): boolean {
    if (missing >= OVERFLOW) return hidesProperties(rule, object);
    for (let slot = rule.first!; missing !== 0; slot = slot.next) {
        if ((missing & slot.weight) !== 0 && slot.key in object && has(object, slot.key)) return true;
        missing &= ~slot.weight;
    }
    return false;
}

// Looks at a property that did not pass at a glance.
function suspect(rule: Rule, slot: Slot, v: unknown, mode: number, faults: Fault | null): Fault | null {
    const { text } = slot;
    const kind = kindOf(v);
    if (text === null || (text.wrongKinds & kind) === 0) return examine(rule, slot, v, kind, mode, faults);
    const params = { type: slot.rule.type };
    return insert(
        slot.rank,
        [{ instancePath: text.segment, schemaPath: text.typePath, keyword: 'type', params, message: text.typeMessage }],
        faults
    );
}

function examine(rule: Rule, slot: Slot, v: unknown, kind: number, mode: number, faults: Fault | null): Fault | null {
    if ((slot.rule.pass & kind) !== 0) return faults;
    if ((wrongKinds(slot.rule) & kind) !== 0) return suspect(rule, learnType(rule, slot), v, mode, faults);
    const errors = inspect(slot.rule, v, kind, mode);
    return errors === null ? faults : blame(rule, slot, errors, faults);
}

function learnType(rule: Rule, slot: Slot): Slot {
    const text = slot.text ?? textOf(slot);
    const placed = slot.rule.placed(rule, 'properties/', slot.key);
    // Errors hand out the list of types, so it must not be one that other schemas share.
    if (Array.isArray(placed.type)) slot.rule = placed;
    text.typePath = `${pathOf(placed)}/type`;
    text.typeMessage = slot.rule.keyword === '' ? siteOf(slot.rule, 'type', slot.rule).message : describe('type', slot.rule);
    text.wrongKinds = wrongKinds(slot.rule);
    return slot;
}

function additional(rule: Rule, key: string, v: unknown, mode: number, faults: Fault | null): Fault | null {
    if (rule.rest === false) return insert(0, mode === QUIET ? FAILED : forbid(rule, key), faults);
    const errors = check(rule.rest!, v, modeIn(rule, mode));
    return errors === null ? faults : insert(0, underKey(key, errors), faults);
}

const forbid = (rule: Rule, key: string) => fail(rule, 'additionalProperties', { additionalProperty: key });

function textOf(slot: Slot): SlotText {
    return (slot.text = {
        segment: `/${escapeKey(slot.key)}`,
        missingPath: '',
        missingMessage: '',
        wrongKinds: 0,
        typePath: '',
        typeMessage: ''
    });
}

function blame(rule: Rule, slot: Slot, errors: ErrorObject[], faults: Fault | null): Fault {
    const undeclared = slot.rank === 0 && rule.rest === false;
    return insert(slot.rank, undeclared ? forbid(rule, slot.key) : under((slot.text ?? textOf(slot)).segment, errors), faults);
}

function insert(rank: number, errors: ErrorObject[], faults: Fault | null): Fault {
    return faults === null || faults.rank <= rank ? { rank, errors, earlier: faults } : insertEarlier(rank, errors, faults);
}

function insertEarlier(rank: number, errors: ErrorObject[], faults: Fault): Fault {
    let later = faults;
    while (later.earlier !== null && later.earlier.rank > rank) later = later.earlier;
    later.earlier = { rank, errors, earlier: later.earlier };
    return faults;
}

function report(faults: Fault, mode: number): Result {
    let first = faults;
    let fault = faults.earlier;
    first.earlier = null;
    while (fault !== null) {
        const { earlier } = fault;
        fault.earlier = first;
        first = fault;
        fault = earlier;
    }
    if (mode === ALL) for (fault = first.earlier; fault !== null; fault = fault.earlier) append(first.errors, fault.errors);
    return first.errors;
}

function missingError(rule: Rule, slot: Slot): ErrorObject {
    const text = slot.text !== null && slot.text.missingPath.length > 0 ? slot.text : learnMissing(rule, slot);
    return error(text.missingPath, 'required', { missingProperty: slot.key }, text.missingMessage);
}

function learnMissing(rule: Rule, slot: Slot): SlotText {
    const text = slot.text ?? textOf(slot);
    text.missingMessage = describe('required', { missingProperty: slot.key });
    text.missingPath = siteOf(rule, 'required', { missingProperty: slot.key }).schemaPath;
    return text;
}

// The bits that are left in `missing` name the slots.
function reportMissing(rule: Rule, object: object, missing: number, faults: Fault | null, mode: number): Result {
    let errors: Result = null;
    let slot = rule.first!;
    for (let bits = missing & (OVERFLOW - 1); bits !== 0; bits &= bits - 1) {
        while (slot.weight !== (bits & -bits)) slot = slot.next;
        if (errors === null) errors = [missingError(rule, slot)];
        else errors.push(missingError(rule, slot));
        if (mode !== ALL) return errors;
    }
    if (missing >= OVERFLOW) errors = append(errors, reportOverflow(rule, object, mode));
    return faults === null || (errors !== null && mode !== ALL) ? errors : append(errors, report(faults, mode));
}

function reportOverflow(rule: Rule, object: object, mode: number): Result {
    const keys: string[] = rule.extra!.required.slice(WEIGHED).filter((key: string) => !has(object, key));
    const index = rule.extra!.index ?? new Map(rule.slots().map(slot => [slot.key, slot]));
    return keys.length === 0 ? null : keys.slice(0, mode === ALL ? undefined : 1).map(key => missingError(rule, index.get(key)!));
}

// What a rule's own code reports about a value: its errors, or true to have the shared loops look at it.
export type Finding = ErrorObject[] | true;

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

// Outranks every other fault, and has the whole object looked at again.
const AGAIN = LARGE;
export const again = (faults: Fault | null): Fault => insert(AGAIN, FAILED, faults);

export function noteProperty(
    rule: Rule,
    slot: Slot | null,
    key: string,
    v: unknown,
    finding: Finding,
    mode: number,
    faults: Fault | null
): Fault | null {
    if (slot === null) return finding === true ? additional(rule, key, v, mode, faults) : insert(0, underKey(key, finding), faults);
    if (v === undefined) return slot.weight === 0 ? faults : again(faults);
    return finding === true ? suspect(rule, slot, v, mode, faults) : blame(rule, slot, finding, faults);
}

export function conclude(rule: Rule, object: object, missing: number, faults: Fault | null, mode: number): Finding | false {
    if (faults !== null && faults.rank === AGAIN) return true;
    if (missing === 0) return faults!.earlier === null ? faults!.errors : report(faults!, mode)!;
    return reportMissing(rule, object, missing, faults, mode) ?? false;
}

export function noteItem(rule: Rule, i: number, v: unknown, finding: Finding, mode: number, errors: Result): Result {
    const found =
        finding === true
            ? check(rule.items!.parent ? rule.items! : (rule.items = rule.items!.placed(rule, 'items', '')), v, mode)
            : finding;
    return found === null ? errors : append(errors, underIndex(i, found));
}
