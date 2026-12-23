// The walker goes keyword by keyword. It runs for rare keywords, to explain a failed combination, and for contextual schemas.
import type { Params, Result } from './errors';
import { append, describe, error, fail, FAILED, pathOf, underIndex, underKey } from './errors';
import type { Place, Run } from './extensions';
import type { Fusion } from './fuse';
import { fuse, scanFused } from './fuse';
import { cache, extraOf } from './growth';
import { stepsOf } from './keywords';
import { ALL, ARRAY, BRANCH, FIRST, kindOf, QUIET, STRING } from './kinds';
import { charge, chargeKeys, meter } from './meter';
import type { Logic, Rule } from './rule';
import { ALWAYS, isInert, UNEVALUATED } from './rule';
import { check, inspect, modeIn } from './scan';
import type { Choices } from './tags';
import { candidates, choicesOf } from './tags';
import type { EngineOptions, ErrorObject, Loose } from './types';
import { validator } from './validator';
import { countValues, has, sameText } from './values';

// One keyword of one rule.
export interface Step {
    keyword: string;
    // The kinds of value that it applies to.
    kinds: number;
    // Ajv checks keywords for any type (group 0), then those for numbers, strings, arrays and objects.
    group: number;
    // Returns true if checking should stop.
    run(visit: Visit, operand: Loose): boolean;
    operand: unknown;
}

// References let a small schema visit one value exponentially often. Past this many steps, costly verdicts are remembered.
export const PATIENCE = 20_000;
const CHEAP = 16;
const LONG = 8;
export const effort = {
    steps: 0,
    errors: 0,
    moves: 0,
    verdicts: null as Map<Rule, Map<unknown, 'valid' | 'invalid' | 'explained'>> | null
};

export function resetEffort(): void {
    if ((effort.steps | effort.errors) === 0) return;
    effort.steps = effort.errors = effort.moves = 0;
    effort.verdicts = null;
    if (latest.value !== undefined) latest = {};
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
    const long = errors !== null && errors.length > LONG;
    if (long || effort.steps - start > CHEAP) {
        // A metered call ends in any case, so it can afford to forget.
        if (meter.running && ++remembered % MAX_REMEMBERED === 0) effort.verdicts = null;
        charge(8);
        const verdicts = (effort.verdicts ??= new Map());
        verdicts.set(rule, (verdicts.get(rule) ?? new Map()).set(key, long ? 'explained' : errors === null ? 'valid' : 'invalid'));
    }
    return errors;
}

// Building a fusion costs many ordinary visits, so a rule earns one by being used.
const FUSE_AFTER = 20;
const LONG_CALL = 64;

function judge(rule: Rule, v: unknown, kind: number, mode: number): Result {
    const { logic } = rule;
    if (logic === null || rule.flags & UNEVALUATED) return new Visit(rule, v, kind, mode, null, 0, null).run();
    if (logic.fusion === undefined && ++logic.visits > FUSE_AFTER) {
        logic.visits = 0;
        cache(logic, 'fusion', fuse([rule]), 0);
    }
    const choices = effort.steps > LONG_CALL && meter.running ? choicesOf(rule) : null;
    const fusion = choices === null ? (logic.fusion ?? null) : null;
    const failed = fusion === null ? 0 : scanFused(fusion, v, kind);
    if (fusion === null ? holds(logic, v, choices) : (failed & fusion.rootBits[0]!) === 0) return null;
    if (mode === QUIET) return FAILED;
    // A oneOf can also fail by matching twice, and finding that out twice would double the work at every level.
    return (logic.anyOf && unionErrors(rule, v, mode)) ?? new Visit(rule, v, kind, mode, fusion, failed, null).run();
}

