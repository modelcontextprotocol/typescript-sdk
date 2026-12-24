// The walker goes keyword by keyword. It runs for rare keywords, and to explain a failed combination.
import type { Params, Result } from './errors';
import { append, fail, FAILED, underIndex, underKey } from './errors';
import { cache, extraOf } from './growth';
import type { Step } from './keywords';
import { GROUPS, step, stepsOf, withType } from './keywords';
import { ALL, ARRAY, BRANCH, FIRST, kindOf, OBJECT, OTHER, QUIET, STRING } from './kinds';
import { charge, chargeKeys, FREE_UNITS, meter } from './meter';
import type { Logic, Rule } from './rule';
import { ALWAYS, CONST, ENUM, UNEVALUATED, WIDE } from './rule';
import { check, inspect, modeIn, wrongKinds } from './scan';
import { split } from './split';
import { candidates } from './tags';
import type { Loose } from './types';
import { has, sameText } from './values';

// References let a small schema visit one value exponentially often. Past this many steps, costly verdicts are remembered.
export const PATIENCE = 20_000;
const PATIENT_ABOVE = 0.95 * FREE_UNITS;
const CHEAP = 16;
const LONG = 8;
const SHORT = 32;
export const effort = {
    steps: 0,
    errors: 0,
    moves: 0,
    // Set once an operand has failed after work on the combinations inside it.
    wary: false,
    // Set once a metered call has left out an error. It then remembers verdicts, and does not repeat a costly explanation.
    full: false,
    verdicts: null as Map<Rule, Map<unknown, 'valid' | 'invalid' | 'explained'>> | null
};

export function resetEffort(): void {
    if ((effort.steps | effort.errors | effort.moves) === 0) return;
    effort.steps = effort.errors = effort.moves = 0;
    effort.wary = effort.full = false;
    effort.verdicts = null;
    if (latest.value !== undefined) latest = {};
}

// A metered call counts every fourth operand of a list as a step, so that it remembers the verdict of a long one.
function tally(index: number): void {
    if ((index & 3) === 3 && meter.running) effort.steps++;
}

// It also loses patience after a twentieth of its free units, however few steps they took.
function tire(): void {
    if (meter.running && meter.left < PATIENT_ABOVE * meter.scale && effort.steps < PATIENCE) effort.steps = PATIENCE;
}

export function walk(rule: Rule, v: unknown, kind: number, mode: number): Result {
    charge(4);
    return ++effort.steps < PATIENCE ? judge(rule, v, kind, mode) : recall(rule, v, kind, mode);
}

const MAX_REMEMBERED = 100_000;
let remembered = 0;
let latest: { value?: unknown } = {};

function recall(rule: Rule, v: unknown, kind: number, mode: number): Result {
    // Scalars can be chosen so that they collide in a Map, so only the latest is remembered.
    if (kind < ARRAY && !(typeof v === 'string' ? sameText(latest.value, v) : Object.is(v, latest.value))) latest = { value: v };
    charge(4);
    const key = kind < ARRAY ? latest : v;
    const verdict = effort.verdicts?.get(rule)?.get(key);
    if (verdict === 'valid') return null;
    if (verdict !== undefined && mode === QUIET) return FAILED;
    if (verdict === 'explained') return fail(rule, '$ref', {});
    const start = effort.steps;
    const errors = judge(rule, v, kind, mode);
    const costly = effort.steps - start > CHEAP;
    // An equal scalar may be another value, whose errors a metered call can afford to repeat.
    const many = errors !== null && errors.length > LONG && (kind >= ARRAY || !meter.running);
    const long = many || (errors !== null && costly && effort.full && mode !== QUIET);
    if (long || costly) {
        // A metered call ends in any case, so it can afford to forget.
        if (meter.running && ++remembered % MAX_REMEMBERED === 0) effort.verdicts = null;
        charge(8);
        const verdicts = (effort.verdicts ??= new Map());
        verdicts.set(rule, (verdicts.get(rule) ?? new Map()).set(key, long ? 'explained' : errors === null ? 'valid' : 'invalid'));
    }
    return errors;
}

function judge(rule: Rule, v: unknown, kind: number, mode: number): Result {
    const logic = rule.logic === null || rule.flags & UNEVALUATED ? split(rule, kind) : rule.logic;
    if (logic !== null) {
        // A failed union is explained as it is tried, since its errors come first unless another operand fails too.
        const explains =
            mode !== QUIET && (logic.anyOf === null) !== (logic.oneOf === null) && (rule.types & kind) !== 0 && rule.values === null;
        const errors = holds(logic, v, kind, explains) ? (explains ? union(rule, v, kind, mode) : null) : FAILED;
        if (errors !== FAILED || mode === QUIET)
            return logic.body.pass & kind || (errors !== null && mode !== ALL)
                ? errors
                : append(errors, inspect(logic.body, v, kind, mode));
    }
    tire();
    return new Visit(rule, v, kind, mode).run();
}