// The errors of a lone anyOf or oneOf, if the value fits none of its branches. Null leaves the question open.
export function unionErrors(rule: Rule, v: unknown, mode: number): Result {
    const { body, refs, allOf, not, anyOf, oneOf, condition } = rule.logic!;
    const branches = anyOf ?? oneOf;
    if (branches === null || (anyOf && oneOf) || not || condition || refs.length + allOf.length > 0 || body !== ALWAYS) return null;
    if (rule.flags & UNEVALUATED || ++effort.steps >= PATIENCE) return null;
    charge(branches.length);
    for (let i = 0; i !== branches.length; i++) if (branches[i]!.logic !== null) return null;
    let causes: Result = null;
    for (let i = 0; i !== branches.length; i++) {
        const errors = check(branches[i]!, v, mode === ALL ? (effort.errors > meter.maxErrors ? FIRST : ALL) : BRANCH);
        if (errors === null) return null;
        effort.steps += errors.length >> 2;
        causes = append(causes, errors);
    }
    return append(causes, anyOf ? fail(rule, 'anyOf', {}) : fail(rule, 'oneOf', { passingSchemas: null }));
}

function holds(logic: Logic, v: unknown, choices: Choices | null): boolean {
    const { body, refs, allOf, not, condition, whenTrue, whenFalse } = logic;
    const anyOf = logic.anyOf && candidates(logic.anyOf, choices?.anyOf, v);
    const oneOf = logic.oneOf && candidates(logic.oneOf, choices?.oneOf, v);
    const passes = (rule: Rule | null) => rule === null || check(rule, v, QUIET) === null;
    charge(allOf.length + (anyOf?.length ?? 0) + (oneOf?.length ?? 0));
    return (
        passes(body) &&
        refs.every(rule => passes(rule)) &&
        allOf.every(rule => passes(rule)) &&
        (not === null || !passes(not)) &&
        (anyOf === null || anyOf.some(rule => passes(rule))) &&
        (oneOf === null || oneOf.filter(rule => passes(rule)).length === 1) &&
        passes(passes(condition) ? whenTrue : whenFalse)
    );
}

// Applies a rule with full knowledge of where the value is. Errors get their whole path, and `mode` is never QUIET.
export function visitAt(rule: Rule, place: Place, mode: number): Result {
    if (rule === ALWAYS) return null;
    const { run } = place;
    spend(run, 1);
    if (rule.keyword === '#') {
        const { verdicts } = place;
        place = place.restart();
        place.verdicts = verdicts;
        mode = run.opts.allErrors ? ALL : FIRST;
    }
    if (rule.flags & UNEVALUATED) place.verdicts ??= new Map();
    const before = run.errors;
    const errors = new Visit(rule, place.value, kindOf(place.value), mode, null, 0, place).run();
    if (errors === null) run.errors = before;
    return before > meter.maxErrors && errors ? errors.slice(-1) : errors;
}

// Verdicts cannot be remembered when the data may change, so the work is limited in proportion to the input.
function spend(run: Run, steps: number): void {
    if ((run.fuel -= steps) > 0) return;
    if (run.rules === 0) throw new RangeError('validation takes too many steps');
    run.fuel = 4 * meter.scale * run.rules * countValues(run.rootData);
    run.rules = 0;
}

// Whether the shared loops can vouch for a value in a contextual schema.
function isSettled(rule: Rule, v: unknown, run: Run): boolean {
    if (!isInert(rule)) return false;
    const kind = kindOf(v);
    if ((rule.pass & kind) !== 0) return true;
    if ((rule.types & kind) === 0) return false;
    if (kind < ARRAY && (rule.plain & kind) !== 0) return inspect(rule, v, kind, QUIET) === null;
    const valid = quickValidator(rule, run.opts)(v);
    spend(run, effort.steps);
    return valid;
}

function addSteps(rule: Rule, place: Place | null): Step[] {
    const extra = extraOf(rule);
    const steps = stepsOf(rule, place?.run.opts);
    return cache(extra, place === null ? 'steps' : 'placedSteps', steps, 4 + 6 * steps.length);
}

export function quickValidator(rule: Rule, opts: EngineOptions): (data: unknown) => boolean {
    return rule.extra?.quick ?? cache(extraOf(rule), 'quick', validator(rule, { eval: opts.eval, metered: opts.metered }), 16);
}

// One rule applied to one value. Methods that report errors return true if checking should stop.
export class Visit {
    declare readonly rule: Rule;
    declare value: Loose;
    declare kind: number;
    declare readonly mode: number;
    declare errors: Result;
    // After a fused pass, the verdicts of the operands are known.
    declare private readonly fusion: Fusion | null;
    declare private readonly failed: number;
    declare readonly place: Place | null;