// Whether a combination is an anyOf or a oneOf and nothing else.
export function isUnion({ body, refs, allOf, not, anyOf, oneOf, condition }: Logic): boolean {
    return (
        body === ALWAYS && (anyOf === null) !== (oneOf === null) && not === null && condition === null && refs.length + allOf.length === 0
    );
}

// Returns FAILED if more than one branch of a oneOf matches, which the walker explains.
function union(rule: Rule, v: unknown, kind: number, mode: number): Result {
    const logic = rule.logic!;
    const { anyOf } = logic;
    const running = candidates(logic, anyOf ?? logic.oneOf!, v, kind);
    let matches = 0;
    let hopes = 0;
    let last: Rule | null = null;
    charge(running.length);
    for (let i = 0; i !== running.length && matches !== 2; tally(i++)) {
        if ((running[i]!.types & kind) === 0) continue;
        if (last !== null && passes(last, v, kind) && ++matches && anyOf !== null) return null;
        last = running[i]!;
        hopes++;
    }
    if (matches !== 0) return matches === 1 && !passes(last!, v, kind) ? null : FAILED;
    // The last hope is asked for its errors straight away, since they are needed if it has any.
    const known = last && explain(last, v, kind, mode);
    if (last !== null && known === null) return null;
    // If its type or tag made it the only hope, they are the ones to keep when there is no room for the rest.
    return hopes === 1 && effort.full ? known : explainUnion(rule, v, kind, mode, last, known);
}

// The errors of a union that no branch accepts. Those of one branch may be `known` already.
export function explainUnion(rule: Rule, v: unknown, kind: number, mode: number, last: Rule | null, known: Result): Result {
    const { anyOf, oneOf } = rule.logic!;
    const branches = anyOf ?? oneOf!;
    let causes: Result = null;
    charge(branches.length);
    for (let i = 0; i !== branches.length; i++) {
        const branch = branches[i]!;
        const errors =
            wrongKinds(branch) & kind
                ? fail(branch, 'type', { type: branch.type })
                : branch === last
                  ? known
                  : explain(branch, v, kind, mode);
        if (errors === null) continue;
        // A list can be used only once, and a union can name a branch twice.
        if (errors === known) last = null;
        effort.steps += errors.length >> 2;
        causes = append(causes, errors);
    }
    return append(causes, anyOf ? fail(rule, 'anyOf', {}) : fail(rule, 'oneOf', { passingSchemas: null }));
}

const explain = (branch: Rule, v: unknown, kind: number, mode: number) =>
    branch.pass & kind ? null : inspect(branch, v, kind, mode === ALL ? (effort.errors > meter.maxErrors ? FIRST : ALL) : BRANCH);

// Whether the operands accept the value, whatever the body makes of it. With `skip`, a union is left out.
function holds(logic: Logic, v: unknown, kind: number, skip: boolean): boolean {
    const { refs, allOf, not, anyOf, oneOf, condition, test } = logic;
    tire();
    if (test !== null && !test(v)) return false;
    for (let i = 0; i !== refs.length; i++) if (!passes(refs[i]!, v, kind)) return false;
    for (let i = 0; i !== allOf.length; tally(i++)) if (!passes(allOf[i]!, v, kind)) return false;
    if (not !== null && passes(not, v, kind)) return false;
    if (!skip && anyOf !== null && count(oneOf === null ? candidates(logic, anyOf, v, kind) : anyOf, v, kind, 1) === 0) return false;
    if (!skip && oneOf !== null && count(candidates(logic, oneOf, v, kind), v, kind, 2) !== 1) return false;
    return condition === null || passes((passes(condition, v, kind) ? logic.whenTrue : logic.whenFalse) ?? ALWAYS, v, kind);
}

// How many of the branches accept the value, up to `enough`.
function count(branches: Rule[], v: unknown, kind: number, enough: number): number {
    let found = 0;
    for (let i = 0; i !== branches.length && found !== enough; tally(i++)) if (passes(branches[i]!, v, kind)) found++;
    return found;
}

export function passes(rule: Rule, v: unknown, kind: number): boolean {
    charge(1);
    return (rule.pass & kind) !== 0 || ((rule.types & kind) !== 0 && passesCloser(rule, v, kind));
}

function passesCloser(rule: Rule, v: Loose, kind: number): boolean {
    const { logic } = rule;
    // Only the target of a reference can meet a value twice in one combination, so only that is worth remembering.
    if (logic !== null && (rule.flags & UNEVALUATED) === 0 && (++effort.steps < PATIENCE || rule.parent !== null))
        return holds(logic, v, kind, false) && passes(logic.body, v, kind);
    // An operand is often about one or two scalar properties, which are quicker to read than to come across.
    let left = (rule.plain & kind) === OBJECT && rule.size <= 2 && rule.rest === null && rule.limits === null ? rule.size : -1;
    for (let slot = rule.first!; left > 0; slot = slot.next, left--) {
        const member = v[slot.key];
        const inner = kindOf(member);
        if (member !== undefined && inner >= OTHER) break;
        if (member === undefined ? slot.weight === 0 : passes(slot.rule, member, inner)) continue;
        if (slot.weight > 0 || Object.prototype.propertyIsEnumerable.call(v, slot.key)) return false;
        break;
    }
    if (left === 0) return true;
    if (effort.wary && (rule.plain & kind) === OBJECT && misfits(rule, v)) return false;
    const { steps } = effort;
    if (inspect(rule, v, kind, QUIET) === null) return true;
    if (effort.steps > steps + 1) effort.wary = true;
    return false;
}

// Whether a short required string fails its pattern. That can be the tag of a union, and come after members that nest.
function misfits(rule: Rule, object: Loose): boolean {
    for (let slot = rule.first!, left = rule.size; left > 0 && left <= WIDE; slot = slot.next, left--) {
        if (slot.weight === 0 || !slot.rule.limits?.pattern) continue;
        const member = object[slot.key];
        charge(4);
        if (typeof member === 'string' && member.length < SHORT && !passes(slot.rule, member, STRING)) return true;
    }
    return false;
}

export const stepsFor = (rule: Rule): Step[] => rule.extra?.steps ?? addSteps(rule);

function addSteps(rule: Rule): Step[] {
    const { flags, logic } = rule;
    const extra = extraOf(rule);
    // What the shared loops can do for a combination's own keywords is left to them.
    const delegated = flags & (CONST | ENUM | UNEVALUATED) ? 0 : (logic?.body.plain ?? 0);
    const own = stepsOf(rule, flags & ~delegated);
    if (delegated & flags) own.push(step('', delegated, GROUPS.length, visit => visit.add(check(logic!.body, visit.value, visit.mode))));
    const steps = withType(own, rule);
    return cache(extra, 'steps', [...steps], 4 + 6 * steps.length);
}

// One rule applied to one value. Methods that report errors return true if checking should stop.
export class Visit {
    declare readonly rule: Rule;
    declare value: Loose;
    declare kind: number;
    declare readonly mode: number;
    declare errors: Result;
    // Set if anyOf goes on after a branch has passed.
    declare exhaustive?: boolean;

    constructor(rule: Rule, value: unknown, kind: number, mode: number) {
        this.rule = rule;
        this.value = value;
        this.kind = kind;
        this.mode = modeIn(rule, mode);
        this.errors = null;
    }

    run(steps = stepsFor(this.rule)): Result {
        for (let i = 0; i !== steps.length; i++) {
            const { keyword, kinds, group, run, operand } = steps[i]!;
            if ((kinds & this.kind) === 0) continue;
            charge(2 + (Array.isArray(operand) ? operand.length : 0) + (this.kind === STRING ? 2 + (this.value.length >> 3) : 0));
            if ((group > 0 && this.errors !== null && this.mode !== ALL) || run(this, operand, keyword)) break;
        }
        return this.errors;
    }

    add(errors: Result): boolean {
        if (errors === null) return false;
        effort.steps += errors.length >> 2;
        this.errors = append(this.errors, errors);
        return this.mode !== ALL;
    }

    // Reports a keyword after its causes. `varies` says that the message depends on the data.
    fail(keyword: string, params: Params, causes: Result = null, varies?: boolean): boolean {
        return this.add(this.mode === QUIET ? FAILED : append(causes, fail(this.rule, keyword, params, varies)));
    }

    // Applies another rule to this value. A tentative rule is one that may fail without this one failing.
    operand(rule: Rule, mode: number, _tentative?: boolean): Result {
        return check(rule, this.value, mode === ALL && effort.errors > meter.maxErrors ? FIRST : mode);
    }

    // Whether a branch's keywords count as having evaluated something. `union` is given if the branch is in its oneOf.
    passes(branch: Rule, _union?: Rule): boolean {
        return this.operand(branch, QUIET, true) === null;
    }

    // Applies a rule to one of this value's items or properties.
    member(rule: Rule, key: string | number, mode = this.mode, _tentative?: boolean): Result {
        charge(2);
        const errors = check(rule, this.value[key], mode);
        return errors && (typeof key === 'number' ? underIndex(key, errors) : underKey(key, errors));
    }

    // Applies a rule to the name of a property.
    name(rule: Rule, key: string, mode: number): Result {
        const errors = check(rule, key, mode);
        if (mode !== QUIET) this.rule.extra!.markName?.(errors, this, rule, key);
        return errors;
    }

    has(key: string): boolean {
        charge(4);
        return has(this.value, key);
    }

    keys(): string[] {
        const keys = [];
        for (const key in this.value) keys.push(key);
        chargeKeys(keys.length, keys[0], this.value);
        return keys;
    }
}