    constructor(rule: Rule, value: unknown, kind: number, mode: number, fusion: Fusion | null, failed: number, place: Place | null) {
        this.rule = rule;
        this.value = value;
        this.kind = kind;
        this.mode = modeIn(rule, mode);
        this.errors = null;
        this.fusion = fusion;
        this.failed = failed;
        this.place = place;
    }

    run(): Result {
        const { rule, place } = this;
        const steps = (place === null ? rule.extra?.steps : rule.extra?.placedSteps) ?? addSteps(rule, place);
        for (let i = 0; i !== steps.length; i++) {
            const step = steps[i]!;
            if ((step.kinds & this.kind) === 0) continue;
            charge(2 + (Array.isArray(step.operand) ? step.operand.length : 0) + (this.kind === STRING ? 2 + (this.value.length >> 3) : 0));
            if ((step.group > 0 && this.errors !== null && this.mode !== ALL) || step.run(this, step.operand)) break;
        }
        return this.errors;
    }

    add(errors: Result): boolean {
        if (errors === null) return false;
        effort.steps += errors.length >> 2;
        // The quick checks inside a contextual run reset the shared count.
        if (this.place !== null) effort.errors = this.place.run.errors;
        this.errors = append(this.errors, errors);
        if (this.place !== null) this.place.run.errors = effort.errors;
        return this.mode !== ALL;
    }

    // Reports a keyword after its causes. `varies` says that the message depends on the data.
    fail(keyword: string, params: Params, causes: Result = null, varies = false): boolean {
        if (this.mode === QUIET) return this.add(FAILED);
        const { place, rule } = this;
        const errors = fail(rule, keyword, params);
        if (varies || place?.run.opts.$data || keyword === 'discriminator') errors[0]!.message = describe(keyword, params);
        place?.complete(errors[0]!, rule);
        return this.add(append(causes, errors));
    }

    error(keyword: string, params: Params, message: string): ErrorObject {
        return this.place!.complete(error(`${pathOf(this.rule)}/${keyword}`, keyword, params, message), this.rule);
    }

    // Applies another rule to this value. A tentative rule is one that may fail without this one failing.
    operand(rule: Rule, mode: number, tentative = false): Result {
        const { place } = this;
        if (place !== null) {
            if (isSettled(rule, this.value, place.run)) {
                place.verdicts?.set(rule, true);
                return null;
            }
            const errors = place.apply(rule, mode === QUIET ? BRANCH : mode, tentative);
            this.refresh();
            return errors;
        }
        return this.explain(rule, mode === ALL && effort.errors > meter.maxErrors ? FIRST : mode);
    }

    private explain(rule: Rule, mode: number): Result {
        const { fusion } = this;
        if (fusion === null) return check(rule, this.value, mode);
        let i = 0;
        while (fusion.rules[i] !== rule) i++;
        if ((this.failed & (1 << i)) === 0) return null;
        if (mode === QUIET) return FAILED;
        if (rule.logic === null || ++effort.steps >= PATIENCE) return inspect(rule, this.value, this.kind, mode);
        return new Visit(rule, this.value, this.kind, mode, fusion, this.failed, null).run();
    }

    // Applies a rule to one of this value's items or properties.
    member(rule: Rule, key: string | number, mode = this.mode, tentative = false): Result {
        charge(2);
        const { place } = this;
        if (place !== null)
            return isSettled(rule, this.value[key], place.run)
                ? null
                : place.member(key).apply(rule, mode === QUIET ? BRANCH : mode, tentative);
        const errors = check(rule, this.value[key], mode);
        return errors && (typeof key === 'number' ? underIndex(key, errors) : underKey(key, errors));
    }

    // Picks up a value that was coerced or replaced.
    refresh(): void {
        this.value = this.place!.value;
        this.kind = kindOf(this.value);
    }

    has(key: string): boolean {
        charge(4);
        return has(this.value, key) && (!this.place?.run.opts.ownProperties || Object.hasOwn(this.value, key));
    }

    keys(): string[] {
        if (this.place?.run.opts.ownProperties) return Object.keys(this.value);
        const keys = [];
        for (const key in this.value) keys.push(key);
        chargeKeys(keys.length);
        return keys;
    }
}
